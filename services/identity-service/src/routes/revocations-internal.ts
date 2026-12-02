import {
  IdentityRevocationStreamEventSchema,
  InternalRevocationAckErrorSchema,
  InternalRevocationAckRequestSchema,
  InternalRevocationAckResponseSchema,
  InternalRevocationBatchResponseSchema,
  InternalRevocationWatermarkResponseSchema,
  RevocationHistoryPrunedErrorSchema,
  RevocationStreamHeartbeatEventSchema,
} from '@platform/contracts';
import type pg from 'pg';
import type { IdentityRouteContext, IdentityRouteHandler } from '../server.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export interface RevocationInternalDeps {
  pool: pg.Pool;
  now?: () => Date;
}

export function createRevocationsInternalHandlers(deps: RevocationInternalDeps): {
  watermark: IdentityRouteHandler;
  since: IdentityRouteHandler;
  ack: IdentityRouteHandler;
} {
  const { pool, now } = deps;

  const watermark: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    const resolvedNow = now ? now() : undefined;
    try {
      const res = await pool.query<{
        last_seq: string | number;
        earliest_retained_seq: string | number;
        server_time: Date | string;
      }>(
        `SELECT "last_seq",
                "earliest_retained_seq",
                ${resolvedNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "server_time"
           FROM "identity_revocation_watermarks"
          WHERE "scope" = 'SESSION_REVOCATION'
          LIMIT 1`,
        resolvedNow ? [resolvedNow] : []
      );
      const row = res.rows[0];
      if (!row) {
        ctx.logStep('revocation_watermark', performance.now() - started, 'SERVICE_UNAVAILABLE', 'error');
        return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Revocation watermark missing.' }, 503);
      }

      const payload = InternalRevocationWatermarkResponseSchema.parse({
        latestRevocationSeq: Number(row.last_seq),
        earliestRetainedSeq: Number(row.earliest_retained_seq),
        serverTime: toIso(row.server_time),
      });
      ctx.logStep('revocation_watermark', performance.now() - started, 'OK', 'ok');
      return jsonResponse(payload, 200);
    } catch {
      ctx.logStep('revocation_watermark', performance.now() - started, 'SERVICE_UNAVAILABLE', 'error');
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Watermark lookup failed.' }, 503);
    }
  };

  const since: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    const url = new URL(ctx.request.url);
    const afterSeqRaw = url.searchParams.get('afterSeq') ?? '0';
    const limitRaw = url.searchParams.get('limit') ?? '100';

    if (!/^\d+$/.test(afterSeqRaw) || !/^\d+$/.test(limitRaw)) {
      ctx.logStep('revocation_since', performance.now() - started, 'BAD_REQUEST', 'rejected');
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'afterSeq and limit must be non-negative integers.' }, 400);
    }

    const afterSeq = Number(afterSeqRaw);
    const limit = Number(limitRaw);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      ctx.logStep('revocation_since', performance.now() - started, 'BAD_REQUEST', 'rejected');
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid afterSeq or limit bounds.' }, 400);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const wmRes = await client.query<{
        last_seq: string | number;
        earliest_retained_seq: string | number;
      }>(
        `SELECT "last_seq", "earliest_retained_seq"
           FROM "identity_revocation_watermarks"
          WHERE "scope" = 'SESSION_REVOCATION'
          LIMIT 1`
      );
      const wm = wmRes.rows[0];
      if (!wm) {
        await client.query('ROLLBACK');
        return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Watermark missing.' }, 503);
      }

      const latestRevocationSeq = Number(wm.last_seq);
      const earliestRetainedSeq = Number(wm.earliest_retained_seq);

      if (afterSeq < earliestRetainedSeq - 1) {
        await client.query('COMMIT');
        const pruned = RevocationHistoryPrunedErrorSchema.parse({
          success: false,
          code: 'REVOCATION_HISTORY_PRUNED',
          requestedAfterSeq: afterSeq,
          earliestRetainedSeq,
          reseedRequired: true,
          message: 'Requested sequence precedes retained history; baseline reseed required.',
        });
        ctx.logStep('revocation_since', performance.now() - started, 'REVOCATION_HISTORY_PRUNED', 'rejected');
        return jsonResponse(pruned, 410);
      }

      const rowsRes = await client.query<{ payload: unknown }>(
        `SELECT "payload"
           FROM "outbox_events"
          WHERE ("aggregate_type" = 'revocation' OR "topic" = 'USER_SESSION_REVOCATION')
            AND "revocation_seq" IS NOT NULL
            AND "revocation_seq" > $1
          ORDER BY "revocation_seq" ASC
          LIMIT $2`,
        [afterSeq, limit]
      );
      await client.query('COMMIT');

      const events = rowsRes.rows.map((r) => IdentityRevocationStreamEventSchema.parse(r.payload));
      const payload = InternalRevocationBatchResponseSchema.parse({
        events,
        latestRevocationSeq,
        earliestRetainedSeq,
      });
      ctx.logStep('revocation_since', performance.now() - started, 'OK', 'ok');
      return jsonResponse(payload, 200);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('revocation_since', performance.now() - started, 'SERVICE_UNAVAILABLE', 'error');
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to read revocation stream.' }, 503);
    } finally {
      client.release();
    }
  };

  const ack: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Malformed JSON body.' }, 400);
    }

    const parsedReq = InternalRevocationAckRequestSchema.safeParse(rawJson);
    if (!parsedReq.success) {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid revocation ACK payload.' }, 400);
    }

    const resolvedNow = now ? now() : undefined;
    const callerPrincipal = ctx.internalServicePrincipal ?? '';

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const wmRes = await client.query<{
        last_seq: string | number;
        earliest_retained_seq: string | number;
        server_time: Date | string;
      }>(
        `SELECT "last_seq",
                "earliest_retained_seq",
                ${resolvedNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "server_time"
           FROM "identity_revocation_watermarks"
          WHERE "scope" = 'SESSION_REVOCATION'
          FOR SHARE`,
        resolvedNow ? [resolvedNow] : []
      );
      const wm = wmRes.rows[0];
      if (!wm) {
        await client.query('ROLLBACK');
        return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Watermark missing.' }, 503);
      }

      const committedLastSeq = Number(wm.last_seq);
      const earliestRetainedSeq = Number(wm.earliest_retained_seq);
      const serverTimeDate = wm.server_time instanceof Date ? wm.server_time : new Date(wm.server_time);

      const cpRes = await client.query<{
        consumer_id: string;
        service_principal: string;
        status: string;
        last_acked_contiguous_seq: string | number;
      }>(
        `SELECT "consumer_id", "service_principal", "status", "last_acked_contiguous_seq"
           FROM "identity_revocation_consumer_checkpoints"
          WHERE "consumer_id" = $1
          FOR UPDATE`,
        [parsedReq.data.consumerId]
      );
      const cp = cpRes.rows[0];
      if (!cp) {
        await client.query('ROLLBACK');
        const errBody = InternalRevocationAckErrorSchema.parse({
          success: false,
          code: 'UNKNOWN_CONSUMER',
          message: 'Revocation consumer checkpoint is not registered.',
        });
        ctx.logStep('revocation_ack', performance.now() - started, 'UNKNOWN_CONSUMER', 'rejected');
        return jsonResponse(errBody, 404);
      }

      if (cp.service_principal !== callerPrincipal) {
        await client.query('ROLLBACK');
        const errBody = InternalRevocationAckErrorSchema.parse({
          success: false,
          code: 'UNAUTHORIZED_CONSUMER',
          message: 'Caller principal is not authorized for this consumer checkpoint.',
        });
        ctx.logStep('revocation_ack', performance.now() - started, 'UNAUTHORIZED_CONSUMER', 'rejected');
        return jsonResponse(errBody, 403);
      }

      if (cp.status === 'RETIRED') {
        await client.query('ROLLBACK');
        const errBody = InternalRevocationAckErrorSchema.parse({
          success: false,
          code: 'CONSUMER_RETIRED',
          message: 'Consumer checkpoint is retired.',
        });
        ctx.logStep('revocation_ack', performance.now() - started, 'CONSUMER_RETIRED', 'rejected');
        return jsonResponse(errBody, 409);
      }

      if (parsedReq.data.ackedContiguousSeq > committedLastSeq) {
        await client.query('ROLLBACK');
        const errBody = InternalRevocationAckErrorSchema.parse({
          success: false,
          code: 'ACK_SEQ_AHEAD_OF_SOURCE',
          message: 'Acknowledged sequence exceeds authoritative watermark.',
        });
        ctx.logStep('revocation_ack', performance.now() - started, 'ACK_SEQ_AHEAD_OF_SOURCE', 'rejected');
        return jsonResponse(errBody, 409);
      }

      const updRes = await client.query<{
        last_acked_contiguous_seq: string | number;
      }>(
        `UPDATE "identity_revocation_consumer_checkpoints"
            SET "last_acked_contiguous_seq" = GREATEST("last_acked_contiguous_seq", $2),
                "last_acked_at" = $3::timestamptz
          WHERE "consumer_id" = $1
          RETURNING "last_acked_contiguous_seq"`,
        [cp.consumer_id, parsedReq.data.ackedContiguousSeq, serverTimeDate]
      );

      await client.query('COMMIT');

      const resp = InternalRevocationAckResponseSchema.parse({
        consumerId: cp.consumer_id,
        servicePrincipal: cp.service_principal,
        consumerStatus: 'ACTIVE',
        lastAckedContiguousSeq: Number(updRes.rows[0]!.last_acked_contiguous_seq),
        earliestRetainedSeq,
        committedLastSeq,
        serverTime: serverTimeDate.toISOString(),
      });
      ctx.logStep('revocation_ack', performance.now() - started, 'OK', 'ok');
      return jsonResponse(resp, 200);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('revocation_ack', performance.now() - started, 'SERVICE_UNAVAILABLE', 'error');
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to record ACK.' }, 503);
    } finally {
      client.release();
    }
  };

  return { watermark, since, ack };
}

