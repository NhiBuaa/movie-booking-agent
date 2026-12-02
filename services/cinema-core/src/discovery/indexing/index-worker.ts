import { Kafka, type Consumer, type KafkaMessage } from 'kafkajs';
import { Queue, Worker, type Job } from 'bullmq';
import {
  CatalogPublicationEventSchema,
  type CatalogPublicationEvent,
} from '@platform/contracts';
import type { CatalogOwnerClient } from '../catalog-http-client.ts';
import type { PublicationProjector } from './publication-projector.ts';
import type { SemanticSearchAdapter } from '../semantic-search.ts';

export interface IndexWorkerConfig {
  redisUrl: string;
  queuePrefix?: string;
  queueName?: string;
  concurrency?: number;
  maxQueueDepth?: number;
  kafkaBrokers?: string[];
  kafkaClientId?: string;
  kafkaGroupId?: string;
  kafkaTopic?: string;
}

export interface IndexJobData {
  obligationId: string;
  movieId: string;
  targetGeneration: number;
  catalogVersion: number;
}

export function createBullMqIndexPipeline(options: {
  config: IndexWorkerConfig;
  projector: PublicationProjector;
  catalogClient: CatalogOwnerClient;
  semanticAdapter: SemanticSearchAdapter;
}) {
  const queueName = options.config.queueName ?? 'd01-movie-index';
  const prefix =
    options.config.queuePrefix ??
    process.env.DISCOVERY_REDIS_QUEUE_PREFIX ??
    'd01:queue:';
  const maxQueueDepth = options.config.maxQueueDepth ?? 500;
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
      const genMeta = await options.projector.getGenerationMetadata(targetGeneration);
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

      const semanticDisabled =
        options.semanticAdapter.mode === 'disabled' ||
        (!options.semanticAdapter.realProviderApproved &&
          options.semanticAdapter.mode !== 'stub');
      const vecRes = semanticDisabled
        ? ({ ok: false, issueCode: 'SEMANTIC_UNAVAILABLE', reason: 'disabled' } as const)
        : await options.semanticAdapter.embedDocument(textForDoc);

      await options.projector.processObligation({
        movieId,
        targetGeneration,
        semanticDisabled,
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
          modelName: genMeta?.modelName ?? options.semanticAdapter.modelName,
          preprocessVersion:
            genMeta?.preprocessVersion ?? options.semanticAdapter.preprocessVersion,
          vectorSpace: genMeta?.vectorSpace ?? options.semanticAdapter.vectorSpace,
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

  async function enqueueObligation(
    obligationId: string,
    movieId: string,
    targetGeneration: number,
    catalogVersion = 1,
  ) {
    const waitingCount = await queue.getWaitingCount();
    if (waitingCount >= maxQueueDepth) {
      throw new Error(`INDEX_QUEUE_BUDGET_EXCEEDED:${waitingCount}`);
    }
    const versionedJobId = `${obligationId}_v${catalogVersion}`;
    await queue.add(
      'sync-movie',
      { obligationId, movieId, targetGeneration, catalogVersion },
      { jobId: versionedJobId },
    );
  }

  async function runRelayPass(): Promise<number> {
    const pending = await options.projector.findPendingRelayObligations();
    for (const item of pending) {
      await enqueueObligation(
        item.obligationId,
        item.movieId,
        item.targetGeneration,
        item.catalogVersion,
      );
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
      await enqueueObligation(
        jobKey,
        payload.movieId,
        payload.targetGeneration,
        payload.catalogVersion,
      );
    });
  }

  let kafkaConsumer: Consumer | null = null;

  async function startKafkaConsumer(): Promise<void> {
    const brokers = options.config.kafkaBrokers;
    if (!brokers || brokers.length === 0) return;
    const kafka = new Kafka({
      clientId: options.config.kafkaClientId ?? 'cinema-core-d01-indexer',
      brokers,
    });
    kafkaConsumer = kafka.consumer({
      groupId: options.config.kafkaGroupId ?? 'cinema-core-d01-indexer-group',
    });
    const topic = options.config.kafkaTopic ?? 'd01.catalog.publication.v1';
    await kafkaConsumer.connect();
    await kafkaConsumer.subscribe({
      topic,
      fromBeginning: false,
    });
    await kafkaConsumer.run({
      autoCommit: false,
      eachMessage: async ({ topic: msgTopic, partition, message }) => {
        await handleKafkaMessage(message);
        await kafkaConsumer?.commitOffsets([
          {
            topic: msgTopic,
            partition,
            offset: String(Number(message.offset) + 1),
          },
        ]);
      },
    });
  }

  return {
    queue,
    worker,
    enqueueObligation,
    runRelayPass,
    handleKafkaMessage,
    startKafkaConsumer,
    async close() {
      if (kafkaConsumer) {
        await kafkaConsumer.disconnect().catch(() => {});
      }
      await worker.close();
      await queue.close();
    },
  };
}
