import type {
  DiscoveryCinemaDetailDto,
  DiscoveryCinemaSummaryDto,
  DiscoveryIssueCode,
  DiscoveryMovieCard,
  PublicShowtimeSnippet,
} from '@platform/contracts';
import type { Pool } from 'pg';
import type { CatalogOwnerClient } from './catalog-http-client.ts';

interface CinemaRow {
  cinema_id: string;
  slug: string;
  name: string;
  brand: string | null;
  city: string;
  district: string | null;
  address: string;
  timezone: string;
  image_url: string | null;
  gallery_urls: string[] | null;
  amenities: string[] | null;
  formats: string[] | null;
  auditorium_count: string | number;
  active_showtimes_count: string | number;
}

interface ShowtimeJoinedRow {
  showtime_id: string;
  movie_id: string;
  cinema_id: string;
  cinema_name: string;
  auditorium_id: string;
  auditorium_name: string;
  cinema_timezone: string;
  start_time: Date | string;
  local_date: string;
  local_time: string;
  format: string;
  base_price_vnd: number | null;
  price_confirmed: boolean;
  available_seats_count: number | null;
  sales_state: 'OPEN' | 'CLOSED' | 'CANCELLED';
  booking_cutoff_minutes: number;
  revision?: number | string | null;
}

export function resolveClockNow(testClockIso?: string): Date {
  if (process.env.NODE_ENV !== 'production') {
    const candidate = testClockIso ?? process.env.D01_TEST_CLOCK_ISO;
    if (candidate) {
      const parsed = new Date(candidate);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
  }
  return new Date();
}

export function mapShowtimeRowToSnippet(
  row: ShowtimeJoinedRow,
  now: Date,
): PublicShowtimeSnippet {
  const startDate =
    row.start_time instanceof Date ? row.start_time : new Date(row.start_time);
  const cutoffAt = new Date(
    startDate.getTime() - row.booking_cutoff_minutes * 60_000,
  );
  const isCutoffPassed = now.getTime() >= cutoffAt.getTime();
  const effectiveSalesState: 'OPEN' | 'CLOSED' | 'CANCELLED' =
    row.sales_state !== 'OPEN'
      ? row.sales_state
      : isCutoffPassed
        ? 'CLOSED'
        : 'OPEN';

  let availabilityState: PublicShowtimeSnippet['availabilityState'];
  if (effectiveSalesState !== 'OPEN') {
    availabilityState = 'SALES_STOPPED';
  } else if (row.available_seats_count === null) {
    availabilityState = 'UNKNOWN';
  } else if (row.available_seats_count <= 0) {
    availabilityState = 'SOLD_OUT';
  } else if (row.available_seats_count <= 8) {
    availabilityState = 'FEW_LEFT';
  } else {
    availabilityState = 'AVAILABLE';
  }

  return {
    showtimeId: row.showtime_id,
    movieId: row.movie_id,
    cinemaId: row.cinema_id,
    cinemaName: row.cinema_name,
    auditoriumId: row.auditorium_id,
    auditoriumName: row.auditorium_name,
    startTime: startDate.toISOString(),
    localDate: row.local_date,
    localTime: row.local_time,
    timezone: row.cinema_timezone,
    format: row.format,
    basePriceVnd:
      row.price_confirmed && row.base_price_vnd !== null
        ? row.base_price_vnd
        : null,
    priceConfirmed: row.price_confirmed && row.base_price_vnd !== null,
    availableSeatsCount: row.available_seats_count,
    availabilityState,
    salesState: effectiveSalesState,
    bookingCutoffAt: cutoffAt.toISOString(),
  };
}

export class PublicShowtimesRepository {
  private readonly pool: Pool;
  private readonly catalogClient: CatalogOwnerClient;

  constructor(pool: Pool, catalogClient: CatalogOwnerClient) {
    this.pool = pool;
    this.catalogClient = catalogClient;
  }

  async checkReady(): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM cinemas LIMIT 1');
    return res.rowCount !== null;
  }

  async listCinemas(filters: {
    city?: string;
    format?: string;
    now?: Date;
  } = {}): Promise<DiscoveryCinemaSummaryDto[]> {
    const nowIso = (filters.now ?? new Date()).toISOString();
    const params: unknown[] = [nowIso];
    const conditions: string[] = ['c.is_active = TRUE'];

    if (filters.city) {
      params.push(filters.city);
      conditions.push(`LOWER(c.city) = LOWER($${params.length})`);
    }

    const res = await this.pool.query<CinemaRow>(
      `
      SELECT
        c.*,
        COALESCE(array_agg(DISTINCT a.format) FILTER (WHERE a.format IS NOT NULL), '{}') AS formats,
        COUNT(DISTINCT a.auditorium_id) AS auditorium_count,
        COUNT(DISTINCT s.showtime_id) FILTER (
          WHERE s.sales_state = 'OPEN'
            AND s.is_published = TRUE
            AND $1::timestamptz < (s.start_time - make_interval(mins => s.booking_cutoff_minutes))
        ) AS active_showtimes_count
      FROM cinemas c
      LEFT JOIN auditoriums a ON a.cinema_id = c.cinema_id
      LEFT JOIN showtimes s ON s.cinema_id = c.cinema_id
      WHERE ${conditions.join(' AND ')}
      GROUP BY c.cinema_id
      ORDER BY c.name ASC
      `,
      params,
    );

    let list: DiscoveryCinemaSummaryDto[] = res.rows.map((row) => ({
      cinemaId: row.cinema_id,
      slug: row.slug,
      name: row.name,
      ...(row.brand ? { brand: row.brand } : {}),
      city: row.city,
      ...(row.district ? { district: row.district } : {}),
      address: row.address,
      timezone: row.timezone,
      ...(row.image_url ? { imageUrl: row.image_url } : {}),
      amenities: row.amenities ?? [],
      formats: row.formats ?? [],
      auditoriumCount: Number(row.auditorium_count),
      activeShowtimesCount: Number(row.active_showtimes_count),
    }));

    if (filters.format) {
      const target = filters.format.toLowerCase();
      list = list.filter((c) => c.formats.some((f) => f.toLowerCase() === target));
    }

    return list;
  }

  async getCinemaDetail(
    idOrSlug: string,
    options: { now?: Date; testFault?: string } = {},
  ): Promise<DiscoveryCinemaDetailDto | null> {
    const cinemaRes = await this.pool.query<CinemaRow>(
      `
      SELECT
        c.*,
        COALESCE(array_agg(DISTINCT a.format) FILTER (WHERE a.format IS NOT NULL), '{}') AS formats,
        COUNT(DISTINCT a.auditorium_id) AS auditorium_count,
        0 AS active_showtimes_count
      FROM cinemas c
      LEFT JOIN auditoriums a ON a.cinema_id = c.cinema_id
      WHERE (c.cinema_id = $1 OR c.slug = $1) AND c.is_active = TRUE
      GROUP BY c.cinema_id
      LIMIT 1
      `,
      [idOrSlug],
    );

    const cRow = cinemaRes.rows[0];
    if (!cRow) return null;

    const now = options.now ?? new Date();
    const showtimesRes = await this.pool.query<ShowtimeJoinedRow>(
      `
      SELECT
        s.showtime_id,
        s.movie_id,
        s.cinema_id,
        c.name AS cinema_name,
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
        s.booking_cutoff_minutes,
        s.revision
      FROM showtimes s
      JOIN cinemas c ON c.cinema_id = s.cinema_id
      JOIN auditoriums a ON a.auditorium_id = s.auditorium_id AND a.cinema_id = s.cinema_id
      WHERE s.cinema_id = $1
        AND s.is_published = TRUE
      ORDER BY s.start_time ASC
      `,
      [cRow.cinema_id],
    );

    let showtimes = showtimesRes.rows.map((r) => mapShowtimeRowToSnippet(r, now));
    const issues: DiscoveryIssueCode[] = [];
    let movies: DiscoveryMovieCard[] = [];

    const distinctMovieIds = Array.from(new Set(showtimes.map((s) => s.movieId!).filter(Boolean)));
    if (distinctMovieIds.length > 0) {
      const catalogRes = await this.catalogClient.listPublishedMovies({
        ids: distinctMovieIds,
        testFault: options.testFault,
      });

      if (catalogRes.ok) {
        const publishedMap = new Map(catalogRes.movies.map((m) => [m.movieId, m]));
        showtimes = showtimes.filter((s) => s.movieId && publishedMap.has(s.movieId));
        movies = catalogRes.movies;
      } else {
        // FR-002: Never surface unverified Core showtimes when Catalog cannot confirm publication.
        showtimes = [];
        movies = [];
        issues.push('CATALOG_DEGRADED');
      }
    }

    return {
      cinemaId: cRow.cinema_id,
      slug: cRow.slug,
      name: cRow.name,
      ...(cRow.brand ? { brand: cRow.brand } : {}),
      city: cRow.city,
      ...(cRow.district ? { district: cRow.district } : {}),
      address: cRow.address,
      timezone: cRow.timezone,
      ...(cRow.image_url ? { imageUrl: cRow.image_url } : {}),
      galleryUrls: cRow.gallery_urls ?? [],
      amenities: cRow.amenities ?? [],
      formats: cRow.formats ?? [],
      auditoriumCount: Number(cRow.auditorium_count),
      activeShowtimesCount: showtimes.filter((s) => s.salesState === 'OPEN').length,
      showtimes,
      movies,
      ...(issues.length > 0 ? { issues } : {}),
    };
  }

  async listShowtimes(filters: {
    movieId?: string;
    cinemaId?: string;
    localDate?: string;
    timeFrom?: string;
    timeTo?: string;
    format?: string;
    now?: Date;
    testFault?: string;
  }): Promise<{
    showtimes: PublicShowtimeSnippet[];
    issues: DiscoveryIssueCode[];
  }> {
    const params: unknown[] = [];
    const conditions: string[] = ['c.is_active = TRUE', 's.is_published = TRUE'];

    let resolvedMovieId = filters.movieId;
    const issues: DiscoveryIssueCode[] = [];

    if (filters.movieId) {
      // Allow slug lookup via Catalog owner; fail closed on Catalog outage per FR-002.
      const movieLookup = await this.catalogClient.getPublishedMovie(filters.movieId, {
        testFault: filters.testFault,
      });
      if (!movieLookup.ok) {
        return { showtimes: [], issues: ['CATALOG_DEGRADED'] };
      }
      if (!movieLookup.found) {
        return { showtimes: [], issues };
      }
      resolvedMovieId = movieLookup.movie.movieId;
      params.push(resolvedMovieId);
      conditions.push(`s.movie_id = $${params.length}`);
    }

    if (filters.cinemaId) {
      params.push(filters.cinemaId);
      conditions.push(`(s.cinema_id = $${params.length} OR c.slug = $${params.length})`);
    }

    // Half-open [timeFrom, timeTo) evaluated strictly on EACH single showtime row in cinema timezone.
    if (filters.localDate) {
      params.push(filters.localDate);
      conditions.push(
        `TO_CHAR(s.start_time AT TIME ZONE c.timezone, 'YYYY-MM-DD') = $${params.length}`,
      );
    }
    if (filters.timeFrom) {
      params.push(filters.timeFrom);
      conditions.push(
        `TO_CHAR(s.start_time AT TIME ZONE c.timezone, 'HH24:MI') >= $${params.length}`,
      );
    }
    if (filters.timeTo) {
      params.push(filters.timeTo);
      conditions.push(
        `TO_CHAR(s.start_time AT TIME ZONE c.timezone, 'HH24:MI') < $${params.length}`,
      );
    }
    if (filters.format) {
      params.push(filters.format);
      conditions.push(`LOWER(s.format) = LOWER($${params.length})`);
    }

    const res = await this.pool.query<ShowtimeJoinedRow>(
      `
      SELECT
        s.showtime_id,
        s.movie_id,
        s.cinema_id,
        c.name AS cinema_name,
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
        s.booking_cutoff_minutes,
        s.revision
      FROM showtimes s
      JOIN cinemas c ON c.cinema_id = s.cinema_id
      JOIN auditoriums a ON a.auditorium_id = s.auditorium_id AND a.cinema_id = s.cinema_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY s.start_time ASC, s.showtime_id ASC
      `,
      params,
    );

    const now = filters.now ?? new Date();
    let showtimes = res.rows.map((r) => mapShowtimeRowToSnippet(r, now));

    // When listing across all movies, filter against published Catalog movies and drop unverified ones on failure.
    if (!filters.movieId && showtimes.length > 0) {
      const cat = await this.catalogClient.listPublishedMovies({
        ids: Array.from(new Set(showtimes.map((s) => s.movieId!).filter(Boolean))),
        testFault: filters.testFault,
      });
      if (cat.ok) {
        const publishedIds = new Set(cat.movies.map((m) => m.movieId));
        showtimes = showtimes.filter((s) => s.movieId && publishedIds.has(s.movieId));
      } else {
        showtimes = [];
        issues.push('CATALOG_DEGRADED');
      }
    }

    return { showtimes, issues };
  }
}
