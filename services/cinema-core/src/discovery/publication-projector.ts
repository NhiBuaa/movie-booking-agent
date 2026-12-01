import {
  CatalogPublicationEventSchema,
  type CatalogPublicationEvent,
} from '@platform/contracts';
import type { Pool } from 'pg';
import { validateEmbeddingVector } from './semantic-search.ts';

export interface TypesenseBaseDocument {
  movieId: string;
  slug: string;
  title: string;
  aliases: string[];
  genres: string[];
  formats: string[];
  synopsis: string;
  releaseStatus: string;
  catalogVersion: number;
  contentHash: string;
  targetGeneration: number;
  modelName: string;
  preprocessVersion: string;
  vectorSpace: string;
  isTombstone: boolean;
}

export interface TypesenseIndexWriter {
  upsertBaseDocument(doc: TypesenseBaseDocument): Promise<void>;
  patchVectorIfMatching(params: {
    movieId: string;
    catalogVersion: number;
    contentHash: string;
    targetGeneration: number;
    modelName: string;
    preprocessVersion: string;
    vectorSpace: string;
    embedding: number[];
  }): Promise<{ numUpdated: number }>;
  deleteDocument(movieId: string, targetGeneration: number): Promise<void>;
  countCollectionDocs(generation: number): Promise<number>;
  swapAlias(collectionName: string): Promise<void>;
}

interface ObligationRow {
  obligation_id: string;
  movie_id: string;
  target_generation: string | number;
  catalog_version: string | number;
  content_hash: string;
  model_name: string;
  preprocess_version: string;
  vector_space: string;
  is_tombstone: boolean;
  status: string;
}

/**
 * Coordinates durable PostgreSQL obligations -> BullMQ/worker serialized writer -> Typesense scoped PATCH.
 * Guarantees Redis job loss can be replayed safely from PG obligations and stale vector patches never apply.
 */
export class PublicationProjector {
  private readonly pool: Pool;
  private readonly writer: TypesenseIndexWriter;
  private readonly inFlightLocks = new Map<string, Promise<void>>();

  constructor(pool: Pool, writer: TypesenseIndexWriter) {
    this.pool = pool;
    this.writer = writer;
  }