/**
 * R5: Inserts `REVOCATION_STREAM_HEARTBEAT` (`revocation_seq = NULL`, `sourceEmittedAt = clock_timestamp()`),
 * NEVER mutating `identity_revocation_watermarks.last_seq`.
 */
export async function emitRevocationStreamHeartbeat(input: {
  pool: pg.Pool;
  now?: () => Date;
}) {
  const { pool, now } = input;
  const resolvedNow = now ? now() : undefined;
  const baseMs = resolvedNow?.getTime();
  const outboxId = generateUUIDv7(baseMs);
  const eventId = generateUUIDv7(baseMs);
  const heartbeatId = generateUUIDv7(baseMs);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wmRes = await client.query<{
      last_seq: string | number;
      earliest_retained_seq: string | number;
      emitted_at: Date | string;
    }>(
      `SELECT "last_seq",
              "earliest_retained_seq",
              ${resolvedNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "emitted_at"
         FROM "identity_revocation_watermarks"
        WHERE "scope" = 'SESSION_REVOCATION'
        LIMIT 1`,
      resolvedNow ? [resolvedNow] : []
    );
    const wm = wmRes.rows[0];
    if (!wm) {
      throw new Error('SESSION_REVOCATION watermark row missing.');
    }

    const emittedIso = toIso(wm.emitted_at);
    const payload = RevocationStreamHeartbeatEventSchema.parse({
      eventId,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId,
        sourceEmittedAt: emittedIso,
        latestRevocationSeq: Number(wm.last_seq),
        earliestRetainedSeq: Number(wm.earliest_retained_seq),
      },
    });

    await client.query(
      `INSERT INTO "outbox_events" (
         "id",
         "aggregate_type",
         "aggregate_id",
         "event_type",
         "payload",
         "revocation_seq",
         "status",
         "created_at"
       ) VALUES (
         $1, 'revocation', $2, 'REVOCATION_STREAM_HEARTBEAT', $3::jsonb, NULL, 'PENDING', $4::timestamptz
       )`,
      [outboxId, heartbeatId, JSON.stringify(payload), emittedIso]
    );

    await client.query('COMMIT');
    return { outboxId, event: payload };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * N4 / R5: Prefix pruning of acked `revocation_seq IS NOT NULL` outbox events past min retention age.
 * Locks Layer 10 `watermarks FOR UPDATE -> checkpoints WHERE status='ACTIVE' FOR SHARE`.
 */
