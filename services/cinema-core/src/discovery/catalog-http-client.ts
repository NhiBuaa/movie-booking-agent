import type {
  DiscoveryMovieCard,
  DiscoveryMovieDetailDto,
} from '@platform/contracts';

export interface CatalogCandidateBrief {
  movieId: string;
  slug: string;
  title: string;
  originalTitle?: string;
  synopsis: string;
  genres: string[];
  formats: string[];
  aliases: string[];
  durationMinutes: number;
  ageRating: string;
  releaseStatus: 'NOW_SHOWING' | 'COMING_SOON' | 'ENDED' | 'UNPUBLISHED';
  releaseDate?: string;
  posterUrl?: string;
  backdropUrl?: string;
  catalogVersion: number;
  contentHash: string;
  isPublished: boolean;
  exactMatchKind?: 'EXACT_TITLE' | 'EXACT_ALIAS' | null;
}

export class CatalogOwnerClient {
  private readonly baseUrl: string | undefined;
  private readonly internalServiceKey: string | undefined;
  private readonly faultMode?: string;

  constructor(options: {
    catalogServiceUrl?: string;
    internalServiceKey?: string;
    faultMode?: string;
  }) {
    this.baseUrl = options.catalogServiceUrl?.trim() || undefined;
    this.internalServiceKey = options.internalServiceKey?.trim() || undefined;
    this.faultMode = options.faultMode;
  }

  private headers(extraTestHeaders?: {
    testFault?: string;
    testClockIso?: string;
  }): Record<string, string> {
    const h: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
    };
    if (this.internalServiceKey) {
      h['x-internal-service-key'] = this.internalServiceKey;
    }
    if (process.env.NODE_ENV !== 'production') {
      const fault = extraTestHeaders?.testFault ?? this.faultMode;
      if (fault) h['x-test-fault-inject'] = fault;
      if (extraTestHeaders?.testClockIso) {
        h['x-test-clock-iso'] = extraTestHeaders.testClockIso;
      }
    }
    return h;
  }

  async getPublishedMovie(
    idOrSlug: string,
    opts?: { testFault?: string },
  ): Promise<
    | { ok: true; found: true; movie: DiscoveryMovieDetailDto }
    | { ok: true; found: false }
    | { ok: false; code: string }
  > {
    if (!this.baseUrl) {
      return { ok: false, code: 'CATALOG_UNCONFIGURED' };
    }
    try {
      const res = await fetch(
        `${this.baseUrl}/internal/public/movies/${encodeURIComponent(idOrSlug)}`,
        {
          method: 'GET',
          headers: this.headers({ testFault: opts?.testFault }),
          signal: AbortSignal.timeout(2500),
        },
      );
      if (res.status === 404) {
        return { ok: true, found: false };
      }
      if (!res.ok) {
        return { ok: false, code: `CATALOG_HTTP_${res.status}` };
      }
      const data = (await res.json()) as { movie: DiscoveryMovieDetailDto };
      if (!data?.movie) {
        return { ok: false, code: 'CATALOG_MALFORMED' };
      }
      return { ok: true, found: true, movie: data.movie };
    } catch {
      return { ok: false, code: 'CATALOG_UNREACHABLE' };
    }
  }

  async listPublishedMovies(filters?: {
    ids?: string[];
    genre?: string;
    format?: string;
    releaseStatus?: string;
    testFault?: string;
  }): Promise<
    | { ok: true; movies: DiscoveryMovieCard[] }
    | { ok: false; code: string }
  > {
    if (!this.baseUrl) {
      return { ok: false, code: 'CATALOG_UNCONFIGURED' };
    }
    const qs = new URLSearchParams();
    if (filters?.ids?.length) qs.set('ids', filters.ids.join(','));
    if (filters?.genre) qs.set('genre', filters.genre);
    if (filters?.format) qs.set('format', filters.format);
    if (filters?.releaseStatus) qs.set('releaseStatus', filters.releaseStatus);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    try {
      const res = await fetch(`${this.baseUrl}/internal/public/movies${suffix}`, {
        method: 'GET',
        headers: this.headers({ testFault: filters?.testFault }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return { ok: false, code: `CATALOG_HTTP_${res.status}` };
      }
      const data = (await res.json()) as { movies: DiscoveryMovieCard[] };
      return { ok: true, movies: Array.isArray(data?.movies) ? data.movies : [] };
    } catch {
      return { ok: false, code: 'CATALOG_UNREACHABLE' };
    }
  }

  async resolveCandidates(
    payload: { query?: string; movieIds?: string[]; matchScope?: 'NAME' },
    opts?: { testFault?: string },
  ): Promise<
    | { ok: true; candidates: CatalogCandidateBrief[] }
    | { ok: false; code: string }
  > {
    if (!this.baseUrl) {
      return { ok: false, code: 'CATALOG_UNCONFIGURED' };
    }
    try {
      const res = await fetch(`${this.baseUrl}/internal/public/movies/resolve-candidates`, {
        method: 'POST',
        headers: this.headers({ testFault: opts?.testFault }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return { ok: false, code: `CATALOG_HTTP_${res.status}` };
      }
      const data = (await res.json()) as { candidates: CatalogCandidateBrief[] };
      return {
        ok: true,
        candidates: Array.isArray(data?.candidates) ? data.candidates : [],
      };
    } catch {
      return { ok: false, code: 'CATALOG_UNREACHABLE' };
    }
  }
}
