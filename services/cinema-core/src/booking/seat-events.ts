import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { Kafka } from 'kafkajs';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { BookingSseEventSchema, type BookingSseEvent } from '@platform/contracts';

export const BOOKING_SSE_CHANNEL_PREFIX = 'booking:showtime:events:';

export function buildShowtimeEventChannel(showtimeId: string): string {
  return `${BOOKING_SSE_CHANNEL_PREFIX}${showtimeId}`;
}

export type SeatEventListener = (event: BookingSseEvent) => void;

export interface InvalidationPublishResult {
  delivered: boolean;
  localEmitted: boolean;
  redisPublished: boolean;
  error?: string;
}

export interface OutboxFlushResult {
  claimed: number;
  delivered: number;
  failed: number;
}

export interface KafkaOutboxBridgeMessage {
  value: string | Buffer | null;
}

/**
 * ADR-0029 invalidation relay across Redis Pub/Sub -> SSE subscribers.
 * Never swallows Redis delivery failures as success, never emits PII or seat statuses;
 * clients always re-read authoritative PostgreSQL snapshot.
 */
export class BookingSeatEventBus {
  private readonly emitter = new EventEmitter();
  private readonly redis?: Redis;

  constructor(redis?: Redis) {
    this.redis = redis;
    this.emitter.setMaxListeners(200);
  }

  subscribeShowtime(showtimeId: string, listener: SeatEventListener): () => void {
    const channel = buildShowtimeEventChannel(showtimeId);
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  async publishInvalidation(event: BookingSseEvent): Promise<InvalidationPublishResult> {
    const validated = BookingSseEventSchema.parse(event);
    const channel = buildShowtimeEventChannel(validated.showtimeId);

    if (this.redis) {
      try {
        await this.redis.publish(channel, JSON.stringify(validated));
        this.emitter.emit(channel, validated);
        return {
          delivered: true,
          localEmitted: true,
          redisPublished: true,
        };
      } catch (err) {
        return {
          delivered: false,
          localEmitted: false,
          redisPublished: false,
          error: err instanceof Error ? err.message : 'REDIS_PUBLISH_FAILED',
        };
      }
    }

    this.emitter.emit(channel, validated);
    return {
      delivered: true,
      localEmitted: true,
      redisPublished: false,
    };
  }
}

export function buildShowtimeOutboxEvent(params: {
  eventId?: string;
  showtimeId: string;
  eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED' | 'SHOWTIME_STATUS_CHANGED';
  layoutVersionHint: number;
  pricingVersionHint: string;
  comboMenuVersionHint: string;
  reason: string;
  occurredAt?: Date;
}): BookingSseEvent {
  return BookingSseEventSchema.parse({
    eventId: params.eventId ?? crypto.randomUUID(),
    eventType: params.eventType,
    showtimeId: params.showtimeId,
    occurredAt: (params.occurredAt ?? new Date()).toISOString(),
    layoutVersionHint: params.layoutVersionHint,
    pricingVersionHint: params.pricingVersionHint,
    comboMenuVersionHint: params.comboMenuVersionHint,
    reason: params.reason,
  });
}

export async function recordShowtimeOutboxEventTx(
  tx: pg.PoolClient,
  params: {
    eventId?: string;
    showtimeId: string;
    eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED' | 'SHOWTIME_STATUS_CHANGED';
    layoutVersionHint: number;
    pricingVersionHint: string;
    comboMenuVersionHint: string;
    reason: string;
    occurredAt?: Date;
  }
): Promise<BookingSseEvent> {
  const payload = buildShowtimeOutboxEvent(params);

  await tx.query(
    `INSERT INTO booking_outbox_events (
       event_id, aggregate_type, aggregate_id, event_type, payload_json
     ) VALUES ($1::uuid, 'SHOWTIME', $2, $3, $4::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [payload.eventId, params.showtimeId, params.eventType, JSON.stringify(payload)]
  );

  return payload;
}

/**
 * Durably relays unpublished PostgreSQL outbox invalidation rows via FOR UPDATE SKIP LOCKED.
 * Leaves `published_at IS NULL` whenever Redis/bus delivery fails so outages recover safely on retry or restart.
 */
export async function flushOutboxInvalidations(
  pool: pg.Pool,
  bus: BookingSeatEventBus,
  limit = 50
): Promise<OutboxFlushResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const res = await client.query<{ event_id: string; payload_json: unknown }>(
      `SELECT event_id::text, payload_json
       FROM booking_outbox_events
       WHERE published_at IS NULL AND aggregate_type = 'SHOWTIME'
       ORDER BY created_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit]
    );

    if (res.rows.length === 0) {
      await client.query('COMMIT');
      return { claimed: 0, delivered: 0, failed: 0 };
    }

    const deliveredIds: string[] = [];
    let failed = 0;

    for (const row of res.rows) {
      const parsed = BookingSseEventSchema.safeParse(row.payload_json);
      if (!parsed.success) {
        failed += 1;
        continue;
      }
      const pubRes = await bus.publishInvalidation(parsed.data);
      if (pubRes.delivered) {
        deliveredIds.push(row.event_id);
      } else {
        failed += 1;
      }
    }

    if (deliveredIds.length > 0) {
      await client.query(
        `UPDATE booking_outbox_events
         SET published_at = clock_timestamp()
         WHERE event_id = ANY($1::uuid[]) AND published_at IS NULL`,
        [deliveredIds]
      );
    }

