import { headers } from 'next/headers';
import type {
  DiscoveryCinemaDetailDto,
  DiscoveryCinemaSummaryDto,
  DiscoveryIssueCode,
  DiscoveryMovieCard,
  DiscoveryMovieDetailDto,
  DiscoveryPage,
  MovieRatingSummary,
  PersonalizationState,
  PublicReviewDto,
  PublicShowtimeSnippet,
  SelectionResult,
} from '@platform/contracts';
import {
  callOwnerServiceJson,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
  type DiscoveryScopeContext,
} from './discovery-client.ts';
import type { SignalPersonalizationSnapshot } from '../features/discovery/model/personalization-context.ts';

export async function loadSignalPersonalization(): Promise<SignalPersonalizationSnapshot | null> {
  const { cinemaCoreUrl } = resolveDiscoveryOwnerUrls();
  if (!cinemaCoreUrl) return null;
  const request = new Request('http://localhost/', { headers: await headers() });
  const scope = await resolveDiscoveryScope(request);
  if (scope.scopeType === 'PUBLIC') return null;
  const result = await callOwnerServiceJson<PersonalizationState>(
    cinemaCoreUrl, '/internal/discovery/personalization',
    { method: 'GET', scope, diagnosticService: 'cinema-core' },
  );
  if (
    !result.ok || result.data.mode !== 'ON' || result.data.status !== 'ACTIVE' ||
    result.data.scopeMarker !== scope.scopeMarker
  ) return null;
  const { scopeMarker, stateRevision, resetEpoch, mode, status } = result.data;
  return { scopeMarker, stateRevision, resetEpoch, mode, status };
}

export type OwnerSourceStatus = 'OK' | 'UNCONFIGURED' | 'DEGRADED' | 'NOT_FOUND';
type ScheduleStatus = 'CONFIRMED' | 'PARTIAL' | 'UNAVAILABLE';

export interface HomeDiscoveryPageData {
  movies: DiscoveryMovieCard[];
  cinemas: DiscoveryCinemaSummaryDto[];
  showtimes: PublicShowtimeSnippet[];
  reviews: PublicReviewDto[];
  catalogStatus: OwnerSourceStatus;
  coreStatus: OwnerSourceStatus;
  communityStatus: OwnerSourceStatus;
  issues: DiscoveryIssueCode[];
  personalization: PersonalizationState | null;
}

export interface MovieDetailPageData {
  movie: DiscoveryMovieDetailDto | null;
  showtimes: PublicShowtimeSnippet[];
  cinemas: DiscoveryCinemaSummaryDto[];
  relatedMovies: DiscoveryMovieCard[];
  reviews: PublicReviewDto[];
  ratingSummary: MovieRatingSummary | null;
  catalogStatus: OwnerSourceStatus;
  coreStatus: OwnerSourceStatus;
  scheduleStatus: ScheduleStatus;
  communityStatus: OwnerSourceStatus;
  issues: DiscoveryIssueCode[];
}

export interface CinemaDirectoryPageData {
  cinemas: DiscoveryCinemaSummaryDto[];
  coreStatus: OwnerSourceStatus;
  issues: DiscoveryIssueCode[];
}

export interface CinemaDetailPageData {
  cinema: DiscoveryCinemaDetailDto | null;
  allCinemas: DiscoveryCinemaSummaryDto[];
  catalogStatus: OwnerSourceStatus;
  coreStatus: OwnerSourceStatus;
  issues: DiscoveryIssueCode[];
}

export interface SeatBoundaryPageData {
  mode: 'VERIFIED_HANDOFF' | 'BLOCKED' | 'SELECT_SHOWTIME_FIRST' | 'UNCONFIGURED';
  movie: DiscoveryMovieDetailDto | null;
  cinemas: DiscoveryCinemaSummaryDto[];
  showtimes: PublicShowtimeSnippet[];
  selectionResult: SelectionResult | null;
  issues: string[];
  message: string;
  returnToPath?: string;
  requiresEmailVerification?: boolean;
  scheduleStatus?: ScheduleStatus;
}