export type RevocationOutboxDescriptor =
  | {
      readonly kind: 'USER_SESSIONS_REVOKED';
      readonly userId: string;
      readonly reason: 'PASSWORD_RESET' | 'PASSWORD_CHANGED' | 'SECURITY_LOCK';
      readonly revokedBeforeEpoch: number;
    }
  | {
      readonly kind: 'SESSION_SID_REVOKED';
      readonly userId: string;
      readonly sessionId: string;
      readonly reason: 'LOGOUT_CURRENT' | 'EMAIL_CHANGE' | 'ADMIN_SESSION_REVOKE';
      readonly retainUntil: Date;
    };

/**
 * Layer 10 helper: atomically allocates contiguous revocation_seq numbers inside an open PostgreSQL TX,
 * updates identity_revocation_watermarks, and writes Debezium-routed outbox_events rows.
 */
export async function emitRevocationEventsInTx(
  client: pg.PoolClient,
  input: {
    txNow: Date;
    events: readonly RevocationOutboxDescriptor[];
  }
): Promise<number[]> {
  if (input.events.length === 0) return [];

  await client.query(
    `INSERT INTO "identity_revocation_watermarks" ("scope", "last_seq", "earliest_retained_seq", "updated_at")
     VALUES ('SESSION_REVOCATION', 0, 1, $1::timestamptz)
     ON CONFLICT ("scope") DO NOTHING`,
    [input.txNow]
  );

  const wmRes = await client.query<{ last_seq: string | number }>(
    `SELECT "last_seq"
       FROM "identity_revocation_watermarks"
      WHERE "scope" = 'SESSION_REVOCATION'
      FOR UPDATE`
  );
  let seq = Number(wmRes.rows[0]?.last_seq ?? 0);
  const allocatedSeqs: number[] = [];
  const txNowIso = input.txNow.toISOString();

  for (const desc of input.events) {
    seq += 1;
    allocatedSeqs.push(seq);
    const eventId = generateUUIDv7(input.txNow.getTime());
    const payload =
      desc.kind === 'USER_SESSIONS_REVOKED'
        ? IdentityRevocationStreamEventSchema.parse({
            eventId,
            eventType: 'USER_SESSIONS_REVOKED',
            eventVersion: 'v1',
            timestamp: txNowIso,
            data: {
              userId: desc.userId,
              reason: desc.reason,
              revokedBeforeEpoch: desc.revokedBeforeEpoch,
              revocationSeq: seq,
              sourceRecordedAt: txNowIso,
            },
          })
        : IdentityRevocationStreamEventSchema.parse({
            eventId,
            eventType: 'SESSION_SID_REVOKED',
            eventVersion: 'v1',
            timestamp: txNowIso,
            data: {
              userId: desc.userId,
              sessionId: desc.sessionId,
              reason: desc.reason,
              revocationSeq: seq,
              sourceRecordedAt: txNowIso,
              retainUntil: desc.retainUntil.toISOString(),
            },
          });

    await client.query(
      `INSERT INTO "outbox_events" (
         "id", "aggregate_type", "aggregate_id", "aggregate_sequence_number", "event_type", "payload", "revocation_seq", "topic", "status", "created_at"
       )
       VALUES ($1, 'revocation', $2, $3, $4, $5::jsonb, $3, 'USER_SESSION_REVOCATION', 'PENDING', $6::timestamptz)`,
      [
        eventId,
        desc.kind === 'USER_SESSIONS_REVOKED' ? desc.userId : desc.sessionId,
        seq,
        payload.eventType,
        JSON.stringify(payload),
        input.txNow,
      ]
    );
  }

  await client.query(
    `UPDATE "identity_revocation_watermarks"
        SET "last_seq" = $1,
            "updated_at" = $2::timestamptz
      WHERE "scope" = 'SESSION_REVOCATION'`,
    [seq, input.txNow]
  );

  return allocatedSeqs;
}