    await client.query('COMMIT');
    return {
      claimed: res.rows.length,
      delivered: deliveredIds.length,
      failed,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * ADR-0029 Debezium/Kafka -> Consumer Bridge -> Redis Pub/Sub relay.
 * Throws when Redis delivery fails so the Kafka consumer never commits offsets on outage.
 */
export class BookingKafkaOutboxBridge {
  private readonly bus: BookingSeatEventBus;

  constructor(bus: BookingSeatEventBus) {
    this.bus = bus;
  }

  async handleKafkaMessage(msg: KafkaOutboxBridgeMessage): Promise<{ delivered: true; eventId: string }> {
    const rawText = Buffer.isBuffer(msg.value)
      ? msg.value.toString('utf8')
      : typeof msg.value === 'string'
        ? msg.value
        : '';
    if (!rawText) {
      throw new Error('INVALID_OUTBOX_KAFKA_MESSAGE: empty payload.');
    }

    const parsedJson = JSON.parse(rawText) as { payload?: unknown } & Record<string, unknown>;
    const candidate =
      parsedJson && typeof parsedJson === 'object' && 'payload' in parsedJson && parsedJson.payload !== undefined
        ? typeof parsedJson.payload === 'string'
          ? JSON.parse(parsedJson.payload)
          : parsedJson.payload
        : parsedJson;

    const validated = BookingSseEventSchema.parse(candidate);
    const pubRes = await this.bus.publishInvalidation(validated);
    if (!pubRes.delivered) {
      throw new Error(`OUTBOX_BRIDGE_DELIVERY_FAILED: ${pubRes.error ?? 'unknown error'}`);
    }
    return { delivered: true, eventId: validated.eventId };
  }
}

export interface BookingKafkaConsumerPort {
  connect(): Promise<void>;
  subscribe(params: { topic: string; fromBeginning?: boolean }): Promise<void>;
  run(params: {
    autoCommit?: boolean;
    eachMessage: (payload: {
      topic: string;
      partition: number;
      message: { offset: string; value: Buffer | string | null };
    }) => Promise<void>;
  }): Promise<void>;
  commitOffsets(
    offsets: Array<{ topic: string; partition: number; offset: string }>
  ): Promise<void>;
  disconnect(): Promise<void>;
}

export type BookingKafkaConsumerFactory = (opts: {
  clientId: string;
  groupId: string;
  brokers: readonly string[];
}) => BookingKafkaConsumerPort;

/**
 * Real Kafka consumer runtime wiring Kafka topic messages into `BookingKafkaOutboxBridge` ->
 * Redis Pub/Sub -> SSE, using `autoCommit: false` so offsets are committed only after durable
 * Redis publication succeeds (PR-38-R06).
 */
export class BookingOutboxKafkaConsumer {
  private readonly bridge: BookingKafkaOutboxBridge;
  private readonly brokers: readonly string[];
  private readonly topic: string;
  private readonly groupId: string;
  private readonly clientId: string;
  private readonly consumerFactory?: BookingKafkaConsumerFactory;
  private consumer: BookingKafkaConsumerPort | null = null;

  constructor(options: {
    bridge: BookingKafkaOutboxBridge;
    brokers: readonly string[];
    topic?: string;
    groupId?: string;
    clientId?: string;
    consumerFactory?: BookingKafkaConsumerFactory;
  }) {
    this.bridge = options.bridge;
    this.brokers = options.brokers;
    this.topic = options.topic ?? 'cinema_core.outbox.SHOWTIME';
    this.groupId = options.groupId ?? 'cinema-core-booking-outbox-sse';
    this.clientId = options.clientId ?? 'cinema-core-booking-outbox';
    this.consumerFactory = options.consumerFactory;
  }

  get isRunning(): boolean {
    return this.consumer !== null;
  }

  async start(): Promise<void> {
    if (this.consumer) return;
    if (this.brokers.length === 0 && !this.consumerFactory) {
      throw new Error('BOOKING_KAFKA_BROKERS_REQUIRED: cannot start Kafka consumer without brokers.');
    }

    const consumer: BookingKafkaConsumerPort = this.consumerFactory
      ? this.consumerFactory({
          clientId: this.clientId,
          groupId: this.groupId,
          brokers: this.brokers,
        })
      : new Kafka({
          clientId: this.clientId,
          brokers: [...this.brokers],
        }).consumer({ groupId: this.groupId });

    await consumer.connect();
    await consumer.subscribe({ topic: this.topic, fromBeginning: false });
    await consumer.run({
      autoCommit: false,
      eachMessage: async ({ topic, partition, message }) => {
        await this.bridge.handleKafkaMessage({ value: message.value });
        await consumer.commitOffsets([
          {
            topic,
            partition,
            offset: String(BigInt(message.offset) + 1n),
          },
        ]);
      },
    });
    this.consumer = consumer;
  }

  async stop(): Promise<void> {
    if (!this.consumer) return;
    const active = this.consumer;
    this.consumer = null;
    await active.disconnect().catch(() => undefined);
  }
}

/**
 * Isolated test/dev polling relay adapter for environments where Debezium/Kafka is not running
 * (e.g., isolated Vitest/Playwright stacks). Prohibited in NODE_ENV=production by ADR-0029 gate.
 */
export class BookingOutboxPollingRelay {
  private readonly pool: pg.Pool;
  private readonly bus: BookingSeatEventBus;
  private readonly pollIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(options: { pool: pg.Pool; bus: BookingSeatEventBus; pollIntervalMs?: number }) {
    this.pool = options.pool;
    this.bus = options.bus;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  async tick(): Promise<OutboxFlushResult> {
    if (this.inFlight) return { claimed: 0, delivered: 0, failed: 0 };
    this.inFlight = true;
    try {
      return await flushOutboxInvalidations(this.pool, this.bus);
    } finally {
      this.inFlight = false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