async function fetchRatingSummariesMap(
  movieIds: string[],
  communityUrl: string | null,
  scope?: DiscoveryScopeContext,
): Promise<{
  ratings: Map<string, MovieRatingSummary>;
  status: OwnerSourceStatus;
}> {
  if (!communityUrl) {
    return { ratings: new Map(), status: 'UNCONFIGURED' };
  }
  if (movieIds.length === 0) {
    return { ratings: new Map(), status: 'OK' };
  }
  const qs = new URLSearchParams({ movieIds: movieIds.join(',') });
  const res = await callOwnerServiceJson<{
    summaries: Record<string, MovieRatingSummary>;
  }>(communityUrl, `/internal/public/ratings/summary?${qs.toString()}`, {
    method: 'GET',
    scope,
    diagnosticService: 'community-service',
    timeoutMs: 2_000,
  });

  if (!res.ok) {
    return { ratings: new Map(), status: 'DEGRADED' };
  }
  const map = new Map<string, MovieRatingSummary>();
  if (res.data?.summaries) {
    for (const [k, v] of Object.entries(res.data.summaries)) {
      map.set(k, v);
    }
  }
  return { ratings: map, status: 'OK' };
}

export async function loadHomeDiscoveryData(
  scope?: DiscoveryScopeContext,
): Promise<HomeDiscoveryPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  const issues: DiscoveryIssueCode[] = [];

  if (!urls.catalogServiceUrl) {
    issues.push('CATALOG_DEGRADED');
  }
  if (!urls.cinemaCoreUrl) {
    issues.push('CORE_DEGRADED');
  }

  const [moviesRes, cinemasRes, showtimesRes, personalizationRes] = await Promise.all([
    urls.catalogServiceUrl
      ? callOwnerServiceJson<{ movies: DiscoveryMovieCard[] }>(
          urls.catalogServiceUrl,
          '/internal/public/movies',
          { method: 'GET', scope, diagnosticService: 'catalog-service' },
        )
      : Promise.resolve(null),
    urls.cinemaCoreUrl
      ? callOwnerServiceJson<{ cinemas: DiscoveryCinemaSummaryDto[] }>(
          urls.cinemaCoreUrl,
          '/internal/public/cinemas',
          { method: 'GET', scope, diagnosticService: 'cinema-core' },
        )
      : Promise.resolve(null),
    urls.cinemaCoreUrl
      ? callOwnerServiceJson<{ showtimes: PublicShowtimeSnippet[] }>(
          urls.cinemaCoreUrl,
          '/internal/public/showtimes',
          { method: 'GET', scope, diagnosticService: 'cinema-core' },
        )
      : Promise.resolve(null),
    urls.cinemaCoreUrl && scope
      ? callOwnerServiceJson<PersonalizationState>(
          urls.cinemaCoreUrl,
          '/internal/discovery/personalization',
          { method: 'GET', scope, diagnosticService: 'cinema-core', timeoutMs: 1_500 },
        )
      : Promise.resolve(null),
  ]);

  let catalogStatus: OwnerSourceStatus = !urls.catalogServiceUrl
    ? 'UNCONFIGURED'
    : moviesRes?.ok
      ? 'OK'
      : 'DEGRADED';
  if (moviesRes && !moviesRes.ok) issues.push('CATALOG_DEGRADED');

  const coreOk = Boolean(cinemasRes?.ok && showtimesRes?.ok);
  let coreStatus: OwnerSourceStatus = !urls.cinemaCoreUrl
    ? 'UNCONFIGURED'
    : coreOk
      ? 'OK'
      : 'DEGRADED';
  if (urls.cinemaCoreUrl && !coreOk) issues.push('CORE_DEGRADED');

  let movies = moviesRes?.ok ? moviesRes.data.movies : [];
  const cinemas = cinemasRes?.ok ? cinemasRes.data.cinemas : [];
  const showtimes = showtimesRes?.ok ? showtimesRes.data.showtimes : [];

  const ratingsResult = await fetchRatingSummariesMap(
    movies.map((m) => m.movieId),
    urls.communityServiceUrl,
    scope,
  );
  const spotlightMovie =
    movies.find((m) => m.slug === 'chuyen-tau-cuoi-he') ?? movies[0] ?? null;
  const featuredReviewsRes =
    urls.communityServiceUrl && spotlightMovie
      ? await callOwnerServiceJson<{ reviews: PublicReviewDto[] }>(
          urls.communityServiceUrl,
          `/internal/public/movies/${encodeURIComponent(spotlightMovie.movieId)}/reviews?limit=6`,
          { method: 'GET', scope, diagnosticService: 'community-service', timeoutMs: 2_000 },
        )
      : null;

  const communityDegraded =
    ratingsResult.status === 'DEGRADED' ||
    Boolean(urls.communityServiceUrl && spotlightMovie && featuredReviewsRes && !featuredReviewsRes.ok);
  const communityStatus: OwnerSourceStatus = !urls.communityServiceUrl
    ? 'UNCONFIGURED'
    : communityDegraded
      ? 'DEGRADED'
      : 'OK';
  if (communityStatus === 'DEGRADED' && !issues.includes('COMMUNITY_DEGRADED')) {
    issues.push('COMMUNITY_DEGRADED');
  }

  movies = movies.map((m) => {
    const rating = ratingsResult.ratings.get(m.movieId);
    const matchingShows = showtimes.filter((s) => s.movieId === m.movieId);
    const openShows = matchingShows.filter(
      (s) => s.salesState === 'OPEN' && s.availabilityState !== 'SALES_STOPPED',
    );
    return {
      ...m,
      ...(rating ? { ratingSummary: rating } : {}),
      matchingShowtimesCount: openShows.length,
      nextShowtime: openShows[0] ?? matchingShows[0] ?? null,
    };
  });

  if (scope?.issues.length) {
    for (const iss of scope.issues) {
      if (!issues.includes(iss)) issues.push(iss);
    }
  }

  return {
    movies,
    cinemas,
    showtimes,
    reviews: featuredReviewsRes?.ok ? featuredReviewsRes.data.reviews : [],
    catalogStatus,
    coreStatus,
    communityStatus,
    issues,
    personalization: personalizationRes?.ok ? personalizationRes.data : null,
  };
}

