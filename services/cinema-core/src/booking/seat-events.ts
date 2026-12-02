import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { BookingSseEventSchema, type BookingSseEvent } from '@platform/contracts';

export const BOOKING_SSE_CHANNEL_PREFIX = 'booking:showtime:events:';

export function buildShowtimeEventChannel(showtimeId: string): string {
  return `${BOOKING_SSE_CHANNEL_PREFIX}${showtimeId}`;
}

export type SeatEventListener = (event: BookingSseEvent) => void;

/**
 * Minimal ADR-0029 invalidation relay across Redis Pub/Sub -> local SSE subscribers.
 * Never emits PII or authoritative seat status transitions; callers re-read Core snapshot.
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

  async publishInvalidation(event: BookingSseEvent): Promise<void> {
    const validated = BookingSseEventSchema.parse(event);
    const channel = buildShowtimeEventChannel(validated.showtimeId);
    this.emitter.emit(channel, validated);

    if (this.redis) {
      try {
        await this.redis.publish(channel, JSON.stringify(validated));
      } catch {
        // Redis Pub/Sub failure degrades gracefully to HTTP snapshot fallback polling
      }
    }
  }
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
  const eventId = params.eventId ?? crypto.randomUUID();
  const payload: BookingSseEvent = {
    eventId,
    eventType: params.eventType,
    showtimeId: params.showtimeId,
    occurredAt: (params.occurredAt ?? new Date()).toISOString(),
    layoutVersionHint: params.layoutVersionHint,
    pricingVersionHint: params.pricingVersionHint,
    comboMenuVersionHint: params.comboMenuVersionHint,
    reason: params.reason,
  };

  await tx.query(
    `INSERT INTO booking_outbox_events (
       event_id, aggregate_type, aggregate_id, event_type, payload_json
     ) VALUES ($1::uuid, 'SHOWTIME', $2, $3, $4::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, params.showtimeId, params.eventType, JSON.stringify(payload)]
  );

  return payload;
}

export async function flushOutboxInvalidations(
  pool: pg.Pool,
  bus: BookingSeatEventBus,
  limit = 50
): Promise<number> {
  const res = await pool.query<{ event_id: string; payload_json: unknown }>(
    `SELECT event_id::text, payload_json
     FROM booking_outbox_events
     WHERE published_at IS NULL AND aggregate_type = 'SHOWTIME'
     ORDER BY created_at ASC
     LIMIT $1`,
    [limit]
  );

  let flushed = 0;
  for (const row of res.rows) {
    const parsed = BookingSseEventSchema.safeParse(row.payload_json);
    if (parsed.success) {
      await bus.publishInvalidation(parsed.data);
    }
    await pool.query(
      `UPDATE booking_outbox_events SET published_at = clock_timestamp() WHERE event_id = $1::uuid`,
      [row.event_id]
    );
    flushed += 1;
  }
  return flushed;
}
