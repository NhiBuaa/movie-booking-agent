import type {
  DiscoveryCompleteness,
  DiscoveryIssueCode,
  DiscoveryMovieCard,
  DiscoveryPage,
  DiscoveryQuery,
  MovieRatingSummary,
  PersonalizationScopeType,
  PublicShowtimeSnippet,
} from '@platform/contracts';
import type { CatalogOwnerClient } from './catalog-http-client.ts';
import type { PublicShowtimesRepository } from './public-showtimes.ts';
import { SemanticSearchAdapter } from './semantic-search.ts';
import { resolveSearchExecutionMode } from './search-modes.ts';
import {
  computeResultSnapshotDigest,
  decodeOpaqueSearchCursor,
  encodeOpaqueSearchCursor,
} from './search-page-context.ts';

function normalizeVi(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SearchScopeHeaders {
  scopeType: PersonalizationScopeType;
  scopeMarker: string;
  accountId?: string;
  guestLeaseId?: string;
}

export type PersonalizationTieBreakFn = (
  cards: RankedCandidate[],
  scope: SearchScopeHeaders,
) => Promise<{ cards: RankedCandidate[]; applied: boolean; stateRevision: number }>;

export interface RankedCandidate {
  card: DiscoveryMovieCard;
  relevanceTier: number;
  baseScore: number;
  matchReason: NonNullable<DiscoveryMovieCard['matchReason']>;
}

export class DiscoverySearchService {
  private readonly catalogClient: CatalogOwnerClient;
  private readonly showtimesRepo: PublicShowtimesRepository;
  private readonly semanticAdapter: SemanticSearchAdapter;
  private readonly typesenseUrl?: string;
  private readonly typesenseApiKey?: string;
  private readonly collectionPrefix: string;
  private readonly communityServiceUrl?: string;
  private readonly internalServiceKey?: string;
  private personalizationHook?: PersonalizationTieBreakFn;

  constructor(options: {
    catalogClient: CatalogOwnerClient;
    showtimesRepo: PublicShowtimesRepository;
    semanticAdapter?: SemanticSearchAdapter;
    typesenseUrl?: string;
    typesenseApiKey?: string;
    collectionPrefix?: string;
    communityServiceUrl?: string;
    internalServiceKey?: string;
  }) {
    this.catalogClient = options.catalogClient;
    this.showtimesRepo = options.showtimesRepo;
    this.semanticAdapter = options.semanticAdapter ?? new SemanticSearchAdapter();
    this.typesenseUrl = options.typesenseUrl?.trim() || undefined;
    this.typesenseApiKey = options.typesenseApiKey?.trim() || undefined;
    this.collectionPrefix =
      options.collectionPrefix ?? process.env.TYPESENSE_COLLECTION_PREFIX ?? 'd01_dev';
    this.communityServiceUrl = options.communityServiceUrl?.trim() || undefined;
    this.internalServiceKey = options.internalServiceKey?.trim() || undefined;
  }

  setPersonalizationHook(fn: PersonalizationTieBreakFn): void {
    this.personalizationHook = fn;
  }

  private async queryTypesense(params: {
    query: string;
    vector?: number[];
    genres?: string;
    formats?: string;
    testFault?: string;
  }): Promise<
    | { ok: true; hits: Array<{ movieId: string; score: number; fromVector: boolean }> }
    | { ok: false }
  > {
    if (!this.typesenseUrl || params.testFault === 'typesense') {
      return { ok: false };
    }
    const collectionOrAlias = `${this.collectionPrefix}_movies_search`;
    const qs = new URLSearchParams({
      q: params.query,
      query_by: 'title,aliases,genres,synopsis',
      per_page: '40',
      exclude_fields: 'embedding',
    });
    if (params.vector && params.vector.length > 0) {
      qs.set('vector_query', `embedding:([${params.vector.join(',')}], k:20)`);
    }

    try {
      let res = await fetch(
        `${this.typesenseUrl.replace(/\/+$/, '')}/collections/${encodeURIComponent(
          collectionOrAlias,
        )}/documents/search?${qs.toString()}`,
        {
          method: 'GET',
          headers: this.typesenseApiKey
            ? { 'x-typesense-api-key': this.typesenseApiKey }
            : {},
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!res.ok) {
        // Fallback to generation 1 collection name if alias not yet bootstrapped
        res = await fetch(
          `${this.typesenseUrl.replace(/\/+$/, '')}/collections/${encodeURIComponent(
            `${this.collectionPrefix}_movies_search_g1`,
          )}/documents/search?${qs.toString()}`,
          {
            method: 'GET',
            headers: this.typesenseApiKey
              ? { 'x-typesense-api-key': this.typesenseApiKey }
              : {},
            signal: AbortSignal.timeout(1500),
          },
        );
      }
      if (!res.ok) return { ok: false };
      const json = (await res.json()) as {
        hits?: Array<{
          document?: { id?: string };
          text_match?: number;
          vector_distance?: number;
        }>;
      };
      const hits = (json.hits ?? [])
        .map((h) => ({
          movieId: h.document?.id ?? '',
          score: h.text_match ?? 0,
          fromVector: h.vector_distance !== undefined,
        }))
        .filter((h) => Boolean(h.movieId));
      return { ok: true, hits };
    } catch {
      return { ok: false };
    }
  }

  private async fetchRatings(
    movieIds: string[],
    issues: DiscoveryIssueCode[],
    testFault?: string,
  ): Promise<Map<string, MovieRatingSummary>> {
    const map = new Map<string, MovieRatingSummary>();
    if (!this.communityServiceUrl || movieIds.length === 0) return map;
    try {
      const qs = new URLSearchParams({ movieIds: movieIds.join(',') });
      const headers: Record<string, string> = { accept: 'application/json' };
      if (this.internalServiceKey) {
        headers['x-internal-service-key'] = this.internalServiceKey;
      }
      if (process.env.NODE_ENV !== 'production' && testFault) {
        headers['x-test-fault-inject'] = testFault;
      }
      const res = await fetch(
        `${this.communityServiceUrl}/internal/public/ratings/summary?${qs.toString()}`,
        {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!res.ok) {
        issues.push('COMMUNITY_DEGRADED');
        return map;
      }
      const json = (await res.json()) as {
        summaries?: Record<string, MovieRatingSummary>;
      };
      if (json.summaries) {
        for (const [k, v] of Object.entries(json.summaries)) {
          map.set(k, v);
        }
      }
      return map;
    } catch {
      issues.push('COMMUNITY_DEGRADED');
      return map;
    }
  }

  async search(
    queryInput: DiscoveryQuery,
    scope: SearchScopeHeaders,
    options: { now?: Date; testFault?: string } = {},
  ): Promise<DiscoveryPage> {
    const issues: DiscoveryIssueCode[] = [];
    const limit = queryInput.limit ?? 12;
    const rawQuery = queryInput.query?.trim() ?? '';
    const hasQuery = rawQuery.length > 0;
    const normalizedQ = hasQuery ? normalizeVi(rawQuery) : '';

    // 1. Authoritative published movies from Catalog
    const allPublishedRes = await this.catalogClient.listPublishedMovies({
      genre: queryInput.genre,
      format: queryInput.format,
      releaseStatus: queryInput.releaseStatus,
      testFault: options.testFault,
    });

    if (!allPublishedRes.ok) {
      return {
        items: [],
        executionMode: 'SOURCE_FALLBACK',
        completeness: 'PARTIAL',
        issues: ['CATALOG_DEGRADED'],
        nextCursor: null,
        totalEstimate: 0,
        scopeMarker: scope.scopeMarker,
        stateRevision: 0,
        personalizationApplied: false,
      };
    }

    const publishedMap = new Map(
      allPublishedRes.movies.map((m) => [m.movieId, m]),
    );

    // 2. Exact title/alias + candidate lookup from Catalog owner
    const exactMatchMap = new Map<string, 'EXACT_TITLE' | 'EXACT_ALIAS'>();
    let catalogCandidateIds = new Set<string>();
    if (hasQuery) {
      const candRes = await this.catalogClient.resolveCandidates(
        { query: rawQuery },
        { testFault: options.testFault },
      );
      if (candRes.ok) {
        for (const c of candRes.candidates) {
          if (!publishedMap.has(c.movieId)) continue;
          catalogCandidateIds.add(c.movieId);
          if (c.exactMatchKind) {
            exactMatchMap.set(c.movieId, c.exactMatchKind);
          }
        }
      } else {
        issues.push('CATALOG_DEGRADED');
      }
    } else {
      for (const m of allPublishedRes.movies) {
        catalogCandidateIds.add(m.movieId);
      }
    }

    // 3. Semantic + Typesense search branch (only when query present)
    let typesenseOk = false;
    let semanticOk = false;
    let semanticIssue: DiscoveryIssueCode | 'QUERY_FILTERED' | undefined;
    const typesenseHitsMap = new Map<
      string,
      { score: number; fromVector: boolean }
    >();

    if (hasQuery) {
      const indexAvailable = Boolean(this.typesenseUrl && options.testFault !== 'typesense');
      const embedRes = await this.semanticAdapter.embedQuery(rawQuery, {
        indexAvailable,
      });
      if (embedRes.ok) {
        semanticOk = true;
      } else {
        semanticIssue = embedRes.issueCode;
      }

      const tsRes = await this.queryTypesense({
        query: rawQuery,
        vector: embedRes.ok ? embedRes.embedding : undefined,
        testFault: options.testFault,
      });

      if (tsRes.ok) {
        typesenseOk = true;
        for (const hit of tsRes.hits) {
          // Owner verification: drop unpublished or non-matching Catalog movies
          if (publishedMap.has(hit.movieId)) {
            typesenseHitsMap.set(hit.movieId, {
              score: hit.score,
              fromVector: hit.fromVector,
            });
          }
        }
      }
    }

    const executionMode = resolveSearchExecutionMode({
      hasQuery,
      typesenseOk,
      semanticOk,
      semanticIssue,
      issues,
    });

    // Fallback keyword match inside published catalog movies if Typesense unavailable
    if (hasQuery && !typesenseOk) {
      for (const m of allPublishedRes.movies) {
        const hay = normalizeVi(
          [m.title, m.originalTitle ?? '', m.synopsis ?? '', ...m.genres, ...m.formats].join(' '),
        );
        if (
          normalizeVi(m.title) === normalizedQ ||
          (m.originalTitle && normalizeVi(m.originalTitle) === normalizedQ)
        ) {
          exactMatchMap.set(m.movieId, 'EXACT_TITLE');
          catalogCandidateIds.add(m.movieId);
        } else if (normalizedQ.split(/\s+/).every((tok) => hay.includes(tok))) {
          catalogCandidateIds.add(m.movieId);
        }
      }
    }

    const candidateIds = Array.from(
      new Set([...catalogCandidateIds, ...typesenseHitsMap.keys()]),
    ).filter((id) => publishedMap.has(id));

    // 4. Authoritative Cinema Core showtimes check (single-showtime timezone window + format/cinema)
    const showtimesRes = await this.showtimesRepo.listShowtimes({
      cinemaId: queryInput.cinemaId,
      localDate: queryInput.localDate,
      timeFrom: queryInput.timeFrom,
      timeTo: queryInput.timeTo,
      format: queryInput.format,
      now: options.now,
      testFault: options.testFault,
    });

    const showtimesByMovie = new Map<string, PublicShowtimeSnippet[]>();
    for (const st of showtimesRes.showtimes) {
      if (!st.movieId) continue;
      const list = showtimesByMovie.get(st.movieId) ?? [];
      list.push(st);
      showtimesByMovie.set(st.movieId, list);
    }

    const requiresShowtimeMatch = Boolean(
      queryInput.localDate ||
        queryInput.timeFrom ||
        queryInput.timeTo ||
        queryInput.cinemaId,
    );

    const ratingsMap = await this.fetchRatings(
      candidateIds,
      issues,
      options.testFault,
    );

    // 5. Build ranked cards dropping zero-showtime movies when schedule filter is active
    let ranked: RankedCandidate[] = [];
    for (const movieId of candidateIds) {
      const baseMovie = publishedMap.get(movieId)!;
      const movieShowtimes = showtimesByMovie.get(movieId) ?? [];
      const openShowtimes = movieShowtimes.filter(
        (s) => s.salesState === 'OPEN' && s.availabilityState !== 'SALES_STOPPED',
      );

      if (requiresShowtimeMatch && movieShowtimes.length === 0) {
        continue;
      }

      const exactKind = exactMatchMap.get(movieId);
      const tsHit = typesenseHitsMap.get(movieId);

      let relevanceTier = 40;
      let matchReason: RankedCandidate['matchReason'] = 'FILTER_MATCH';
      let baseScore = 0;

      if (!hasQuery) {
        relevanceTier = openShowtimes.length > 0 ? 50 : 40;
        matchReason = 'FILTER_MATCH';
      } else if (exactKind === 'EXACT_TITLE') {
        relevanceTier = 100;
        matchReason = 'EXACT_TITLE';
        baseScore = 1_000_000;
      } else if (exactKind === 'EXACT_ALIAS') {
        relevanceTier = 90;
        matchReason = 'EXACT_ALIAS';
        baseScore = 900_000;
      } else if (catalogCandidateIds.has(movieId) && (!tsHit || !tsHit.fromVector)) {
        relevanceTier = 70;
        matchReason = 'LEXICAL';
        baseScore = tsHit?.score ?? 500_000;
      } else if (tsHit) {
        relevanceTier = tsHit.fromVector ? 55 : 65;
        matchReason = tsHit.fromVector ? 'SEMANTIC' : 'LEXICAL';
        baseScore = tsHit.score;
      }

      const card: DiscoveryMovieCard = {
        ...baseMovie,
        ...(ratingsMap.has(movieId)
          ? { ratingSummary: ratingsMap.get(movieId) }
          : {}),
        matchingShowtimesCount: openShowtimes.length,
        nextShowtime: openShowtimes[0] ?? movieShowtimes[0] ?? null,
        matchReason,
      };

      ranked.push({ card, relevanceTier, baseScore, matchReason });
    }

    // Apply optional sort
    if (queryInput.sort === 'SHOWTIME_ASC') {
      ranked.sort((a, b) => {
        const ta = a.card.nextShowtime?.startTime ?? '9999-12-31T00:00:00Z';
        const tb = b.card.nextShowtime?.startTime ?? '9999-12-31T00:00:00Z';
        return ta.localeCompare(tb) || b.relevanceTier - a.relevanceTier;
      });
    } else if (queryInput.sort === 'RATING_DESC') {
      ranked.sort((a, b) => {
        const ra = a.card.ratingSummary?.averageScore ?? -1;
        const rb = b.card.ratingSummary?.averageScore ?? -1;
        return rb - ra || b.relevanceTier - a.relevanceTier;
      });
    } else {
      ranked.sort(
        (a, b) =>
          b.relevanceTier - a.relevanceTier ||
          b.baseScore - a.baseScore ||
          a.card.movieId.localeCompare(b.card.movieId),
      );
    }

    let personalizationApplied = false;
    let stateRevision = 0;
    if (this.personalizationHook && queryInput.sort !== 'SHOWTIME_ASC') {
      const tied = await this.personalizationHook(ranked, scope);
      ranked = tied.cards;
      personalizationApplied = tied.applied;
      stateRevision = tied.stateRevision;
    }

    // 6. Opaque cursor pagination & snapshot stability verification
    const orderedIds = ranked.map((r) => r.card.movieId);
    const snapshotDigest = computeResultSnapshotDigest(orderedIds);
    const indexGeneration = 1;

    let offset = 0;
    let pageIndex = 0;
    let cursorResetReason: 'RESULT_SET_CHANGED' | 'CURSOR_EXPIRED' | undefined;

    if (queryInput.cursor) {
      const decoded = decodeOpaqueSearchCursor(queryInput.cursor, {
        indexGeneration,
        snapshotDigest,
      });
      if (decoded.valid) {
        offset = decoded.payload.offset;
        pageIndex = decoded.payload.pageIndex;
      } else {
        cursorResetReason = decoded.reason;
      }
    }

    const slice = ranked.slice(offset, offset + limit).map((r) => r.card);
    const hasMore = offset + slice.length < ranked.length;
    const nextCursor = hasMore
      ? encodeOpaqueSearchCursor({
          offset: offset + slice.length,
          pageIndex: pageIndex + 1,
          indexGeneration,
          snapshotDigest,
        })
      : null;

    const completeness: DiscoveryCompleteness =
      issues.length > 0 ? 'PARTIAL' : 'COMPLETE';

    return {
      items: slice,
      executionMode,
      completeness,
      issues: Array.from(new Set(issues)),
      nextCursor,
      totalEstimate: ranked.length,
      scopeMarker: scope.scopeMarker,
      stateRevision,
      personalizationApplied,
      ...(cursorResetReason ? { cursorResetReason } : {}),
    };
  }
}