export async function loadMovieDetailData(
  idOrSlug: string,
  scope?: DiscoveryScopeContext,
): Promise<MovieDetailPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  const issues: DiscoveryIssueCode[] = [];

  if (!urls.catalogServiceUrl) {
    return {
      movie: null,
      showtimes: [],
      cinemas: [],
      relatedMovies: [],
      reviews: [],
      ratingSummary: null,
      catalogStatus: 'UNCONFIGURED',
      coreStatus: urls.cinemaCoreUrl ? 'OK' : 'UNCONFIGURED',
      scheduleStatus: 'UNAVAILABLE',
      communityStatus: urls.communityServiceUrl ? 'OK' : 'UNCONFIGURED',
      issues: ['CATALOG_DEGRADED'],
    };
  }

  const movieRes = await callOwnerServiceJson<{ movie: DiscoveryMovieDetailDto }>(
    urls.catalogServiceUrl,
    `/internal/public/movies/${encodeURIComponent(idOrSlug)}`,
    { method: 'GET', scope, diagnosticService: 'catalog-service' },
  );

  if (!movieRes.ok) {
    return {
      movie: null,
      showtimes: [],
      cinemas: [],
      relatedMovies: [],
      reviews: [],
      ratingSummary: null,
      catalogStatus: movieRes.status === 404 ? 'NOT_FOUND' : 'DEGRADED',
      coreStatus: urls.cinemaCoreUrl ? 'OK' : 'UNCONFIGURED',
      scheduleStatus: 'UNAVAILABLE',
      communityStatus: urls.communityServiceUrl ? 'OK' : 'UNCONFIGURED',
      issues: movieRes.status === 404 ? [] : ['CATALOG_DEGRADED'],
    };
  }

  const movie = movieRes.data.movie;

  const [allMoviesRes, cinemasRes, showtimesRes, reviewsRes] = await Promise.all([
    callOwnerServiceJson<{ movies: DiscoveryMovieCard[] }>(
      urls.catalogServiceUrl,
      '/internal/public/movies',
      { method: 'GET', scope, diagnosticService: 'catalog-service' },
    ),
    urls.cinemaCoreUrl
      ? callOwnerServiceJson<{ cinemas: DiscoveryCinemaSummaryDto[] }>(
          urls.cinemaCoreUrl,
          '/internal/public/cinemas',
          { method: 'GET', scope, diagnosticService: 'cinema-core' },
        )
      : Promise.resolve(null),
    urls.cinemaCoreUrl
      ? callOwnerServiceJson<{ showtimes: PublicShowtimeSnippet[]; issues?: DiscoveryIssueCode[] }>(
          urls.cinemaCoreUrl,
          `/internal/public/showtimes?movieId=${encodeURIComponent(movie.movieId)}`,
          { method: 'GET', scope, diagnosticService: 'cinema-core' },
        )
      : Promise.resolve(null),
    urls.communityServiceUrl
      ? callOwnerServiceJson<{
          ratingSummary: MovieRatingSummary;
          reviews: PublicReviewDto[];
        }>(
          urls.communityServiceUrl,
          `/internal/public/movies/${encodeURIComponent(movie.movieId)}/reviews`,
          { method: 'GET', scope, diagnosticService: 'community-service', timeoutMs: 2_000 },
        )
      : Promise.resolve(null),
  ]);

  let coreStatus: OwnerSourceStatus = !urls.cinemaCoreUrl
    ? 'UNCONFIGURED'
    : cinemasRes?.ok && showtimesRes?.ok
      ? 'OK'
      : 'DEGRADED';
  if (urls.cinemaCoreUrl && coreStatus === 'DEGRADED') {
    issues.push('CORE_DEGRADED');
  }
  const schedule = showtimesRes?.ok ? showtimesRes.data : null;
  const confirmedShowtimes = Array.isArray(schedule?.showtimes) ? schedule.showtimes : null;
  const scheduleIssues = Array.isArray(schedule?.issues) ? schedule.issues : [];
  const scheduleStatus: ScheduleStatus = !confirmedShowtimes
    ? 'UNAVAILABLE'
    : scheduleIssues.length === 0
      ? 'CONFIRMED'
      : confirmedShowtimes.length > 0 ? 'PARTIAL' : 'UNAVAILABLE';
  issues.push(...scheduleIssues);
  if (scheduleStatus === 'UNAVAILABLE' && !issues.includes('SCHEDULE_UNAVAILABLE')) {
    issues.push('SCHEDULE_UNAVAILABLE');
  }

  let communityStatus: OwnerSourceStatus = !urls.communityServiceUrl
    ? 'UNCONFIGURED'
    : reviewsRes?.ok
      ? 'OK'
      : 'DEGRADED';
  if (urls.communityServiceUrl && !reviewsRes?.ok) {
    issues.push('COMMUNITY_DEGRADED');
  }

  const relatedMovies = (allMoviesRes.ok ? allMoviesRes.data.movies : [])
    .filter((m) => m.movieId !== movie.movieId && m.releaseStatus !== 'UNPUBLISHED')
    .slice(0, 4);

  return {
    movie: {
      ...movie,
      ...(reviewsRes?.ok ? { ratingSummary: reviewsRes.data.ratingSummary } : {}),
    },
    showtimes: confirmedShowtimes ?? [],
    cinemas: cinemasRes?.ok ? cinemasRes.data.cinemas : [],
    relatedMovies,
    reviews: reviewsRes?.ok ? reviewsRes.data.reviews : [],
    ratingSummary: reviewsRes?.ok ? reviewsRes.data.ratingSummary : null,
    catalogStatus: 'OK',
    coreStatus,
    scheduleStatus,
    communityStatus,
    issues,
  };
}

