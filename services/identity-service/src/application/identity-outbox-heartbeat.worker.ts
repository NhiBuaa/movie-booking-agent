import type pg from 'pg';
import { generateUUIDv7 } from '../utils/uuid.ts';

export const IDENTITY_HEARTBEAT_AGGREGATE_ID = '00000000-0000-7000-8000-000000000001';

/**
 * R9 — Emits REVOCATION_STREAM_HEARTBEAT to outbox_events every 5 seconds with
 * sourceEmittedAt stamped by Identity PostgreSQL clock_timestamp() WITHOUT bumping
 * identity_revocation_watermarks.last_seq.
 */
export async function emitRevocationStreamHeartbeat(pool: pg.Pool): Promise<{
  eventId: string;
  sourceEmittedAt: string;
  latestRevocationSeq: number;
  earliestRetainedSeq: number;
}> {
  const heartbeatId = generateUUIDv7();
  const eventId = generateUUIDv7();

  const res = await pool.query<{
    source_emitted_at: string;
    last_seq: string;
    earliest_retained_seq: string;
  }>(
    `WITH wm AS (
       SELECT last_seq, earliest_retained_seq
       FROM identity_revocation_watermarks
       WHERE scope = 'SESSION_REVOCATION'
     ),
     ins AS (
       INSERT INTO outbox_events (
         id, aggregate_type, aggregate_id, aggregate_sequence_number, event_type, payload, revocation_seq, topic
       )
       SELECT
         $1::uuid,
         'REVOCATION_STREAM',
         $2::uuid,
         COALESCE(wm.last_seq, 0),
         'REVOCATION_STREAM_HEARTBEAT',
         jsonb_build_object(
           'eventId', $1::text,
           'eventType', 'REVOCATION_STREAM_HEARTBEAT',
           'eventVersion', 'v1',
           'data', jsonb_build_object(
             'heartbeatId', $3::text,
             'sourceEmittedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'latestRevocationSeq', COALESCE(wm.last_seq, 0),
             'earliestRetainedSeq', COALESCE(wm.earliest_retained_seq, 1)
           )
         ),
         NULL,
         'USER_SESSION_REVOCATION'
       FROM wm
       RETURNING
         payload->'data'->>'sourceEmittedAt' AS source_emitted_at,
         (payload->'data'->>'latestRevocationSeq') AS last_seq,
         (payload->'data'->>'earliestRetainedSeq') AS earliest_retained_seq
     )
     SELECT source_emitted_at, last_seq, earliest_retained_seq FROM ins`,
    [eventId, IDENTITY_HEARTBEAT_AGGREGATE_ID, heartbeatId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('SESSION_REVOCATION watermark row missing; cannot emit source heartbeat.');
  }

  return {
    eventId,
    sourceEmittedAt: row.source_emitted_at,
    latestRevocationSeq: Number(row.last_seq),
    earliestRetainedSeq: Number(row.earliest_retained_seq),
  };
}

export class IdentityOutboxHeartbeatWorker {
  private readonly pool: pg.Pool;
  private readonly intervalMs: number;
  private readonly onError?: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(pool: pg.Pool, intervalMs = 5000, onError?: (err: unknown) => void) {
    this.pool = pool;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  async runOnce() {
    if (this.running) return null;
    this.running = true;
    try {
      return await emitRevocationStreamHeartbeat(this.pool);
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => this.onError?.(err));
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
