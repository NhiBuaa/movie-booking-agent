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
import type { Pool } from 'pg';
import type { CatalogOwnerClient } from './catalog-http-client.ts';
import type { GenerationMetadata } from './indexing/publication-projector.ts';
import type { PublicShowtimesRepository } from './public-showtimes.ts';
import { SemanticSearchAdapter } from './semantic-search.ts';
import { resolveSearchExecutionMode } from './search-modes.ts';
import {
  computeCanonicalDigest,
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
  options?: { now?: Date; sort?: DiscoveryQuery['sort'] },
) => Promise<{
  cards: RankedCandidate[];
  applied: boolean;
  stateRevision: number;
  scopeMarker?: string;
  issues?: DiscoveryIssueCode[];
}>;

export interface RankedCandidate {
  card: DiscoveryMovieCard;
  relevanceTier: number;
  baseScore: number;
  matchReason: NonNullable<DiscoveryMovieCard['matchReason']>;
}

const MAX_TYPESENSE_SCAN_PAGES = 3;

export class DiscoverySearchService {
  private readonly pool?: Pool;
  private readonly catalogClient: CatalogOwnerClient;
  private readonly showtimesRepo: PublicShowtimesRepository;
  private readonly semanticAdapter: SemanticSearchAdapter;
  private readonly typesenseUrl?: string;
  private readonly typesenseApiKey?: string;
  private readonly collectionPrefix: string;
  private readonly communityServiceUrl?: string;
  private readonly internalServiceKey?: string;
  private readonly allowStubHybrid: boolean;
  private personalizationHook?: PersonalizationTieBreakFn;

  constructor(options: {
    pool?: Pool;
    catalogClient: CatalogOwnerClient;
    showtimesRepo: PublicShowtimesRepository;
    semanticAdapter?: SemanticSearchAdapter;
    typesenseUrl?: string;
    typesenseApiKey?: string;
    collectionPrefix?: string;
    communityServiceUrl?: string;
    internalServiceKey?: string;
    allowStubHybrid?: boolean;
  }) {
    this.pool = options.pool;
    this.catalogClient = options.catalogClient;
    this.showtimesRepo = options.showtimesRepo;
    this.semanticAdapter = options.semanticAdapter ?? new SemanticSearchAdapter();
    this.typesenseUrl = options.typesenseUrl?.trim() || undefined;
    this.typesenseApiKey = options.typesenseApiKey?.trim() || undefined;
    this.collectionPrefix =
      options.collectionPrefix ?? process.env.TYPESENSE_COLLECTION_PREFIX ?? 'd01_dev';
    this.communityServiceUrl = options.communityServiceUrl?.trim() || undefined;
    this.internalServiceKey = options.internalServiceKey?.trim() || undefined;
    this.allowStubHybrid =
      options.allowStubHybrid ?? process.env.D01_ALLOW_STUB_HYBRID === 'true';
  }

  setPersonalizationHook(fn: PersonalizationTieBreakFn): void {
    this.personalizationHook = fn;
  }

  private async loadActiveGenerationMetadata(): Promise<GenerationMetadata | null> {
    if (!this.pool) return null;
    try {
      const res = await this.pool.query<{
        generation: string | number;
        collection_name: string;
        model_name: string;
        preprocess_version: string;
        vector_space: string;
        vector_dimension: number | null;
        status: GenerationMetadata['status'];
        retain_until: Date | string | null;
      }>(
        `SELECT generation, collection_name, model_name, preprocess_version, vector_space, vector_dimension, status, retain_until
         FROM search_index_generations
         WHERE status = 'ACTIVE'
         ORDER BY generation DESC
         LIMIT 1`,
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        generation: Number(row.generation),
        collectionName: row.collection_name,
        modelName: row.model_name,
        preprocessVersion: row.preprocess_version,
        vectorSpace: row.vector_space,
        vectorDimension: Number(row.vector_dimension ?? 64),
        status: row.status,
        retainUntil: row.retain_until ? new Date(row.retain_until).toISOString() : null,
      };
    } catch {
      return null;
    }
  }