export async function loadCinemaDirectoryData(
  scope?: DiscoveryScopeContext,
): Promise<CinemaDirectoryPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    return {
      cinemas: [],
      coreStatus: 'UNCONFIGURED',
      issues: ['CORE_DEGRADED'],
    };
  }
  const res = await callOwnerServiceJson<{ cinemas: DiscoveryCinemaSummaryDto[] }>(
    urls.cinemaCoreUrl,
    '/internal/public/cinemas',
    { method: 'GET', scope, diagnosticService: 'cinema-core' },
  );
  if (!res.ok) {
    return {
      cinemas: [],
      coreStatus: 'DEGRADED',
      issues: ['CORE_DEGRADED'],
    };
  }
  return {
    cinemas: res.data.cinemas,
    coreStatus: 'OK',
    issues: [],
  };
}

export async function loadCinemaDetailData(
  idOrSlug: string,
  scope?: DiscoveryScopeContext,
): Promise<CinemaDetailPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    return {
      cinema: null,
      allCinemas: [],
      catalogStatus: urls.catalogServiceUrl ? 'OK' : 'UNCONFIGURED',
      coreStatus: 'UNCONFIGURED',
      issues: ['CORE_DEGRADED'],
    };
  }

  const [detailRes, listRes] = await Promise.all([
    callOwnerServiceJson<{ cinema: DiscoveryCinemaDetailDto }>(
      urls.cinemaCoreUrl,
      `/internal/public/cinemas/${encodeURIComponent(idOrSlug)}`,
      { method: 'GET', scope, diagnosticService: 'cinema-core' },
    ),
    callOwnerServiceJson<{ cinemas: DiscoveryCinemaSummaryDto[] }>(
      urls.cinemaCoreUrl,
      '/internal/public/cinemas',
      { method: 'GET', scope, diagnosticService: 'cinema-core' },
    ),
  ]);

  if (!detailRes.ok) {
    return {
      cinema: null,
      allCinemas: listRes.ok ? listRes.data.cinemas : [],
      catalogStatus: urls.catalogServiceUrl ? 'OK' : 'UNCONFIGURED',
      coreStatus: detailRes.status === 404 ? 'NOT_FOUND' : 'DEGRADED',
      issues: detailRes.status === 404 ? [] : ['CORE_DEGRADED'],
    };
  }

  const cinema = detailRes.data.cinema;
  const issues: DiscoveryIssueCode[] = [...(cinema.issues ?? [])];
  const catalogStatus: OwnerSourceStatus = !urls.catalogServiceUrl
    ? 'UNCONFIGURED'
    : issues.includes('CATALOG_DEGRADED')
      ? 'DEGRADED'
      : 'OK';

  return {
    cinema,
    allCinemas: listRes.ok ? listRes.data.cinemas : [],
    catalogStatus,
    coreStatus: 'OK',
    issues,
  };
}

