import { randomUUID } from 'node:crypto';
import {
  OutboxNotificationClaimCheckEventSchema,
  type OutboxNotificationClaimCheckEvent,
} from '@platform/contracts';
import { Kafka, logLevel, type Consumer, type EachMessagePayload, type LogEntry } from 'kafkajs';
import type { NotificationDb } from './db/client.ts';
import * as schema from './db/schema.ts';

type KafkaPoisonCode =
  | 'INVALID_JSON'
  | 'INVALID_CONTRACT_SCHEMA'
  | 'EVENT_ID_MISMATCH'
  | 'TOPIC_NOT_ALLOWLISTED'
  | 'EMPTY_MESSAGE_PAYLOAD';

export class KafkaPoisonMessageError extends Error {
  readonly errorCode: KafkaPoisonCode;

  constructor(errorCode: KafkaPoisonCode, message: string) {
    super(message);
    this.name = 'KafkaPoisonMessageError';
    this.errorCode = errorCode;
  }
}

export interface ClaimCheckIngestionResult {
  deduplicated: boolean;
  eventId: string;
  claimId: string;
}

/**
 * Unwraps raw Kafka message buffers from Debezium Outbox EventRouter
 * (handling both direct JSON payload and Kafka Connect `{ schema, payload }` envelopes).
 */
export function parseClaimCheckKafkaMessage(rawValue: string): OutboxNotificationClaimCheckEvent {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawValue) as unknown;
  } catch {
    throw new KafkaPoisonMessageError('INVALID_JSON', 'Malformed JSON payload on notification topic.');
  }

  const candidate =
    parsedJson !== null &&
    typeof parsedJson === 'object' &&
    'payload' in parsedJson &&
    'schema' in parsedJson &&
    Object.keys(parsedJson).length === 2
      ? (parsedJson as { payload: unknown }).payload
      : parsedJson;

  const validated = OutboxNotificationClaimCheckEventSchema.safeParse(candidate);
  if (!validated.success) {
    throw new KafkaPoisonMessageError('INVALID_CONTRACT_SCHEMA', 'Outbox notification schema validation failed.');
  }
  return validated.data;
}

export async function ingestClaimCheckEvent(
  db: NotificationDb,
  input: {
    topic: string;
    rawValue: string;
    headerEventId?: string;
    maxAttempts?: number;
    now?: Date;
  }
): Promise<ClaimCheckIngestionResult> {
  const parsedEvent = parseClaimCheckKafkaMessage(input.rawValue);
  const trimmedHeaderId = input.headerEventId?.trim();
  if (trimmedHeaderId && trimmedHeaderId !== parsedEvent.eventId) {
    throw new KafkaPoisonMessageError(
      'EVENT_ID_MISMATCH',
      'Kafka header event id does not match payload eventId.'
    );
  }
  const eventId = parsedEvent.eventId;
  const maxAttempts = Math.max(1, input.maxAttempts ?? 5);
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const insertedDedupe = await tx
      .insert(schema.inboxConsumerDedupes)
      .values({
        eventId,
        topic: input.topic,
        receivedAt: now,
      })
      .onConflictDoNothing({ target: schema.inboxConsumerDedupes.eventId })
      .returning({ eventId: schema.inboxConsumerDedupes.eventId });

    if (insertedDedupe.length === 0) {
      return {
        deduplicated: true,
        eventId,
        claimId: parsedEvent.claimId,
      };
    }

    await tx
      .insert(schema.emailDispatchIntents)
      .values({
        id: randomUUID(),
        claimId: parsedEvent.claimId,
        sourceEventId: eventId,
        purpose: parsedEvent.purpose,
        status: 'PENDING',
        attemptCount: 0,
        maxAttempts,
        nextRetryAt: now,
        expiresAt: new Date(parsedEvent.expiresAt),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: schema.emailDispatchIntents.claimId });

    return {
      deduplicated: false,
      eventId,
      claimId: parsedEvent.claimId,
    };
  });
}

