import {
  CatalogPublicationEventSchema,
  type CatalogPublicationEvent,
} from '@platform/contracts';
import type { Pool } from 'pg';
import { validateEmbeddingVector } from '../semantic-search.ts';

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
  dropCollection?(collectionName: string): Promise<void>;
}

export interface GenerationMetadata {
  generation: number;
  collectionName: string;
  modelName: string;
  preprocessVersion: string;
  vectorSpace: string;
  vectorDimension: number;
  status: 'BUILDING' | 'ACTIVE' | 'RETAINED' | 'ROLLED_BACK';
  retainUntil: string | null;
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
  vector_dimension?: number;
  is_tombstone: boolean;
  status: string;
}

/**
 * Coordinates durable PostgreSQL obligations -> BullMQ/worker serialized writer -> Typesense scoped PATCH.
 * Tracks keyword and vector coverage separately per generation and prevents stale events/vectors from overwriting.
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
    vectorDimension?: number;
    activate?: boolean;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO search_index_generations (
        generation, collection_name, model_name, preprocess_version, vector_space, vector_dimension, status, activated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (generation) DO NOTHING`,
      [
        params.generation,
        params.collectionName,
        params.modelName,
        params.preprocessVersion,
        params.vectorSpace,
        params.vectorDimension ?? 64,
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

  async getGenerationMetadata(generation?: number): Promise<GenerationMetadata | null> {
    const targetGen = generation ?? (await this.getActiveGeneration());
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
       WHERE generation = $1
       LIMIT 1`,
      [targetGen],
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
  }

  /**
   * Durably stores the indexing obligation BEFORE committing Kafka offset or enqueuing BullMQ.
   * Ignores stale events strictly older than the stored catalog_version.
   */
  async ingestCatalogEvent(
    rawEvent: unknown,
    enqueueJob?: (jobKey: string, versionedJobId: string) => Promise<void>,
  ): Promise<{ obligationId: string; status: string; catalogVersion: number }> {
    const event: CatalogPublicationEvent = CatalogPublicationEventSchema.parse(rawEvent);
    const obligationId = `obl_${event.movieId}_g${event.targetGeneration}`;

    const upRes = await this.pool.query<{ catalog_version: string | number; status: string }>(
      `INSERT INTO search_index_obligations (
        obligation_id, movie_id, target_generation, catalog_version, content_hash,
        model_name, preprocess_version, vector_space, is_tombstone, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')
      ON CONFLICT (movie_id, target_generation) DO UPDATE
      SET catalog_version = EXCLUDED.catalog_version,
          content_hash = EXCLUDED.content_hash,
          model_name = EXCLUDED.model_name,
          preprocess_version = EXCLUDED.preprocess_version,
          vector_space = EXCLUDED.vector_space,
          is_tombstone = EXCLUDED.is_tombstone,
          status = 'PENDING',
          last_error = NULL,
          updated_at = NOW()
      WHERE search_index_obligations.catalog_version < EXCLUDED.catalog_version
         OR (
           search_index_obligations.catalog_version = EXCLUDED.catalog_version
           AND search_index_obligations.status <> 'COMPLETED'
         )
      RETURNING catalog_version, status`,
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

    const activeVersion = upRes.rows[0]
      ? Number(upRes.rows[0].catalog_version)
      : event.catalogVersion;

    if (upRes.rowCount && enqueueJob) {
      const versionedJobId = `${obligationId}_v${activeVersion}`;
      await enqueueJob(obligationId, versionedJobId);
      await this.pool.query(
        `UPDATE search_index_obligations
         SET status = 'ENQUEUED', updated_at = NOW()
         WHERE obligation_id = $1 AND catalog_version = $2 AND status = 'PENDING'`,
        [obligationId, activeVersion],
      );
    }

    return {
      obligationId,
      catalogVersion: activeVersion,
      status: upRes.rowCount ? (enqueueJob ? 'ENQUEUED' : 'PENDING') : 'STALE_IGNORED',
    };
  }

  async findPendingRelayObligations(): Promise<
    Array<{
      obligationId: string;
      movieId: string;
      targetGeneration: number;
      catalogVersion: number;
    }>
  > {
    const res = await this.pool.query<ObligationRow>(
      `SELECT obligation_id, movie_id, target_generation, catalog_version
       FROM search_index_obligations
       WHERE status IN ('PENDING', 'ENQUEUED', 'PROCESSING')
       ORDER BY updated_at ASC
       LIMIT 100`,
    );
    return res.rows.map((r) => ({
      obligationId: r.obligation_id,
      movieId: r.movie_id,
      targetGeneration: Number(r.target_generation),
      catalogVersion: Number(r.catalog_version),
    }));
  }

  /**
   * Per-document serialized execution ensuring upsert base doc -> keyword coverage ->
   * validated scoped vector PATCH -> vector coverage -> obligation completion.
   */
  async processObligation(params: {
    movieId: string;
    targetGeneration: number;
    docPayload?: TypesenseBaseDocument;
    embedding?: number[];
    semanticDisabled?: boolean;
  }): Promise<{ completed: boolean; numUpdated: number; keywordCovered: boolean; vectorCovered: boolean }> {
    const lockKey = `${params.targetGeneration}:${params.movieId}`;
    const prior = this.inFlightLocks.get(lockKey) ?? Promise.resolve();
    let result = {
      completed: false,
      numUpdated: 0,
      keywordCovered: false,
      vectorCovered: false,
    };

    const nextTask = prior.then(async () => {
      const obRes = await this.pool.query<ObligationRow>(
        `SELECT * FROM search_index_obligations WHERE movie_id = $1 AND target_generation = $2`,
        [params.movieId, params.targetGeneration],
      );
      const ob = obRes.rows[0];
      if (!ob) return;

      const obVersion = Number(ob.catalog_version);
      const obGen = Number(ob.target_generation);
      const genMeta = await this.getGenerationMetadata(obGen);
      const expectedDim = genMeta?.vectorDimension ?? Number(ob.vector_dimension ?? 64);

      await this.pool.query(
        `UPDATE search_index_obligations
         SET status = 'PROCESSING', attempts = attempts + 1, updated_at = NOW()
         WHERE obligation_id = $1`,
        [ob.obligation_id],
      );

      if (ob.is_tombstone) {
        await this.writer.deleteDocument(ob.movie_id, obGen);
        await this.pool.query(
          `INSERT INTO search_keyword_coverage (
            generation, movie_id, catalog_version, content_hash, is_tombstone, is_covered, updated_at
          ) VALUES ($1, $2, $3, $4, TRUE, TRUE, NOW())
          ON CONFLICT (generation, movie_id) DO UPDATE
          SET catalog_version = EXCLUDED.catalog_version,
              content_hash = EXCLUDED.content_hash,
              is_tombstone = TRUE,
              is_covered = TRUE,
              updated_at = NOW()
          WHERE search_keyword_coverage.catalog_version <= EXCLUDED.catalog_version`,
          [obGen, ob.movie_id, obVersion, ob.content_hash],
        );
        await this.pool.query(
          `DELETE FROM search_vector_coverage WHERE generation = $1 AND movie_id = $2`,
          [obGen, ob.movie_id],
        );
        await this.pool.query(
          `UPDATE search_index_obligations
           SET status = 'COMPLETED', last_error = NULL, updated_at = NOW()
           WHERE obligation_id = $1 AND catalog_version = $2`,
          [ob.obligation_id, obVersion],
        );
        result = { completed: true, numUpdated: 1, keywordCovered: true, vectorCovered: false };
        return;
      }

      if (!params.docPayload) {
        throw new Error(`Missing document payload for ${ob.movie_id}`);
      }

      if (params.docPayload.catalogVersion < obVersion) {
        return;
      }

      await this.writer.upsertBaseDocument(params.docPayload);
      await this.pool.query(
        `INSERT INTO search_keyword_coverage (
          generation, movie_id, catalog_version, content_hash, is_tombstone, is_covered, updated_at
        ) VALUES ($1, $2, $3, $4, FALSE, TRUE, NOW())
        ON CONFLICT (generation, movie_id) DO UPDATE
        SET catalog_version = EXCLUDED.catalog_version,
            content_hash = EXCLUDED.content_hash,
            is_tombstone = FALSE,
            is_covered = TRUE,
            updated_at = NOW()
        WHERE search_keyword_coverage.catalog_version <= EXCLUDED.catalog_version`,
        [obGen, ob.movie_id, obVersion, ob.content_hash],
      );

      let numUpdated = 0;
      let vectorCovered = false;
      let vectorError: string | null = null;

      if (params.embedding) {
        const spaceAligned =
          (!genMeta ||
            (genMeta.modelName === params.docPayload.modelName &&
              genMeta.preprocessVersion === params.docPayload.preprocessVersion &&
              genMeta.vectorSpace === params.docPayload.vectorSpace)) &&
          ob.model_name === params.docPayload.modelName &&
          ob.preprocess_version === params.docPayload.preprocessVersion &&
          ob.vector_space === params.docPayload.vectorSpace;

        if (!spaceAligned || !validateEmbeddingVector(params.embedding, expectedDim)) {
          vectorError = 'VECTOR_SPACE_OR_DIMENSION_MISMATCH';
        } else {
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
          vectorCovered = numUpdated === 1;
          if (!vectorCovered) {
            vectorError = 'VECTOR_SCOPED_PATCH_ZERO';
          }
        }
      } else if (!params.semanticDisabled) {
        vectorError = 'VECTOR_MISSING';
      }

      if (vectorCovered) {
        await this.pool.query(
          `INSERT INTO search_vector_coverage (
            generation, movie_id, catalog_version, content_hash, model_name,
            preprocess_version, vector_space, vector_dimension, is_covered, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, NOW())
          ON CONFLICT (generation, movie_id) DO UPDATE
          SET catalog_version = EXCLUDED.catalog_version,
              content_hash = EXCLUDED.content_hash,
              model_name = EXCLUDED.model_name,
              preprocess_version = EXCLUDED.preprocess_version,
              vector_space = EXCLUDED.vector_space,
              vector_dimension = EXCLUDED.vector_dimension,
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
            expectedDim,
          ],
        );
      }

      const obligationCompleted = vectorCovered || Boolean(params.semanticDisabled);
      await this.pool.query(
        `UPDATE search_index_obligations
         SET status = CASE WHEN $2 THEN 'COMPLETED' ELSE 'PENDING' END,
             last_error = $4,
             updated_at = NOW()
         WHERE obligation_id = $1 AND catalog_version = $3`,
        [ob.obligation_id, obligationCompleted, obVersion, obligationCompleted ? null : vectorError],
      );
      result = {
        completed: obligationCompleted,
        numUpdated,
        keywordCovered: true,
        vectorCovered,
      };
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

  async getKeywordCoverage(
    generation: number,
    movieId: string,
  ): Promise<{ catalog_version: number; is_covered: boolean; is_tombstone: boolean } | null> {
    const res = await this.pool.query<{
      catalog_version: string | number;
      is_covered: boolean;
      is_tombstone: boolean;
    }>(
      `SELECT catalog_version, is_covered, is_tombstone FROM search_keyword_coverage WHERE generation = $1 AND movie_id = $2`,
      [generation, movieId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      catalog_version: Number(row.catalog_version),
      is_covered: row.is_covered,
      is_tombstone: row.is_tombstone,
    };
  }

  async verifyParityAndSwapAlias(params: {
    targetGeneration: number;
    expectedMovieCount: number;
    requireVectorParity?: boolean;
    now?: Date;
  }): Promise<{ swapped: boolean; reason?: string }> {
    const pendingRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM search_index_obligations WHERE target_generation = $1 AND status <> 'COMPLETED'`,
      [params.targetGeneration],
    );
    if (Number(pendingRes.rows[0]?.cnt ?? 0) > 0) {
      return { swapped: false, reason: 'PENDING_OBLIGATIONS_REMAIN' };
    }

    const kwRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM search_keyword_coverage WHERE generation = $1 AND is_tombstone = FALSE AND is_covered = TRUE`,
      [params.targetGeneration],
    );
    if (Number(kwRes.rows[0]?.cnt ?? 0) < params.expectedMovieCount) {
      return { swapped: false, reason: 'KEYWORD_PARITY_MISMATCH' };
    }

    if (params.requireVectorParity !== false) {
      const vecRes = await this.pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM search_vector_coverage WHERE generation = $1 AND is_covered = TRUE`,
        [params.targetGeneration],
      );
      if (Number(vecRes.rows[0]?.cnt ?? 0) < params.expectedMovieCount) {
        return { swapped: false, reason: 'VECTOR_PARITY_MISMATCH' };
      }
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
       SET status = 'ACTIVE', activated_at = $2::timestamptz, retain_until = NULL
       WHERE generation = $1`,
      [params.targetGeneration, now.toISOString()],
    );

    return { swapped: true };
  }

  async rollbackToRetainedGeneration(params: {
    targetGeneration: number;
    minExpectedDocs?: number;
    now?: Date;
  }): Promise<{ rolledBack: boolean; reason?: string }> {
    const now = params.now ?? new Date();
    const meta = await this.getGenerationMetadata(params.targetGeneration);
    if (!meta || meta.status !== 'RETAINED') {
      return { rolledBack: false, reason: 'RETAINED_GENERATION_NOT_FOUND' };
    }
    if (meta.retainUntil && new Date(meta.retainUntil).getTime() <= now.getTime()) {
      return { rolledBack: false, reason: 'RETAINED_GENERATION_EXPIRED' };
    }
    const countInCol = await this.writer.countCollectionDocs(params.targetGeneration);
    if (countInCol < (params.minExpectedDocs ?? 1)) {
      return { rolledBack: false, reason: 'ROLLBACK_COLLECTION_DATA_INSUFFICIENT' };
    }

    await this.writer.swapAlias(meta.collectionName);
    const retainUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    await this.pool.query(
      `UPDATE search_index_generations
       SET status = 'ROLLED_BACK', retain_until = $2::timestamptz
       WHERE status = 'ACTIVE' AND generation <> $1`,
      [params.targetGeneration, retainUntil],
    );
    await this.pool.query(
      `UPDATE search_index_generations
       SET status = 'ACTIVE', activated_at = $2::timestamptz, retain_until = NULL
       WHERE generation = $1`,
      [params.targetGeneration, now.toISOString()],
    );
    return { rolledBack: true };
  }

  async cleanupExpiredCollections(now: Date = new Date()): Promise<number> {
    const res = await this.pool.query<{ generation: string | number; collection_name: string }>(
      `SELECT generation, collection_name
       FROM search_index_generations
       WHERE status IN ('RETAINED', 'ROLLED_BACK')
         AND retain_until IS NOT NULL
         AND retain_until <= $1::timestamptz`,
      [now.toISOString()],
    );
    let dropped = 0;
    for (const row of res.rows) {
      if (this.writer.dropCollection) {
        await this.writer.dropCollection(row.collection_name);
      }
      await this.pool.query(
        `DELETE FROM search_index_generations WHERE generation = $1`,
        [Number(row.generation)],
      );
      dropped += 1;
    }
    return dropped;
  }
}