  private async countVectorCovered(generation: number, movieIds: string[]): Promise<number> {
    if (!this.pool || movieIds.length === 0) return movieIds.length;
    try {
      const res = await this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt
         FROM search_vector_coverage
         WHERE generation = $1 AND movie_id = ANY($2::text[]) AND is_covered = TRUE`,
        [generation, movieIds],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    } catch {
      return 0;
    }
  }

  private async queryTypesense(params: {
    query: string;
    vector?: number[];
    genres?: string;
    formats?: string;
    generationMeta?: GenerationMetadata | null;
    targetCollection?: string;
    testFault?: string;
  }): Promise<
    | {
        ok: true;
        hits: Array<{ movieId: string; score: number; fromVector: boolean }>;
        budgetExhausted: boolean;
      }
    | { ok: false }
  > {
    if (!this.typesenseUrl || params.testFault === 'typesense') {
      return { ok: false };
    }
    const primaryCollection =
      params.targetCollection ?? `${this.collectionPrefix}_movies_search`;
    const activeGen = params.generationMeta?.generation ?? 1;
    const filterClauses = [`is_tombstone:=false`, `target_generation:=${activeGen}`];
    if (params.genres) filterClauses.push(`genres:=[${params.genres}]`);
    if (params.formats) filterClauses.push(`formats:=[${params.formats}]`);

    const allHits: Array<{ movieId: string; score: number; fromVector: boolean }> = [];
    let totalFound = 0;

    try {
      for (let page = 1; page <= MAX_TYPESENSE_SCAN_PAGES; page++) {
        const qs = new URLSearchParams({
          q: params.query,
          query_by: 'title,aliases,genres,synopsis',
          per_page: '40',
          page: String(page),
          exclude_fields: 'embedding',
          filter_by: filterClauses.join(' && '),
        });
        if (params.vector && params.vector.length > 0 && page === 1) {
          qs.set('vector_query', `embedding:([${params.vector.join(',')}], k:40)`);
        }

        let res = await fetch(
          `${this.typesenseUrl.replace(/\/+$/, '')}/collections/${encodeURIComponent(
            primaryCollection,
          )}/documents/search?${qs.toString()}`,
          {
            method: 'GET',
            headers: this.typesenseApiKey
              ? { 'x-typesense-api-key': this.typesenseApiKey }
              : {},
            signal: AbortSignal.timeout(1500),
          },
        );
        if (!res.ok && page === 1) {
          res = await fetch(
            `${this.typesenseUrl.replace(/\/+$/, '')}/collections/${encodeURIComponent(
              `${this.collectionPrefix}_movies_search_g${activeGen}`,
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
          found?: number;
          hits?: Array<{
            document?: {
              id?: string;
              model_name?: string;
              preprocess_version?: string;
              vector_space?: string;
            };
            text_match?: number;
            vector_distance?: number;
          }>;
        };
        totalFound = Number(json.found ?? 0);
        const batch = (json.hits ?? [])
          .map((h) => {
            const metaMatches =
              !params.generationMeta ||
              ((!h.document?.model_name ||
                h.document.model_name === params.generationMeta.modelName) &&
                (!h.document?.preprocess_version ||
                  h.document.preprocess_version === params.generationMeta.preprocessVersion) &&
                (!h.document?.vector_space ||
                  h.document.vector_space === params.generationMeta.vectorSpace));
            return {
              movieId: h.document?.id ?? '',
              score: h.text_match ?? 0,
              fromVector: h.vector_distance !== undefined && metaMatches,
            };
          })
          .filter((h) => Boolean(h.movieId));
        allHits.push(...batch);
        if (allHits.length >= totalFound || batch.length < 40) {
          return { ok: true, hits: allHits, budgetExhausted: false };
        }
      }
      return {
        ok: true,
        hits: allHits,
        budgetExhausted: totalFound > allHits.length,
      };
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
    if (movieIds.length === 0) return map;
    if (!this.communityServiceUrl) {
      if (!issues.includes('COMMUNITY_DEGRADED')) {
        issues.push('COMMUNITY_DEGRADED');
      }
      return map;
    }
    try {
      for (let i = 0; i < movieIds.length; i += 100) {
        const chunk = movieIds.slice(i, i + 100);
        const qs = new URLSearchParams({ movieIds: chunk.join(',') });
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
          if (!issues.includes('COMMUNITY_DEGRADED')) issues.push('COMMUNITY_DEGRADED');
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
      }
      return map;
    } catch {
      if (!issues.includes('COMMUNITY_DEGRADED')) {
        issues.push('COMMUNITY_DEGRADED');
      }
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
        issues: ['CATALOG_DEGRADED', 'CATALOG_UNAVAILABLE', 'RESULT_INCOMPLETE'],
        nextCursor: null,
        totalEstimate: null,
        scopeMarker: 'public:default',
        stateRevision: 0,
        personalizationApplied: false,
      };
    }

    const publishedMap = new Map(
      allPublishedRes.movies.map((m) => [m.movieId, m]),
    );

    // 2. Exact title/alias + candidate lookup from Catalog owner
    const exactMatchMap = new Map<string, 'EXACT_TITLE' | 'EXACT_ALIAS'>();
    const catalogCandidateIds = new Set<string>();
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

    const generationMeta = await this.loadActiveGenerationMetadata();
    const activeGen = generationMeta?.generation ?? 1;

    // 3. Typesense check FIRST before semantic embedding, enforcing T025 gate & FR-008 zero-embedding fallback
    let typesenseOk = false;
    let semanticOk = false;
    let semanticIssue: DiscoveryIssueCode | 'QUERY_FILTERED' | undefined;
    let scanBudgetExhausted = false;
    const typesenseHitsMap = new Map<
      string,
      { score: number; fromVector: boolean }
    >();

    if (hasQuery) {
      // First verify Typesense health/lexical path so runtime Typesense failure never triggers embedQuery
      const lexicalTsRes = await this.queryTypesense({
        query: rawQuery,
        genres: queryInput.genre,
        formats: queryInput.format,
        generationMeta,
        targetCollection: generationMeta?.collectionName,
        testFault: options.testFault,
      });

      if (lexicalTsRes.ok) {
        typesenseOk = true;
        scanBudgetExhausted = lexicalTsRes.budgetExhausted;
        for (const hit of lexicalTsRes.hits) {
          if (publishedMap.has(hit.movieId)) {
            typesenseHitsMap.set(hit.movieId, {
              score: hit.score,
              fromVector: hit.fromVector,
            });
          }
        }

        const semanticReadyByGate =
          this.semanticAdapter.realProviderApproved ||
          (this.semanticAdapter.mode === 'stub' && this.allowStubHybrid);
        const spaceCompatible =
          !generationMeta ||
          (generationMeta.modelName === this.semanticAdapter.modelName &&
            generationMeta.preprocessVersion === this.semanticAdapter.preprocessVersion &&
            generationMeta.vectorSpace === this.semanticAdapter.vectorSpace &&
            generationMeta.vectorDimension === this.semanticAdapter.dimensions);

        if (!semanticReadyByGate && this.semanticAdapter.mode !== 'disabled') {
          semanticIssue = 'SEMANTIC_GATE_PENDING';
        } else if (!spaceCompatible) {
          semanticIssue = 'SEMANTIC_UNAVAILABLE';
        } else {
          const embedRes = await this.semanticAdapter.embedQuery(rawQuery, {
            indexAvailable: true,
          });
          if (embedRes.ok) {
            const hybridTsRes = await this.queryTypesense({
              query: rawQuery,
              vector: embedRes.embedding,
              genres: queryInput.genre,
              formats: queryInput.format,
              generationMeta,
              targetCollection: generationMeta?.collectionName,
              testFault: options.testFault,
            });
            if (hybridTsRes.ok) {
              semanticOk = true;
              scanBudgetExhausted = scanBudgetExhausted || hybridTsRes.budgetExhausted;
              for (const hit of hybridTsRes.hits) {
                if (publishedMap.has(hit.movieId)) {
                  const prev = typesenseHitsMap.get(hit.movieId);
                  typesenseHitsMap.set(hit.movieId, {
                    score: Math.max(prev?.score ?? 0, hit.score),
                    fromVector: Boolean(prev?.fromVector || hit.fromVector),
                  });
                }
              }
            } else {
              typesenseOk = false;
              typesenseHitsMap.clear();
              semanticOk = false;
            }
          } else {
            semanticIssue = embedRes.issueCode;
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

    if (scanBudgetExhausted) {
      issues.push('RESULT_INCOMPLETE');
    }

    if (executionMode === 'HYBRID' && hasQuery) {
      const coveredVectors = await this.countVectorCovered(
        activeGen,
        Array.from(publishedMap.keys()),
      );
      if (coveredVectors < publishedMap.size) {
        issues.push('RESULT_INCOMPLETE');
      }
    }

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

    // 4. Authoritative Cinema Core showtimes check with fault isolation (Edge Case #6)
    let showtimesRes: { showtimes: PublicShowtimeSnippet[]; issues: DiscoveryIssueCode[] };
    let scheduleFailed = false;
    try {
      showtimesRes = await this.showtimesRepo.listShowtimes({
        cinemaId: queryInput.cinemaId,
        localDate: queryInput.localDate,
        timeFrom: queryInput.timeFrom,
        timeTo: queryInput.timeTo,
        format: queryInput.format,
        now: options.now,
        testFault: options.testFault,
      });
      for (const si of showtimesRes.issues) {
        if (!issues.includes(si)) {
          issues.push(si);
        }
      }
    } catch {
      scheduleFailed = true;
      showtimesRes = {
        showtimes: [],
        issues: ['CORE_DEGRADED', 'SCHEDULE_UNAVAILABLE'],
      };
      for (const si of showtimesRes.issues) {
        if (!issues.includes(si)) {
          issues.push(si);
        }
      }
    }

    const showtimesByMovie = new Map<string, PublicShowtimeSnippet[]>();
    for (const st of showtimesRes.showtimes) {
      if (!st.movieId) continue;
      const list = showtimesByMovie.get(st.movieId) ?? [];
      list.push(st);
      showtimesByMovie.set(st.movieId, list);
    }

    const requiresShowtimeMatch = Boolean(
      !scheduleFailed &&
        (queryInput.localDate ||
          queryInput.timeFrom ||
          queryInput.timeTo ||
          queryInput.cinemaId),
    );
    if (
      scheduleFailed &&
      (queryInput.localDate ||
        queryInput.timeFrom ||
        queryInput.timeTo ||
        queryInput.cinemaId)
    ) {
      issues.push('RESULT_INCOMPLETE');
    }

    const ratingsMap = await this.fetchRatings(
      candidateIds,
      issues,
      options.testFault,
    );

    // 5. Build ranked cards dropping zero-showtime movies when confirmed schedule filter is active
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

    // Apply requested primary sort BEFORE tie-breaking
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
    let effectiveScopeMarker =
      scope.scopeType === 'PUBLIC' ? 'public:default' : scope.scopeMarker;

    if (this.personalizationHook) {
      const tied = await this.personalizationHook(ranked, scope, {
        now: options.now,
        sort: queryInput.sort,
      });
      stateRevision = tied.stateRevision;
      if (tied.scopeMarker) {
        effectiveScopeMarker = tied.scopeMarker;
      }
      if (tied.issues) {
        for (const pi of tied.issues) {
          if (!issues.includes(pi)) issues.push(pi);
        }
      }
      // Keep strict primary ordering when user chose RATING_ASC/SHOWTIME_ASC; only apply reorder for RELEVANCE
      if (queryInput.sort !== 'SHOWTIME_ASC' && queryInput.sort !== 'RATING_DESC') {
        ranked = tied.cards;
        personalizationApplied = tied.applied;
      } else if (queryInput.sort === 'RATING_DESC') {
        // Tie-break equal ratings only by personalized order without violating rating order
        const orderIndex = new Map(tied.cards.map((c, idx) => [c.card.movieId, idx]));
        ranked.sort((a, b) => {
          const ra = a.card.ratingSummary?.averageScore ?? -1;
          const rb = b.card.ratingSummary?.averageScore ?? -1;
          if (ra !== rb) return rb - ra;
          return (
            (orderIndex.get(a.card.movieId) ?? 0) -
            (orderIndex.get(b.card.movieId) ?? 0)
          );
        });
        personalizationApplied = tied.applied;
      }
    }

    // 6. Opaque cursor pagination & full binding (query, filters, mode, scope, revision, snapshot)
    const orderedIds = ranked.map((r) => r.card.movieId);
    const snapshotDigest = computeResultSnapshotDigest(orderedIds);
    const queryDigest = computeCanonicalDigest({ q: normalizedQ });
    const filtersDigest = computeCanonicalDigest({
      genre: queryInput.genre ?? '',
      format: queryInput.format ?? '',
      cinemaId: queryInput.cinemaId ?? '',
      localDate: queryInput.localDate ?? '',
      timeFrom: queryInput.timeFrom ?? '',
      timeTo: queryInput.timeTo ?? '',
      releaseStatus: queryInput.releaseStatus ?? '',
      sort: queryInput.sort ?? 'RELEVANCE',
    });

    let offset = 0;
    let pageIndex = 0;
    let cursorResetReason: 'RESULT_SET_CHANGED' | 'CURSOR_EXPIRED' | undefined;

    if (queryInput.cursor) {
      const decoded = decodeOpaqueSearchCursor(queryInput.cursor, {
        indexGeneration: activeGen,
        snapshotDigest,
        queryDigest,
        filtersDigest,
        executionMode,
        scopeMarker: effectiveScopeMarker,
        stateRevision,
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
          indexGeneration: activeGen,
          snapshotDigest,
          queryDigest,
          filtersDigest,
          executionMode,
          scopeMarker: effectiveScopeMarker,
          stateRevision,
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
      totalEstimate: completeness === 'COMPLETE' ? ranked.length : null,
      scopeMarker: effectiveScopeMarker,
      stateRevision,
      personalizationApplied,
      ...(cursorResetReason ? { cursorResetReason } : {}),
    };
  }
}