export async function pruneAckedRevocationOutboxEvents(input: {
  pool: pg.Pool;
  now?: () => Date;
  minOutboxRetentionMs?: number;
}): Promise<{ prunedCount: number; earliestRetainedSeq: number }> {
  const { pool, now, minOutboxRetentionMs = 24 * 60 * 60 * 1000 } = input;
  const resolvedNow = now ? now() : undefined;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wmRes = await client.query<{
      last_seq: string | number;
      earliest_retained_seq: string | number;
      current_now: Date;
    }>(
      `SELECT "last_seq",
              "earliest_retained_seq",
              ${resolvedNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "current_now"
         FROM "identity_revocation_watermarks"
        WHERE "scope" = 'SESSION_REVOCATION'
        FOR UPDATE`,
      resolvedNow ? [resolvedNow] : []
    );
    const wm = wmRes.rows[0];
    if (!wm) {
      await client.query('ROLLBACK');
      return { prunedCount: 0, earliestRetainedSeq: 1 };
    }

    const earliest = Number(wm.earliest_retained_seq);
    const activeCp = await client.query<{ last_acked_contiguous_seq: string | number }>(
      `SELECT "last_acked_contiguous_seq"
         FROM "identity_revocation_consumer_checkpoints"
        WHERE "status" = 'ACTIVE'
        FOR SHARE`
    );
    if (activeCp.rows.length === 0) {
      await client.query('COMMIT');
      return { prunedCount: 0, earliestRetainedSeq: earliest };
    }

    const minAcked = Math.min(...activeCp.rows.map((r) => Number(r.last_acked_contiguous_seq)));
    if (minAcked < earliest) {
      await client.query('COMMIT');
      return { prunedCount: 0, earliestRetainedSeq: earliest };
    }

    const cutoff = new Date(wm.current_now.getTime() - minOutboxRetentionMs);
    const candidates = await client.query<{
      revocation_seq: string | number;
      created_at: Date;
    }>(
      `SELECT "revocation_seq", "created_at"
         FROM "outbox_events"
        WHERE "aggregate_type" = 'revocation'
          AND "revocation_seq" IS NOT NULL
          AND "revocation_seq" BETWEEN $1 AND $2
        ORDER BY "revocation_seq" ASC`,
      [earliest, minAcked]
    );

    let pEligible = earliest - 1;
    for (const row of candidates.rows) {
      const seq = Number(row.revocation_seq);
      if (seq !== pEligible + 1) break;
      if (row.created_at > cutoff) break;
      pEligible = seq;
    }

    if (pEligible < earliest) {
      await client.query('COMMIT');
      return { prunedCount: 0, earliestRetainedSeq: earliest };
    }

    const del = await client.query<{ id: string }>(
      `DELETE FROM "outbox_events"
        WHERE "aggregate_type" = 'revocation'
          AND "revocation_seq" IS NOT NULL
          AND "revocation_seq" BETWEEN $1 AND $2
        RETURNING "id"`,
      [earliest, pEligible]
    );

    const nextEarliest = pEligible + 1;
    await client.query(
      `UPDATE "identity_revocation_watermarks"
          SET "earliest_retained_seq" = $1,
              "updated_at" = $2::timestamptz
        WHERE "scope" = 'SESSION_REVOCATION'`,
      [nextEarliest, wm.current_now]
    );

    await client.query('COMMIT');
    return { prunedCount: del.rows.length, earliestRetainedSeq: nextEarliest };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Starts the periodic background heartbeat loop so CDC consumers detect stream liveness even when no revocations occur.
 */
export function startRevocationHeartbeatLoop(input: {
  pool: pg.Pool;
  intervalMs?: number;
  minIntervalMs?: number;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): { stop: () => Promise<void> } {
  const { pool, intervalMs = 15_000, minIntervalMs = 5_000, now, onLog } = input;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    const promise = emitRevocationStreamHeartbeat({ pool, now })
      .then(() => undefined)
      .catch(() => {
        onLog?.({
          component: 'revocations-heartbeat',
          step: 'emit_heartbeat',
          outcome: 'error',
          code: 'REVOCATION_HEARTBEAT_ERROR',
        });
      })
      .finally(() => {
        if (inFlight === promise) {
          inFlight = null;
        }
      });
    inFlight = promise;
  }, Math.max(minIntervalMs, intervalMs));
  timer.unref?.();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },
  };
}