export async function loadSeatBoundaryData(params: {
  showtimeId?: string;
  movieId?: string;
  cinemaId?: string;
  expectedBasePriceVnd?: number;
  seenOfferRevision?: number;
  returnToPath?: string;
  scope?: DiscoveryScopeContext;
}): Promise<SeatBoundaryPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.catalogServiceUrl || (!urls.cinemaCoreUrl && params.showtimeId)) {
    return {
      mode: 'UNCONFIGURED',
      movie: null,
      cinemas: [],
      showtimes: [],
      selectionResult: null,
      issues: ['CATALOG_OR_CORE_UNCONFIGURED'],
      message:
        'Chưa cấu hình đầy đủ dịch vụ nguồn Catalog hoặc Cinema Core để xác minh suất chiếu trước khi giữ ghế.',
      returnToPath: params.returnToPath,
    };
  }

  if (params.showtimeId) {
    // Load matching showtime first if movieId or cinemaId was omitted in URL route params.
    let targetMovieId = params.movieId;
    let targetCinemaId = params.cinemaId;
    let matchedOfferRevision: number | undefined = params.seenOfferRevision;

    if (!targetMovieId || !targetCinemaId) {
      const showtimeLookup = await callOwnerServiceJson<{
        showtimes: PublicShowtimeSnippet[];
      }>(urls.cinemaCoreUrl, '/internal/public/showtimes', {
        method: 'GET',
        scope: params.scope,
        diagnosticService: 'cinema-core',
      });
      if (!showtimeLookup.ok) {
        return {
          mode: 'BLOCKED',
          movie: null,
          cinemas: [],
          showtimes: [],
          selectionResult: null,
          issues: ['CORE_DEGRADED'],
          message: 'Không thể kết nối Cinema Core để kiểm tra suất chiếu hiện hành.',
          returnToPath: params.returnToPath,
        };
      }
      const matched = showtimeLookup.data.showtimes.find(
        (s) => s.showtimeId === params.showtimeId,
      );
      if (!matched) {
        return {
          mode: 'BLOCKED',
          movie: null,
          cinemas: [],
          showtimes: [],
          selectionResult: null,
          issues: ['SHOWTIME_NOT_FOUND'],
          message: 'Không tìm thấy suất chiếu này hoặc phim đã ngừng công chiếu.',
          returnToPath: params.returnToPath,
        };
      }
      targetMovieId = targetMovieId ?? matched.movieId;
      targetCinemaId = targetCinemaId ?? matched.cinemaId;
      if (matchedOfferRevision === undefined && matched.offerRevision !== undefined) {
        matchedOfferRevision = matched.offerRevision;
      }
    }

    if (!targetMovieId || !targetCinemaId) {
      return {
        mode: 'BLOCKED',
        movie: null,
        cinemas: [],
        showtimes: [],
        selectionResult: null,
        issues: ['SELECTION_INCOMPLETE'],
        message: 'Thiếu thông tin phim hoặc rạp khớp với suất chiếu đã chọn.',
        returnToPath: params.returnToPath,
      };
    }

    const selRes = await callOwnerServiceJson<SelectionResult>(
      urls.cinemaCoreUrl,
      '/internal/public/selection/check',
      {
        method: 'POST',
        body: {
          movieId: targetMovieId,
          cinemaId: targetCinemaId,
          showtimeId: params.showtimeId,
          ...(params.expectedBasePriceVnd !== undefined
            ? { expectedBasePriceVnd: params.expectedBasePriceVnd }
            : {}),
          ...(matchedOfferRevision !== undefined
            ? { seenOfferRevision: matchedOfferRevision }
            : {}),
        },
        scope: params.scope,
        diagnosticService: 'cinema-core',
      },
    );

    const verifiedResult = selRes.ok
      ? selRes.data
      : (selRes.rawBody as SelectionResult | undefined) ?? null;

    if (!selRes.ok || !verifiedResult?.eligibleForBooking) {
      return {
        mode: 'BLOCKED',
        movie: null,
        cinemas: [],
        showtimes: [],
        selectionResult: verifiedResult,
        issues: verifiedResult?.issues ?? [selRes.ok ? 'UNKNOWN' : selRes.code],
        message:
          verifiedResult?.nextStep?.message ??
          (!selRes.ok ? selRes.message : 'Suất chiếu hiện không đủ điều kiện mở chọn ghế.'),
        returnToPath: params.returnToPath,
      };
    }

    return {
      mode: 'VERIFIED_HANDOFF',
      movie: null,
      cinemas: [],
      showtimes: [],
      selectionResult: verifiedResult,
      issues: [],
      requiresEmailVerification:
        params.scope?.scopeType === 'ACCOUNT' && params.scope.emailVerified === false,
      message:
        verifiedResult.nextStep?.message ??
        'Đã xác minh phim, rạp và suất chiếu trước bước chọn ghế B-01.',
      returnToPath: params.returnToPath,
    };
  }

  // Booking /booking/[movieId]/seats entry without showtimeId: load published movie + showtimes
  // so user must select and verify a live showtime via CheckSelection before any B-01 step.
  if (params.movieId) {
    const movieData = await loadMovieDetailData(params.movieId, params.scope);
    if (!movieData.movie) {
      return {
        mode: 'BLOCKED',
        movie: null,
        cinemas: [],
        showtimes: [],
        selectionResult: null,
        issues:
          movieData.catalogStatus === 'NOT_FOUND'
            ? ['MOVIE_UNPUBLISHED']
            : movieData.issues,
        message:
          movieData.catalogStatus === 'NOT_FOUND'
            ? 'Phim không tồn tại hoặc đã ngừng công chiếu.'
            : 'Không thể tải thông tin phát hành phim từ Catalog.',
      };
    }

    return {
      mode: 'SELECT_SHOWTIME_FIRST',
      movie: movieData.movie,
      cinemas: movieData.cinemas,
      showtimes: movieData.showtimes,
      selectionResult: null,
      issues: movieData.issues,
      scheduleStatus: movieData.scheduleStatus,
      message:
        'Vui lòng chọn rạp và suất chiếu mở bán để hệ thống xác minh hợp lệ trước khi chuyển sang bước chọn ghế B-01.',
    };
  }

  return {
    mode: 'BLOCKED',
    movie: null,
    cinemas: [],
    showtimes: [],
    selectionResult: null,
    issues: ['SELECTION_INCOMPLETE'],
    message: 'Thiếu mã suất chiếu hoặc phim để xác minh.',
  };
}

