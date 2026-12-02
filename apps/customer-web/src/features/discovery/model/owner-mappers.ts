import type { DiscoveryMovieCard, PublicShowtimeSnippet } from '@platform/contracts';
import type { CinemaItem, MovieItem, ReviewItem } from './types.ts';
import type {
  CinemaDetail,
  CinemaMovieShowtime,
  CinemaSummary,
} from '../../cinemas/model/types.ts';
import type {
  DaySchedule,
  MovieCastMember,
  MovieDetailData,
  MovieReviewItem,
  RelatedMovieCard,
} from '../../movie-details/model/types.ts';
import type { MoviePhotoItem, MovieVideoItem } from '../../movie-details/model/media-fixtures.ts';
import type {
  CinemaDetailPageData,
  CinemaDirectoryPageData,
  HomeDiscoveryPageData,
  MovieDetailPageData,
} from '../../../server/discovery-public.ts';

export interface QuickBookingDynamicOptions {
  cinemas: Array<{ id: string; slug: string; name: string }>;
  movies: Array<{ id: string; slug: string; name: string }>;
  dates: Array<{ id: string; label: string }>;
  showtimes: Array<{
    id: string;
    movieId: string;
    movieSlug: string;
    cinemaId: string;
    date: string;
    label: string;
    salesState: string;
    format?: string;
    basePriceVnd?: number | null;
    offerRevision?: number;
  }>;
}

const WEEKDAYS_VI = [
  'Chủ Nhật',
  'Thứ Hai',
  'Thứ Ba',
  'Thứ Tư',
  'Thứ Năm',
  'Thứ Sáu',
  'Thứ Bảy',
];

