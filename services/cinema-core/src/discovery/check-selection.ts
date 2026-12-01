import type { SelectionRequest, SelectionResult } from '@platform/contracts';
import type { Pool } from 'pg';
import type { CatalogOwnerClient } from './catalog-http-client.ts';
import { mapShowtimeRowToSnippet } from './public-showtimes.ts';

interface SelectionRow {
  showtime_id: string;
  movie_id: string;
  cinema_id: string;
  cinema_slug: string;
  cinema_name: string;
  cinema_city: string;
  cinema_timezone: string;
  auditorium_id: string;
  auditorium_name: string;
  start_time: Date | string;
  local_date: string;
  local_time: string;
  format: string;
  base_price_vnd: number | null;
  price_confirmed: boolean;
  available_seats_count: number;
  sales_state: 'OPEN' | 'CLOSED' | 'CANCELLED';
  booking_cutoff_minutes: number;
}

export class CheckSelectionService {
  private readonly pool: Pool;
  private readonly catalogClient: CatalogOwnerClient;

  constructor(pool: Pool, catalogClient: CatalogOwnerClient) {
    this.pool = pool;
    this.catalogClient = catalogClient;
  }

  /**
   * Authoritative D-01 -> B-01 handoff check.
   * Stops strictly before holding seats, creating orders, payments, or tickets.
   */
  async verifySelection(
    input: SelectionRequest,
    options: { now?: Date; testFault?: string } = {},
  ): Promise<{ statusCode: number; result: SelectionResult }> {
    const movieCheck = await this.catalogClient.getPublishedMovie(input.movieId, {
      testFault: options.testFault,
    });
    if (!movieCheck.ok) {
      return {
        statusCode: 503,
        result: {
          eligibleForBooking: false,
          status: 'SOURCE_UNAVAILABLE',
          handoffBoundary: 'BEFORE_SEAT_HOLD',
          issues: ['CATALOG_DEGRADED'],
          nextStep: {
            b01SeatMapAvailable: false,
            seatRoute: `/showtimes/${input.showtimeId}/seats`,
            missingDependencies: ['Catalog Service verification unavailable'],
            message: 'Không thể xác minh trạng thái phát hành phim từ Catalog.',
          },
        },
      };
    }

    if (!movieCheck.found) {
      return {
        statusCode: 409,
        result: {
          eligibleForBooking: false,
          status: 'MOVIE_UNPUBLISHED',
          handoffBoundary: 'BEFORE_SEAT_HOLD',
          issues: ['MOVIE_UNPUBLISHED'],
          nextStep: {
            b01SeatMapAvailable: false,
            seatRoute: `/showtimes/${input.showtimeId}/seats`,
            message: 'Phim này không còn mở phát hành công khai.',
          },
        },
      };
    }

    const movie = movieCheck.movie;
    const rowRes = await this.pool.query<SelectionRow>(
      `
      SELECT
        s.showtime_id,
        s.movie_id,
        s.cinema_id,
        c.slug AS cinema_slug,
        c.name AS cinema_name,
        c.city AS cinema_city,
        c.timezone AS cinema_timezone,
        s.auditorium_id,
        a.name AS auditorium_name,
        s.start_time,
        TO_CHAR(s.start_time AT TIME ZONE c.timezone, 'YYYY-MM-DD') AS local_date,
        TO_CHAR(s.start_time AT TIME ZONE c.timezone, 'HH24:MI') AS local_time,
        s.format,
        s.base_price_vnd,
        s.price_confirmed,
        s.available_seats_count,
        s.sales_state,
        s.booking_cutoff_minutes
      FROM showtimes s
      JOIN cinemas c ON c.cinema_id = s.cinema_id
      JOIN auditoriums a ON a.auditorium_id = s.auditorium_id
      WHERE s.showtime_id = $1
        AND s.movie_id = $2
        AND (s.cinema_id = $3 OR c.slug = $3)
        AND c.is_active = TRUE
      LIMIT 1
      `,
      [input.showtimeId, movie.movieId, input.cinemaId],
    );

    const row = rowRes.rows[0];
    if (!row) {
      return {
        statusCode: 404,
        result: {
          eligibleForBooking: false,
          status: 'SHOWTIME_NOT_FOUND',
          handoffBoundary: 'BEFORE_SEAT_HOLD',
          issues: ['SHOWTIME_NOT_FOUND'],
          nextStep: {
            b01SeatMapAvailable: false,
            seatRoute: `/showtimes/${input.showtimeId}/seats`,
            message: 'Không tìm thấy suất chiếu khớp với phim và rạp đã chọn.',
          },
        },
      };
    }

    const now = options.now ?? new Date();
    const snippet = mapShowtimeRowToSnippet(row, now);
    const b01Ready = process.env.ENABLE_B01_SEAT_MAP === 'true';

    const moviePayload = {
      movieId: movie.movieId,
      slug: movie.slug,
      title: movie.title,
      ageRating: movie.ageRating,
      catalogVersion: movie.catalogVersion ?? 1,
      releaseStatus: movie.releaseStatus,
    };
    const cinemaPayload = {
      cinemaId: row.cinema_id,
      slug: row.cinema_slug,
      name: row.cinema_name,
      city: row.cinema_city,
      timezone: row.cinema_timezone,
    };

    if (
      snippet.salesState !== 'OPEN' ||
      snippet.availabilityState === 'SALES_STOPPED' ||
      snippet.availabilityState === 'SOLD_OUT' ||
      !snippet.priceConfirmed ||
      snippet.basePriceVnd === null
    ) {
      return {
        statusCode: 409,
        result: {
          eligibleForBooking: false,
          status: 'SHOWTIME_STOPPED',
          handoffBoundary: 'BEFORE_SEAT_HOLD',
          movie: moviePayload,
          cinema: cinemaPayload,
          issues: ['SHOWTIME_STOPPED'],
          nextStep: {
            b01SeatMapAvailable: false,
            seatRoute: `/showtimes/${row.showtime_id}/seats`,
            message:
              !snippet.priceConfirmed || snippet.basePriceVnd === null
                ? 'Suất chiếu chưa xác nhận giá vé chính thức nên chưa thể chuyển sang giữ ghế.'
                : 'Suất chiếu đã hết chỗ hoặc ngừng nhận đặt trước giờ chiếu.',
          },
        },
      };
    }

    if (
      input.expectedBasePriceVnd !== undefined &&
      input.expectedBasePriceVnd !== snippet.basePriceVnd
    ) {
      return {
        statusCode: 409,
        result: {
          eligibleForBooking: false,
          status: 'PRICE_CHANGED',
          handoffBoundary: 'BEFORE_SEAT_HOLD',
          movie: moviePayload,
          cinema: cinemaPayload,
          showtime: {
            showtimeId: snippet.showtimeId,
            auditoriumId: row.auditorium_id,
            auditoriumName: row.auditorium_name,
            startTime: snippet.startTime,
            localDate: snippet.localDate,
            localTime: snippet.localTime,
            format: snippet.format,
            basePriceVnd: snippet.basePriceVnd,
            currency: 'VND',
            availableSeatsCount: snippet.availableSeatsCount ?? 0,
            salesState: snippet.salesState,
            bookingCutoffAt: snippet.bookingCutoffAt ?? snippet.startTime,
          },
          issues: ['PRICE_CHANGED'],
          nextStep: {
            b01SeatMapAvailable: false,
            seatRoute: `/showtimes/${row.showtime_id}/seats`,
            message: 'Giá vé suất chiếu vừa được cập nhật, vui lòng xác nhận lại trước khi chọn ghế.',
          },
        },
      };
    }

    return {
      statusCode: 200,
      result: {
        eligibleForBooking: true,
        status: 'VERIFIED_READY',
        handoffBoundary: 'BEFORE_SEAT_HOLD',
        movie: moviePayload,
        cinema: cinemaPayload,
        showtime: {
          showtimeId: snippet.showtimeId,
          auditoriumId: row.auditorium_id,
          auditoriumName: row.auditorium_name,
          startTime: snippet.startTime,
          localDate: snippet.localDate,
          localTime: snippet.localTime,
          format: snippet.format,
          basePriceVnd: snippet.basePriceVnd,
          currency: 'VND',
          availableSeatsCount: snippet.availableSeatsCount ?? 0,
          salesState: snippet.salesState,
          bookingCutoffAt: snippet.bookingCutoffAt ?? snippet.startTime,
        },
        nextStep: {
          b01SeatMapAvailable: b01Ready,
          seatRoute: `/showtimes/${row.showtime_id}/seats`,
          ...(b01Ready
            ? {}
            : {
                missingDependencies: [
                  'B-01 seat-map & atomic seat-hold endpoint (services/cinema-core)',
                  'A-02 email verification enforcement for booking mutation',
                ],
              }),
          message:
            'Đã xác minh phim, rạp và suất chiếu trước bước chọn ghế B-01; D-01 dừng tại ranh giới này và chưa giữ ghế hay tạo giao dịch.',
        },
      },
    };
  }
}
