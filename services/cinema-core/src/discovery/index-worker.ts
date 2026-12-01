import type { KafkaMessage } from 'kafkajs';
import { Queue, Worker, type Job } from 'bullmq';
import {
  CatalogPublicationEventSchema,
  type CatalogPublicationEvent,
} from '@platform/contracts';
import type { CatalogOwnerClient } from './catalog-http-client.ts';
import type { PublicationProjector } from './publication-projector.ts';
import type { SemanticSearchAdapter } from './semantic-search.ts';

export interface IndexWorkerConfig {
  redisUrl: string;
  queuePrefix?: string;
  queueName?: string;
  concurrency?: number;
}

export interface IndexJobData {
  obligationId: string;
  movieId: string;
  targetGeneration: number;
}

export function createBullMqIndexPipeline(options: {
  config: IndexWorkerConfig;
  projector: PublicationProjector;
  catalogClient: CatalogOwnerClient;
  semanticAdapter: SemanticSearchAdapter;
}) {
  const queueName = options.config.queueName ?? 'd01-movie-index';
  const prefix = options.config.queuePrefix ?? process.env.DISCOVERY_REDIS_QUEUE_PREFIX ?? 'd01:queue:';
  const connection = { url: options.config.redisUrl };

  const queue = new Queue<IndexJobData>(queueName, {
    connection,
    prefix,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 500 },
      removeOnComplete: 500,
      removeOnFail: 200,
    },
  });

  const worker = new Worker<IndexJobData>(
    queueName,
    async (job: Job<IndexJobData>) => {
      const { movieId, targetGeneration } = job.data;
      const candRes = await options.catalogClient.resolveCandidates({
        movieIds: [movieId],
      });
      const candidate = candRes.ok ? candRes.candidates[0] : undefined;
      if (!candidate || !candidate.isPublished) {
        await options.projector.processObligation({
          movieId,
          targetGeneration,
        });
        return;
      }

      const textForDoc = [
        candidate.title,
        candidate.originalTitle ?? '',
        candidate.aliases.join(' '),
        candidate.genres.join(' '),
        candidate.synopsis,
      ]
        .filter(Boolean)
        .join(' — ');

      const vecRes = await options.semanticAdapter.embedDocument(textForDoc);

      await options.projector.processObligation({
        movieId,
        targetGeneration,
        docPayload: {
          movieId: candidate.movieId,
          slug: candidate.slug,
          title: candidate.title,
          aliases: candidate.aliases,
          genres: candidate.genres,
          formats: candidate.formats,
          synopsis: candidate.synopsis,
          releaseStatus: candidate.releaseStatus,
          catalogVersion: candidate.catalogVersion,
          contentHash: candidate.contentHash,
          targetGeneration,
          modelName: options.semanticAdapter.modelName,
          preprocessVersion: options.semanticAdapter.preprocessVersion,
          vectorSpace: options.semanticAdapter.vectorSpace,
          isTombstone: !candidate.isPublished,
        },
        embedding: vecRes.ok ? vecRes.embedding : undefined,
      });
    },
    {
      connection,
      prefix,
      concurrency: Math.min(options.config.concurrency ?? 4, 8),
    },
  );

  async function enqueueObligation(obligationId: string, movieId: string, targetGeneration: number) {
    await queue.add(
      'sync-movie',
      { obligationId, movieId, targetGeneration },
      { jobId: obligationId },
    );
  }

  async function runRelayPass(): Promise<number> {
    const pending = await options.projector.findPendingRelayObligations();
    for (const item of pending) {
      await enqueueObligation(item.obligationId, item.movieId, item.targetGeneration);
    }
    return pending.length;
  }

  async function handleKafkaMessage(message: KafkaMessage): Promise<void> {
    if (!message.value) return;
    const raw = JSON.parse(message.value.toString('utf8')) as {
      payload?: unknown;
    } & Record<string, unknown>;
    const payload: CatalogPublicationEvent = CatalogPublicationEventSchema.parse(
      raw.payload ?? raw,
    );
    await options.projector.ingestCatalogEvent(payload, async (jobKey) => {
      await enqueueObligation(jobKey, payload.movieId, payload.targetGeneration);
    });
  }

  return {
    queue,
    worker,
    enqueueObligation,
    runRelayPass,
    handleKafkaMessage,
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