function formatShortDateVi(isoDate: string): { shortDate: string; dayOfWeek: string; fullDate: string } {
  const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  if (!y || !m || !d) {
    return { shortDate: isoDate, dayOfWeek: 'Lịch chiếu', fullDate: isoDate };
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = WEEKDAYS_VI[dt.getUTCDay()] ?? 'Lịch chiếu';
  const dd = String(d).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  return {
    shortDate: `${dd}/${mm}`,
    dayOfWeek,
    fullDate: `${dd}/${mm}/${y}`,
  };
}

function formatPriceLabel(price: number | null, confirmed: boolean): string {
  if (!confirmed || price === null) return 'Chưa công bố giá vé';
  return `${price.toLocaleString('vi-VN')} đ`;
}

export function mapDiscoveryCardToMovieItem(
  card: DiscoveryMovieCard,
  index = 0,
): MovieItem {
  return {
    id: card.movieId,
    title: card.title,
    slug: card.slug,
    format: card.formats.join(' / ') || '2D',
    ageRating: card.ageRating,
    durationMinutes: card.durationMinutes,
    genres: card.genres,
    posterUrl: card.posterUrl ?? '',
    backdropUrl: card.backdropUrl ?? card.posterUrl ?? '',
    isHero: index === 0 || card.slug === 'chuyen-tau-cuoi-he',
    status: card.releaseStatus === 'COMING_SOON' ? 'upcoming' : 'showing',
  };
}

export function mapHomeDiscoveryToViewProps(data: HomeDiscoveryPageData): {
  heroMovie: MovieItem | null;
  movies: MovieItem[];
  featuredCinemas: CinemaItem[];
  reviews: ReviewItem[];
  spotlightMovieSlug: string | null;
  quickOptions: QuickBookingDynamicOptions;
} {
  const rawMovies = data.movies.map((m, idx) => mapDiscoveryCardToMovieItem(m, idx));
  const heroMovie =
    rawMovies.find((m) => m.slug === 'chuyen-tau-cuoi-he') ?? rawMovies[0] ?? null;
  const movies = heroMovie
    ? [heroMovie, ...rawMovies.filter((m) => m.id !== heroMovie.id)]
    : rawMovies;

  const featuredCinemas: CinemaItem[] = data.cinemas.map((cinema) => {
    const cinemaShowtimes = data.showtimes.filter(
      (s) => s.cinemaId === cinema.cinemaId && s.salesState === 'OPEN',
    );
    const nextShow = cinemaShowtimes[0];
    return {
      id: cinema.slug,
      name: cinema.name,
      badge: cinema.formats[0] ?? '2D',
      address: cinema.address,
      features: cinema.amenities.join(' · ') || cinema.formats.join(' · '),
      todayShowtimesCount: cinemaShowtimes.length,
      nextShowtime: nextShow
        ? `${nextShow.localTime} (${nextShow.localDate})`
        : 'Đang cập nhật',
    };
  });

  const dateSet = Array.from(new Set(data.showtimes.map((s) => s.localDate))).sort();
  const movieSlugMap = new Map(data.movies.map((m) => [m.movieId, m.slug]));

  const quickOptions: QuickBookingDynamicOptions = {
    cinemas: data.cinemas.map((c) => ({
      id: c.cinemaId,
      slug: c.slug,
      name: c.name,
    })),
    movies: data.movies
      .filter((m) => m.releaseStatus === 'NOW_SHOWING')
      .map((m) => ({
        id: m.movieId,
        slug: m.slug,
        name: m.title,
      })),
    dates: dateSet.map((d) => {
      const f = formatShortDateVi(d);
      return { id: d, label: `${f.dayOfWeek} · ${f.fullDate}` };
    }),
    showtimes: data.showtimes
      .filter((s) => s.salesState === 'OPEN' && s.availabilityState !== 'SALES_STOPPED')
      .map((s) => ({
        id: s.showtimeId,
        movieId: s.movieId ?? '',
        movieSlug: movieSlugMap.get(s.movieId ?? '') ?? s.movieId ?? '',
        cinemaId: s.cinemaId,
        date: s.localDate,
        label: `${s.localTime} · ${s.format}`,
        salesState: s.salesState,
        format: s.format,
        basePriceVnd: s.basePriceVnd,
        offerRevision: s.offerRevision,
      })),
  };

  const reviews: ReviewItem[] = (data.reviews ?? []).map((r) => ({
    id: r.reviewId,
    author: r.authorDisplayName,
    badge: r.isVerifiedTicket ? 'Đã mua vé xác thực' : 'Đánh giá công khai',
    rating: `${r.rating}/5 ★`,
    sentiment: r.hasSpoiler
      ? r.spoilerLabel ?? 'Có tiết lộ nội dung'
      : 'Công khai từ Cộng đồng',
    quote: r.body,
    movieSlug: heroMovie?.slug,
  }));

  return {
    heroMovie,
    movies,
    featuredCinemas,
    reviews,
    spotlightMovieSlug: heroMovie?.slug ?? null,
    quickOptions,
  };
}

export function mapMovieDetailToViewProps(data: MovieDetailPageData): {
  movie: MovieDetailData | null;
  videos: MovieVideoItem[];
  photos: MoviePhotoItem[];
} {
  if (!data.movie) {
    return { movie: null, videos: [], photos: [] };
  }
  const m = data.movie;
  const cinemaLookup = new Map(data.cinemas.map((c) => [c.cinemaId, c]));

  const dayMap = new Map<string, PublicShowtimeSnippet[]>();
  for (const st of data.showtimes) {
    const arr = dayMap.get(st.localDate) ?? [];
    arr.push(st);
    dayMap.set(st.localDate, arr);
  }

  const schedule: DaySchedule[] = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([isoDate, slots]) => {
      const fmt = formatShortDateVi(isoDate);
      const cinemaGroup = new Map<string, PublicShowtimeSnippet[]>();
      for (const s of slots) {
        const list = cinemaGroup.get(s.cinemaId) ?? [];
        list.push(s);
        cinemaGroup.set(s.cinemaId, list);
      }

      return {
        date: fmt.shortDate,
        dayOfWeek: fmt.dayOfWeek,
        label: `${fmt.dayOfWeek.toUpperCase()} · ${fmt.shortDate}`,
        cinemas: Array.from(cinemaGroup.entries()).map(([cinemaId, cSlots]) => {
          const cinema = cinemaLookup.get(cinemaId);
          return {
            cinemaId,
            cinemaName: cinema?.name ?? cSlots[0]?.cinemaName ?? cinemaId,
            cinemaSlug: cinema?.slug ?? cinemaId,
            address: cinema?.address ?? 'Đang cập nhật địa chỉ rạp',
            badge: cinema?.formats[0] ?? '2D',
            slots: cSlots.map((slot) => ({
              id: slot.showtimeId,
              time: slot.localTime,
              format: slot.format,
              screen: slot.auditoriumName ?? slot.format,
              price: slot.basePriceVnd,
              priceFormatted: formatPriceLabel(slot.basePriceVnd, slot.priceConfirmed),
              salesState: slot.salesState,
              availabilityState: slot.availabilityState,
              priceConfirmed: slot.priceConfirmed,
              offerRevision: slot.offerRevision,
              status:
                slot.salesState !== 'OPEN' || slot.availabilityState === 'SALES_STOPPED'
                  ? 'sold_out'
                  : slot.availabilityState === 'SOLD_OUT'
                    ? 'sold_out'
                    : slot.availabilityState === 'FEW_LEFT'
                      ? 'almost_full'
                      : 'available',
            })),
          };
        }),
      };
    });

  const media = m.media ?? [];
  const videos: MovieVideoItem[] = media
    .filter((item) => item.mediaType === 'TRAILER' || item.mediaType === 'TEASER')
    .map((item) => {
      const secs = item.durationSeconds ?? 120;
      const minsStr = String(Math.floor(secs / 60)).padStart(2, '0');
      const secsStr = String(secs % 60).padStart(2, '0');
      return {
        id: item.mediaId,
        title: item.title,
        category: item.mediaType === 'TEASER' ? 'teaser' : 'trailer',
        duration: `${minsStr}:${secsStr}`,
        durationSeconds: secs,
        thumbnailUrl: item.thumbnailUrl ?? m.backdropUrl ?? m.posterUrl ?? '',
        videoUrl: item.url,
        officialTitle: `${m.title.toUpperCase()} — ${item.title.toUpperCase()}`,
        credits: `${m.director ? `Đạo diễn: ${m.director}` : ''}${m.cast?.length ? ` · Diễn viên: ${m.cast.join(', ')}` : ''}`,
        synopsis: m.synopsis ?? '',
        resolutions: ['1080p Full HD', '720p HD', 'Tự động'],
        hasCaptions: true,
      };
    });

  const photos: MoviePhotoItem[] = media
    .filter(
      (item) =>
        item.mediaType === 'STILL' ||
        item.mediaType === 'POSTER' ||
        item.mediaType === 'BACKDROP',
    )
    .map((item, idx) => ({
      id: item.mediaId,
      title: item.title,
      category:
        item.mediaType === 'POSTER'
          ? 'posters'
          : item.mediaType === 'BACKDROP'
            ? 'bts'
            : 'stills',
      categoryLabel:
        item.mediaType === 'POSTER'
          ? 'Poster chính thức'
          : item.mediaType === 'BACKDROP'
            ? 'Ảnh nền'
            : 'Ảnh phân cảnh',
      imageUrl: item.url,
      width: 320,
      height: item.aspectRatio === '2:3' ? 460 : 200,
      column: (idx % 5) + 1,
      dimensionsText: `${item.aspectRatio ?? '16:9'} · Đã duyệt phát hành`,
      caption: item.title,
    }));

  const relatedMovies: RelatedMovieCard[] = data.relatedMovies.map((rel) => ({
    id: rel.movieId,
    title: rel.title,
    slug: rel.slug,
    genre: rel.genres.join(' / '),
    posterUrl: rel.posterUrl ?? '',
  }));

  const reviews: MovieReviewItem[] = data.reviews.map((r) => ({
    id: r.reviewId,
    author: r.authorDisplayName,
    badge: r.isVerifiedTicket ? 'Đã mua vé xác thực' : 'Đánh giá công khai',
    rating: r.rating,
    date: r.publishedAt.slice(0, 10),
    comment: r.body,
    likes: 0,
    hasSpoiler: r.hasSpoiler,
    spoilerLabel: r.spoilerLabel,
  }));

  const cast: MovieCastMember[] = (m.cast ?? []).map((name) => ({
    name,
    role: 'Diễn viên chính',
  }));

  const mins = m.durationMinutes;
  const durationFormatted = `${Math.floor(mins / 60)}g ${String(mins % 60).padStart(2, '0')}p`;

  const movieDetail: MovieDetailData = {
    id: m.movieId,
    slug: m.slug,
    title: m.title,
    englishTitle: m.originalTitle ?? m.title,
    director: m.director ?? 'Đang cập nhật',
    cast,
    synopsis: m.synopsis ?? '',
    durationMinutes: m.durationMinutes,
    durationFormatted,
    ageRating: m.ageRating,
    releaseDate: m.releaseDate ?? 'Đang cập nhật',
    genres: m.genres,
    formats: m.formats,
    cineScore: data.ratingSummary?.averageScore ?? 0,
    reviewsCount: data.ratingSummary?.totalReviews ?? 0,
    posterUrl: m.posterUrl ?? '',
    backdropUrl: m.backdropUrl ?? m.posterUrl ?? '',
    trailerUrl: videos[0]?.videoUrl ?? '',
    trailerDuration: videos[0]?.duration ?? '',
    galleryCount: photos.length,
    schedule,
    reviews,
    relatedMovies,
  };

  return {
    movie: movieDetail,
    videos,
    photos,
  };
}

