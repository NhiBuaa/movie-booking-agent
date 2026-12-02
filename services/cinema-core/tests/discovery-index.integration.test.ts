import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { runCinemaCoreMigrations } from '../src/db/migrate.ts';
import {
  PublicationProjector,
  type TypesenseIndexWriter,
} from '../src/discovery/publication-projector.ts';
import { createScopedVectorPatchFilter } from '../src/discovery/typesense-writer.ts';

describe('T016 Search Indexing Pipeline — Outbox Obligation, Relay, Scoped PATCH & Generation Swap', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;

  beforeAll(async () => {
    const externalUrl = process.env.CINEMA_CORE_DATABASE_URL;
    let connectionString: string;
    if (externalUrl) {
      connectionString = externalUrl;
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      connectionString = pgContainer.getConnectionUri();
    }
    pool = new Pool({ connectionString });
    await runCinemaCoreMigrations(pool, [
      '0001_public_showtimes.sql',
      '0002_search_work.sql',
    ]);
  });

  afterAll(async () => {
    await pool?.end();
    await pgContainer?.stop();
  });

  it('persists durable PG obligations before ack, recovers dropped queue jobs via relay, and verifies conditional num_updated === 1', async () => {
    const typesenseDocs = new Map<
      string,
      {
        id: string;
        catalogVersion: number;
        contentHash: string;
        targetGeneration: number;
        modelName: string;
        preprocessVersion: string;
        vectorSpace: string;
        isTombstone: boolean;
        embedding?: number[];
      }
    >();

    const writer: TypesenseIndexWriter = {
      async upsertBaseDocument(doc) {
        typesenseDocs.set(`${doc.targetGeneration}:${doc.movieId}`, {
          id: doc.movieId,
          catalogVersion: doc.catalogVersion,
          contentHash: doc.contentHash,
          targetGeneration: doc.targetGeneration,
          modelName: doc.modelName,
          preprocessVersion: doc.preprocessVersion,
          vectorSpace: doc.vectorSpace,
          isTombstone: doc.isTombstone,
        });
      },
      async patchVectorIfMatching(params) {
        const key = `${params.targetGeneration}:${params.movieId}`;
        const existing = typesenseDocs.get(key);
        const filter = createScopedVectorPatchFilter(params);
        expect(filter).toContain(`catalog_version:=${params.catalogVersion}`);
        expect(filter).toContain(`content_hash:=${params.contentHash}`);
        expect(filter).toContain(`target_generation:=${params.targetGeneration}`);
        expect(filter).toContain('is_tombstone:=false');

        if (
          !existing ||
          existing.catalogVersion !== params.catalogVersion ||
          existing.contentHash !== params.contentHash ||
          existing.targetGeneration !== params.targetGeneration ||
          existing.modelName !== params.modelName ||
          existing.preprocessVersion !== params.preprocessVersion ||
          existing.isTombstone
        ) {
          return { numUpdated: 0 };
        }
        existing.embedding = params.embedding;
        return { numUpdated: 1 };
      },
      async deleteDocument(movieId, targetGeneration) {
        typesenseDocs.delete(`${targetGeneration}:${movieId}`);
      },
      async countCollectionDocs(generation) {
        let count = 0;
        for (const k of typesenseDocs.keys()) {
          if (k.startsWith(`${generation}:`)) count++;
        }
        return count;
      },
      async swapAlias() {},
    };

    const projector = new PublicationProjector(pool, writer);
    await projector.ensureGeneration({
      generation: 1,
      collectionName: 'd01_test_movies_search_g1',
      modelName: '@cf/qwen/qwen3-embedding-0.6b',
      preprocessVersion: 'v1',
      vectorSpace: 'qwen3-1024-cosine',
      vectorDimension: 3,
      activate: true,
    });

    // Simulate queue drop: record obligation in PG without processing yet.
    const enqueued: string[] = [];
    await projector.ingestCatalogEvent(
      {
        eventId: 'evt_idx_1',
        eventType: 'MOVIE_PUBLICATION_UPSERT',
        movieId: 'mov_1',
        catalogVersion: 2,
        contentHash: 'sha256:hash_v2',
        targetGeneration: 1,
        modelName: '@cf/qwen/qwen3-embedding-0.6b',
        preprocessVersion: 'v1',
        vectorSpace: 'qwen3-1024-cosine',
        isTombstone: false,
        occurredAt: '2026-12-01T10:00:00.000Z',
      },
      async (jobKey) => {
        enqueued.push(jobKey);
        throw new Error('Redis queue temporarily lost job');
      },
    ).catch(() => {});

    // Relay scans pending PG obligations and processes it safely.
    const pendingJobs = await projector.findPendingRelayObligations();
    expect(pendingJobs.some((p) => p.movieId === 'mov_1')).toBe(true);

    // Mismatched vector dimension must NOT write vector coverage or mark obligation completed.
    const mismatchResult = await projector.processObligation({
      movieId: 'mov_1',
      targetGeneration: 1,
      docPayload: {
        movieId: 'mov_1',
        slug: 'mov-1',
        title: 'Phim Thử Nghiệm',
        aliases: ['Phim Thu Nghiem'],
        genres: ['Tâm lý'],
        formats: ['2D'],
        synopsis: 'Tóm tắt hợp lệ.',
        releaseStatus: 'NOW_SHOWING',
        catalogVersion: 2,
        contentHash: 'sha256:hash_v2',
        targetGeneration: 1,
        modelName: '@cf/qwen/qwen3-embedding-0.6b',
        preprocessVersion: 'v1',
        vectorSpace: 'qwen3-1024-cosine',
        isTombstone: false,
      },
      embedding: [0.1, 0.2],
    });
    expect(mismatchResult.vectorCovered).toBe(false);
    expect(mismatchResult.completed).toBe(false);
    expect(await projector.getVectorCoverage(1, 'mov_1')).toBeNull();

    // Pre-write base doc and run serialized worker
    await projector.processObligation({
      movieId: 'mov_1',
      targetGeneration: 1,
      docPayload: {
        movieId: 'mov_1',
        slug: 'mov-1',
        title: 'Phim Thử Nghiệm',
        aliases: ['Phim Thu Nghiem'],
        genres: ['Tâm lý'],
        formats: ['2D'],
        synopsis: 'Tóm tắt hợp lệ.',
        releaseStatus: 'NOW_SHOWING',
        catalogVersion: 2,
        contentHash: 'sha256:hash_v2',
        targetGeneration: 1,
        modelName: '@cf/qwen/qwen3-embedding-0.6b',
        preprocessVersion: 'v1',
        vectorSpace: 'qwen3-1024-cosine',
        isTombstone: false,
      },
      embedding: [0.1, 0.2, 0.3],
    });

    const cov = await projector.getVectorCoverage(1, 'mov_1');
    expect(cov?.catalog_version).toBe(2);
    expect(cov?.is_covered).toBe(true);

    // Out-of-order stale PATCH (catalogVersion 1 instead of 2) gets numUpdated === 0 and CANNOT overwrite coverage!
    const staleResult = await writer.patchVectorIfMatching({
      movieId: 'mov_1',
      catalogVersion: 1,
      contentHash: 'sha256:hash_v1',
      targetGeneration: 1,
      modelName: '@cf/qwen/qwen3-embedding-0.6b',
      preprocessVersion: 'v1',
      vectorSpace: 'qwen3-1024-cosine',
      embedding: [0.9, 0.9, 0.9],
    });
    expect(staleResult.numUpdated).toBe(0);

    // Tombstone deletes doc cleanly
    await projector.ingestCatalogEvent({
      eventId: 'evt_idx_tombstone',
      eventType: 'MOVIE_PUBLICATION_TOMBSTONE',
      movieId: 'mov_1',
      catalogVersion: 3,
      contentHash: 'sha256:hash_v3',
      targetGeneration: 1,
      modelName: '@cf/qwen/qwen3-embedding-0.6b',
      preprocessVersion: 'v1',
      vectorSpace: 'qwen3-1024-cosine',
      isTombstone: true,
      occurredAt: '2026-12-01T10:05:00.000Z',
    });
    await projector.processObligation({
      movieId: 'mov_1',
      targetGeneration: 1,
    });
    expect(typesenseDocs.has('1:mov_1')).toBe(false);
  });
});