  async ensureGeneration(params: {
    generation: number;
    collectionName: string;
    modelName: string;
    preprocessVersion: string;
    vectorSpace: string;
    activate?: boolean;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO search_index_generations (
        generation, collection_name, model_name, preprocess_version, vector_space, status, activated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (generation) DO NOTHING`,
      [
        params.generation,
        params.collectionName,
        params.modelName,
        params.preprocessVersion,
        params.vectorSpace,
        params.activate ? 'ACTIVE' : 'BUILDING',
        params.activate ? new Date().toISOString() : null,
      ],
    );
  }

  async getActiveGeneration(): Promise<number> {
    const res = await this.pool.query<{ generation: string | number }>(
      `SELECT generation FROM search_index_generations WHERE status = 'ACTIVE' ORDER BY generation DESC LIMIT 1`,
    );
    return res.rows[0] ? Number(res.rows[0].generation) : 1;
  }

  /**
   * Durably stores the indexing obligation BEFORE committing Kafka offset or enqueuing BullMQ.
   */
  async ingestCatalogEvent(
    rawEvent: unknown,
    enqueueJob?: (jobKey: string) => Promise<void>,
  ): Promise<{ obligationId: string; status: string }> {
    const event: CatalogPublicationEvent = CatalogPublicationEventSchema.parse(rawEvent);
    const obligationId = `obl_${event.movieId}_g${event.targetGeneration}`;

    await this.pool.query(
      `INSERT INTO search_index_obligations (
        obligation_id, movie_id, target_generation, catalog_version, content_hash,
        model_name, preprocess_version, vector_space, is_tombstone, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')
      ON CONFLICT (movie_id, target_generation) DO UPDATE
      SET catalog_version = GREATEST(search_index_obligations.catalog_version, EXCLUDED.catalog_version),
          content_hash = CASE
            WHEN EXCLUDED.catalog_version >= search_index_obligations.catalog_version
            THEN EXCLUDED.content_hash
            ELSE search_index_obligations.content_hash
          END,
          model_name = EXCLUDED.model_name,
          preprocess_version = EXCLUDED.preprocess_version,
          vector_space = EXCLUDED.vector_space,
          is_tombstone = CASE
            WHEN EXCLUDED.catalog_version >= search_index_obligations.catalog_version
            THEN EXCLUDED.is_tombstone
            ELSE search_index_obligations.is_tombstone
          END,
          status = 'PENDING',
          updated_at = NOW()`,
      [
        obligationId,
        event.movieId,
        event.targetGeneration,
        event.catalogVersion,
        event.contentHash,
        event.modelName,
        event.preprocessVersion,
        event.vectorSpace,
        event.isTombstone,
      ],
    );

    if (enqueueJob) {
      await enqueueJob(obligationId);
      await this.pool.query(
        `UPDATE search_index_obligations SET status = 'ENQUEUED', updated_at = NOW() WHERE obligation_id = $1 AND status = 'PENDING'`,
        [obligationId],
      );
    }

    return { obligationId, status: enqueueJob ? 'ENQUEUED' : 'PENDING' };
  }

  async findPendingRelayObligations(): Promise<
    Array<{ obligationId: string; movieId: string; targetGeneration: number }>
  > {
    const res = await this.pool.query<ObligationRow>(
      `SELECT obligation_id, movie_id, target_generation
       FROM search_index_obligations
       WHERE status IN ('PENDING', 'ENQUEUED', 'PROCESSING')
       ORDER BY updated_at ASC
       LIMIT 100`,
    );
    return res.rows.map((r) => ({
      obligationId: r.obligation_id,
      movieId: r.movie_id,
      targetGeneration: Number(r.target_generation),
    }));
  }

  /**
   * Per-document serialized execution ensuring upsert base doc -> conditional scoped vector PATCH -> coverage advance.
   */
  async processObligation(params: {
    movieId: string;
    targetGeneration: number;
    docPayload?: TypesenseBaseDocument;
    embedding?: number[];
  }): Promise<{ completed: boolean; numUpdated: number }> {
    const lockKey = `${params.targetGeneration}:${params.movieId}`;
    const prior = this.inFlightLocks.get(lockKey) ?? Promise.resolve();
    let result = { completed: false, numUpdated: 0 };

    const nextTask = prior.then(async () => {
      const obRes = await this.pool.query<ObligationRow>(
        `SELECT * FROM search_index_obligations WHERE movie_id = $1 AND target_generation = $2`,
        [params.movieId, params.targetGeneration],
      );
      const ob = obRes.rows[0];
      if (!ob) return;

      const obVersion = Number(ob.catalog_version);
      const obGen = Number(ob.target_generation);

      await this.pool.query(
        `UPDATE search_index_obligations
         SET status = 'PROCESSING', attempts = attempts + 1, updated_at = NOW()
         WHERE obligation_id = $1`,
        [ob.obligation_id],
      );

      if (ob.is_tombstone) {
        await this.writer.deleteDocument(ob.movie_id, obGen);
        await this.pool.query(
          `DELETE FROM search_vector_coverage WHERE generation = $1 AND movie_id = $2`,
          [obGen, ob.movie_id],
        );
        await this.pool.query(
          `UPDATE search_index_obligations SET status = 'COMPLETED', updated_at = NOW() WHERE obligation_id = $1`,
          [ob.obligation_id],
        );
        result = { completed: true, numUpdated: 1 };
        return;
      }

      if (!params.docPayload) {
        throw new Error(`Missing document payload for ${ob.movie_id}`);
      }

      if (params.docPayload.catalogVersion < obVersion) {
        // Stale base snapshot ignored safely.
        return;
      }

      await this.writer.upsertBaseDocument(params.docPayload);

      let numUpdated = 0;
      let isCovered = false;
      if (
        params.embedding &&
        validateEmbeddingVector(params.embedding, params.embedding.length)
      ) {
        const patch = await this.writer.patchVectorIfMatching({
          movieId: ob.movie_id,
          catalogVersion: obVersion,
          contentHash: ob.content_hash,
          targetGeneration: obGen,
          modelName: ob.model_name,
          preprocessVersion: ob.preprocess_version,
          vectorSpace: ob.vector_space,
          embedding: params.embedding,
        });
        numUpdated = patch.numUpdated;
        isCovered = numUpdated === 1;
      }

      if (isCovered) {
        await this.pool.query(
          `INSERT INTO search_vector_coverage (
            generation, movie_id, catalog_version, content_hash, model_name,
            preprocess_version, vector_space, is_covered, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW())
          ON CONFLICT (generation, movie_id) DO UPDATE
          SET catalog_version = EXCLUDED.catalog_version,
              content_hash = EXCLUDED.content_hash,
              is_covered = TRUE,
              updated_at = NOW()`,
          [
            obGen,
            ob.movie_id,
            obVersion,
            ob.content_hash,
            ob.model_name,
            ob.preprocess_version,
            ob.vector_space,
          ],
        );
      }

      await this.pool.query(
        `UPDATE search_index_obligations
         SET status = CASE WHEN $2 THEN 'COMPLETED' ELSE 'PENDING' END,
             updated_at = NOW()
         WHERE obligation_id = $1 AND catalog_version = $3`,
        [ob.obligation_id, !params.embedding || isCovered, obVersion],
      );
      result = { completed: !params.embedding || isCovered, numUpdated };
    });

    this.inFlightLocks.set(
      lockKey,
      nextTask.catch(() => {}),
    );
    await nextTask;
    return result;
  }

  async getVectorCoverage(
    generation: number,
    movieId: string,
  ): Promise<{ catalog_version: number; is_covered: boolean } | null> {
    const res = await this.pool.query<{ catalog_version: string | number; is_covered: boolean }>(
      `SELECT catalog_version, is_covered FROM search_vector_coverage WHERE generation = $1 AND movie_id = $2`,
      [generation, movieId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      catalog_version: Number(row.catalog_version),
      is_covered: row.is_covered,
    };
  }

  async verifyParityAndSwapAlias(params: {
    targetGeneration: number;
    expectedMovieCount: number;
    now?: Date;
  }): Promise<{ swapped: boolean; reason?: string }> {
    const pendingRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM search_index_obligations WHERE target_generation = $1 AND status <> 'COMPLETED'`,
      [params.targetGeneration],
    );
    if (Number(pendingRes.rows[0]?.cnt ?? 0) > 0) {
      return { swapped: false, reason: 'PENDING_OBLIGATIONS_REMAIN' };
    }

    const genRes = await this.pool.query<{ collection_name: string }>(
      `SELECT collection_name FROM search_index_generations WHERE generation = $1`,
      [params.targetGeneration],
    );
    const colName = genRes.rows[0]?.collection_name;
    if (!colName) {
      return { swapped: false, reason: 'TARGET_GENERATION_MISSING' };
    }

    const countInCol = await this.writer.countCollectionDocs(params.targetGeneration);
    if (countInCol < params.expectedMovieCount) {
      return { swapped: false, reason: 'PARITY_COUNT_MISMATCH' };
    }

    await this.writer.swapAlias(colName);
    const now = params.now ?? new Date();
    const retainUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

    await this.pool.query(
      `UPDATE search_index_generations
       SET status = 'RETAINED', retain_until = $2::timestamptz
       WHERE status = 'ACTIVE' AND generation <> $1`,
      [params.targetGeneration, retainUntil],
    );
    await this.pool.query(
      `UPDATE search_index_generations
       SET status = 'ACTIVE', activated_at = $2::timestamptz
       WHERE generation = $1`,
      [params.targetGeneration, now.toISOString()],
    );

    return { swapped: true };
  }
}