export async function recordKafkaPoisonMessage(
  db: NotificationDb,
  input: {
    topic: string;
    partition: number;
    offset: string;
    errorCode: KafkaPoisonCode;
    now?: Date;
  }
): Promise<void> {
  await db
    .insert(schema.kafkaPoisonRecords)
    .values({
      id: randomUUID(),
      topic: input.topic,
      partition: input.partition,
      offset: input.offset,
      errorCode: input.errorCode,
      quarantinedAt: input.now ?? new Date(),
    })
    .onConflictDoNothing({
      target: [
        schema.kafkaPoisonRecords.topic,
        schema.kafkaPoisonRecords.partition,
        schema.kafkaPoisonRecords.offset,
      ],
    });
}

export function extractKafkaHeaderEventId(
  headers: EachMessagePayload['message']['headers'] | undefined
): string | undefined {
  if (!headers) return undefined;
  const raw = headers.id ?? headers.eventId ?? headers['x-event-id'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (Buffer.isBuffer(first)) return first.toString('utf8').trim();
  if (typeof first === 'string') return first.trim();
  return undefined;
}

/**
 * Handles a single Kafka consumer message with strict poison quarantine vs transient error retry (`#7`):
 * - Only commits offset when event is ingested OR permanent poison metadata is safely quarantined.
 * - Propagates transient DB outages WITHOUT committing offset so Kafka retries cleanly.
 */
export async function handleNotificationKafkaMessage(input: {
  db: NotificationDb;
  expectedTopic: string;
  maxAttempts?: number;
  topic: string;
  partition: number;
  offset: string;
  rawValue: string | null | undefined;
  headerEventId?: string;
  commitOffset: (offsetToCommit: string) => Promise<void>;
  onLog?: (entry: Record<string, unknown>) => void;
}): Promise<{ status: 'INGESTED' | 'DEDUPLICATED' | 'QUARANTINED' }> {
  const { db, expectedTopic, maxAttempts, topic, partition, offset, rawValue, headerEventId, commitOffset, onLog } =
    input;
  const nextOffset = (BigInt(offset) + 1n).toString();

  if (topic !== expectedTopic) {
    await recordKafkaPoisonMessage(db, {
      topic: 'unexpected-topic',
      partition,
      offset,
      errorCode: 'TOPIC_NOT_ALLOWLISTED',
    });
    await commitOffset(nextOffset);
    onLog?.({
      level: 'warn',
      component: 'notification-kafka-consumer',
      step: 'quarantine',
      partition,
      offset,
      errorCode: 'TOPIC_NOT_ALLOWLISTED',
    });
    return { status: 'QUARANTINED' };
  }

  if (!rawValue || rawValue.trim().length === 0) {
    await recordKafkaPoisonMessage(db, {
      topic,
      partition,
      offset,
      errorCode: 'EMPTY_MESSAGE_PAYLOAD',
    });
    await commitOffset(nextOffset);
    onLog?.({
      level: 'warn',
      component: 'notification-kafka-consumer',
      step: 'quarantine',
      topic,
      partition,
      offset,
      errorCode: 'EMPTY_MESSAGE_PAYLOAD',
    });
    return { status: 'QUARANTINED' };
  }

  try {
    const result = await ingestClaimCheckEvent(db, {
      topic,
      rawValue,
      headerEventId,
      maxAttempts,
    });
    await commitOffset(nextOffset);
    onLog?.({
      level: 'info',
      component: 'notification-kafka-consumer',
      step: 'consume',
      topic,
      eventId: result.eventId,
      claimId: result.claimId,
      deduplicated: result.deduplicated,
    });
    return { status: result.deduplicated ? 'DEDUPLICATED' : 'INGESTED' };
  } catch (err) {
    if (err instanceof KafkaPoisonMessageError) {
      await recordKafkaPoisonMessage(db, {
        topic,
        partition,
        offset,
        errorCode: err.errorCode,
      });
      await commitOffset(nextOffset);
      onLog?.({
        level: 'warn',
        component: 'notification-kafka-consumer',
        step: 'quarantine',
        topic,
        partition,
        offset,
        errorCode: err.errorCode,
      });
      return { status: 'QUARANTINED' };
    }
    // Transient DB or commit outage: do NOT quarantine and do NOT commit offset (`#7`).
    throw err;
  }
}

export interface NotificationKafkaConsumerRunner {
  start(): Promise<void>;
  stop(): Promise<void>;
  isReady(): boolean;
}

export function createNotificationKafkaConsumer(options: {
  db: NotificationDb;
  brokers: string[];
  clientId: string;
  groupId: string;
  topic: string;
  maxAttempts?: number;
  onLog?: (entry: Record<string, unknown>) => void;
}): NotificationKafkaConsumerRunner {
  const { db, brokers, clientId, groupId, topic, maxAttempts = 5, onLog } = options;

  const kafka = new Kafka({
    clientId,
    brokers,
    logLevel: logLevel.WARN,
    logCreator: () => (entry: LogEntry) => {
      onLog?.({
        level: entry.level <= logLevel.ERROR ? 'error' : 'warn',
        component: 'kafkajs',
        event: entry.level <= logLevel.ERROR ? 'KAFKA_ERROR' : 'KAFKA_WARNING',
      });
    },
    retry: {
      initialRetryTime: 250,
      retries: 10,
    },
  });

  let current: Consumer | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let joined = false;
  const blockedPartitions = new Map<string, 'durable-write' | 'offset-commit'>();

  const scheduleRetry = () => {
    if (stopping || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void start().catch(() => {
        onLog?.({ level: 'warn', component: 'notification-kafka-consumer', event: 'KAFKA_CONNECT_RETRY' });
        scheduleRetry();
      });
    }, 2_000);
  };

  const start = async () => {
    if (stopping || current) return;
    const consumer = kafka.consumer({ groupId, retry: { restartOnFailure: async () => false } });
    current = consumer;

    const markNotReady = () => {
      if (current === consumer) joined = false;
    };
    consumer.on(consumer.events.GROUP_JOIN, ({ payload: { memberAssignment } }) => {
      if (current !== consumer) return;
      const assigned = new Set(Object.entries(memberAssignment).flatMap(([assignedTopic, partitions]) =>
        partitions.map((partition) => `${assignedTopic}:${partition}`)
      ));
      // A completed commit can lose its ACK. A fresh join may start after that record.
      // Durable-write failures still block partitions this instance owns after the rebalance.
      for (const [partition, reason] of blockedPartitions) {
        if (reason === 'offset-commit' || !assigned.has(partition)) blockedPartitions.delete(partition);
      }
      joined = true;
    });
    consumer.on(consumer.events.REBALANCING, markNotReady);
    consumer.on(consumer.events.DISCONNECT, markNotReady);
    consumer.on(consumer.events.STOP, markNotReady);
    consumer.on(consumer.events.CRASH, () => {
      // KafkaJS has disconnected, and only this wrapper schedules a new consumer.
      if (current !== consumer) return;
      joined = false;
      current = undefined;
      scheduleRetry();
    });

    try {
      await consumer.connect();
      if (current !== consumer) return;
      await consumer.subscribe({ topics: [topic], fromBeginning: true });
      if (current !== consumer) return;
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic: msgTopic, partition, message }: EachMessagePayload) => {
          const partitionKey = `${msgTopic}:${partition}`;
          let durableWorkComplete = false;
          try {
            await handleNotificationKafkaMessage({
              db,
              expectedTopic: topic,
              maxAttempts,
              topic: msgTopic,
              partition,
              offset: message.offset,
              rawValue: message.value?.toString('utf8'),
              headerEventId: extractKafkaHeaderEventId(message.headers),
              commitOffset: async (offsetToCommit) => {
                durableWorkComplete = true;
                await consumer.commitOffsets([{ topic: msgTopic, partition, offset: offsetToCommit }]);
              },
              onLog,
            });
            if (current === consumer) blockedPartitions.delete(partitionKey);
          } catch (err) {
            if (current === consumer) {
              blockedPartitions.set(partitionKey, durableWorkComplete ? 'offset-commit' : 'durable-write');
            }
            throw err;
          }
        },
      });
    } catch (err) {
      if (current === consumer) {
        current = undefined;
        joined = false;
      }
      await consumer.disconnect().catch(() => undefined);
      throw err;
    }
  };

  return {
    isReady: () => joined && blockedPartitions.size === 0,
    start,
    async stop() {
      stopping = true;
      joined = false;
      if (retryTimer) clearTimeout(retryTimer);
      const consumer = current;
      current = undefined;
      await consumer?.disconnect().catch(() => undefined);
    },
  };
}