export function mapCinemaDirectoryToViewProps(
  data: CinemaDirectoryPageData,
): CinemaSummary[] {
  return data.cinemas.map((c) => ({
    id: c.cinemaId,
    name: c.name,
    slug: c.slug,
    city: c.city,
    statusText:
      (c.activeShowtimesCount ?? 0) > 0
        ? `Đang mở bán · ${c.activeShowtimesCount} suất`
        : 'Đang mở cửa',
    isOpen: true,
    address: c.address,
    formats: c.formats,
    imageUrl: c.imageUrl ?? '',
  }));
}

export function mapCinemaDetailToViewProps(
  data: CinemaDetailPageData,
): CinemaDetail | null {
  if (!data.cinema) return null;
  const c = data.cinema;

  const dateStrings = Array.from(new Set(c.showtimes.map((s) => s.localDate))).sort();
  const availableDates = dateStrings.map((d, idx) => {
    const f = formatShortDateVi(d);
    return {
      id: d,
      label: `${f.dayOfWeek} (${f.shortDate})`,
      dateStr: f.fullDate,
      isActive: idx === 0,
    };
  });

  const movieMetaMap = new Map((c.movies ?? []).map((m) => [m.movieId, m]));
  const groupedByMovie = new Map<string, PublicShowtimeSnippet[]>();
  for (const st of c.showtimes) {
    if (!st.movieId) continue;
    const arr = groupedByMovie.get(st.movieId) ?? [];
    arr.push(st);
    groupedByMovie.set(st.movieId, arr);
  }

  const movies: CinemaMovieShowtime[] = Array.from(groupedByMovie.entries()).map(
    ([movieId, movieSlots]) => {
      const meta = movieMetaMap.get(movieId);
      const byFormat = new Map<string, PublicShowtimeSnippet[]>();
      for (const s of movieSlots) {
        const key = `${s.format}||${s.auditoriumName ?? s.format}`;
        const list = byFormat.get(key) ?? [];
        list.push(s);
        byFormat.set(key, list);
      }

      const formats = Array.from(byFormat.entries()).map(([key, slots], idx) => {
        const [fmtName, hallName] = key.split('||');
        const confirmedPrices = slots
          .filter((s) => s.priceConfirmed && s.basePriceVnd !== null)
          .map((s) => s.basePriceVnd!);
        const minPrice = confirmedPrices.length > 0 ? Math.min(...confirmedPrices) : null;

        return {
          id: `${movieId}_fmt_${idx}`,
          formatTitle: `${fmtName} · Phụ đề tiếng Việt`,
          hallName: hallName ?? fmtName,
          priceFromFormatted:
            minPrice !== null
              ? `Giá từ ${minPrice.toLocaleString('vi-VN')} đ`
              : 'Chưa công bố giá vé',
          slots: slots.map((s) => ({
            id: s.showtimeId,
            time: s.localTime,
            format: s.format,
            price: s.basePriceVnd,
            priceFormatted: formatPriceLabel(s.basePriceVnd, s.priceConfirmed),
            availableSeats: s.availableSeatsCount,
            salesState: s.salesState,
            availabilityState: s.availabilityState,
            priceConfirmed: s.priceConfirmed,
            offerRevision: s.offerRevision,
            localDate: s.localDate,
            isHot:
              s.availableSeatsCount !== null &&
              s.availableSeatsCount <= 15 &&
              s.salesState === 'OPEN',
          })),
        };
      });

      return {
        id: movieId,
        title: meta?.title ?? movieId,
        slug: meta?.slug ?? movieId,
        posterUrl: meta?.posterUrl ?? '',
        ageRating: meta?.ageRating ?? 'T13',
        durationMinutes: meta?.durationMinutes ?? 110,
        genres: meta?.genres ?? [],
        director: '',
        language: 'Phụ đề tiếng Việt',
        formats,
      };
    },
  );

  return {
    id: c.cinemaId,
    name: c.name,
    slug: c.slug,
    statusText: 'Đang mở cửa · Lịch chiếu trực tuyến',
    isOpen: true,
    address: c.address,
    district: c.district ?? '',
    city: c.city,
    mapQuery: `https://maps.google.com/?q=${encodeURIComponent(c.name)}`,
    billboardTag: `CINEMA · ${c.name.toUpperCase()}`,
    billboardImageUrl: c.imageUrl ?? '',
    amenities: c.amenities.map((label, idx) => ({
      id: `amen_${idx}`,
      iconName: idx % 4 === 0 ? 'film' : idx % 4 === 1 ? 'food' : idx % 4 === 2 ? 'car' : 'wheelchair',
      label,
    })),
    availableDates,
    movies,
  };
}