export interface SearchInitialPageData {
  initialPage: DiscoveryPage;
  cinemas: Array<{ id: string; label: string }>;
  genres: Array<{ id: string; label: string }>;
  formats: Array<{ id: string; label: string }>;
  dates: Array<{ id: string; label: string }>;
}

export async function loadSearchInitialData(
  scope?: DiscoveryScopeContext,
): Promise<SearchInitialPageData> {
  const urls = resolveDiscoveryOwnerUrls();
  const [searchRes, homeData] = await Promise.all([
    urls.cinemaCoreUrl
      ? callOwnerServiceJson<DiscoveryPage>(
          urls.cinemaCoreUrl,
          '/internal/discovery/search',
          {
            method: 'POST',
            body: { limit: 12 },
            scope,
            diagnosticService: 'cinema-core',
          },
        )
      : Promise.resolve(null),
    loadHomeDiscoveryData(scope),
  ]);

  const genresSet = new Set<string>();
  const formatsSet = new Set<string>();
  for (const m of homeData.movies) {
    for (const g of m.genres) genresSet.add(g);
    for (const f of m.formats) formatsSet.add(f);
  }
  const dateSet = new Set<string>(homeData.showtimes.map((s) => s.localDate));

  const fallbackPage: DiscoveryPage = {
    items: [],
    executionMode: 'SOURCE_FALLBACK',
    completeness: 'PARTIAL',
    issues: Array.from(
      new Set([
        ...(scope?.issues ?? []),
        ...(urls.cinemaCoreUrl ? ['CORE_DEGRADED' as const] : ['CORE_DEGRADED' as const]),
        ...homeData.issues,
      ]),
    ),
    nextCursor: null,
    totalEstimate: 0,
    scopeMarker: scope?.scopeMarker ?? 'public:default',
    stateRevision: 0,
    personalizationApplied: false,
  };

  return {
    initialPage: searchRes?.ok ? searchRes.data : fallbackPage,
    cinemas: homeData.cinemas.map((c) => ({ id: c.cinemaId, label: c.name })),
    genres: Array.from(genresSet).sort().map((g) => ({ id: g, label: g })),
    formats: Array.from(formatsSet).sort().map((f) => ({ id: f, label: f })),
    dates: Array.from(dateSet)
      .sort()
      .map((d) => ({ id: d, label: d })),
  };
}
