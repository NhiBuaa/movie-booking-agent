import type pg from 'pg';

export interface ForwardableAuditEvent {
  id: string;
  correlationId: string;
  actorType: string;
  actorIdHmac: string | null;
  action: string;
  targetUserId: string | null;
  outcome: string;
  reasonCode: string;
  originalOccurredAt: string;
  retentionExpiresAt: string;
  forwardAttempts: number;
}

export interface AuditCollectorTransport {
  /**
   * Sends a durable batch of non-expired source audit events keeping stable event IDs,
   * `originalOccurredAt`, and `retentionExpiresAt`. Resolves ONLY after collector ACK.
   */
  sendBatch(events: ForwardableAuditEvent[]): Promise<void>;
}

export interface RelayAuditResult {
  attemptedCount: number;
  forwardedCount: number;
  failedCount: number;
  skippedExpiredCount: number;
}

export interface PurgeRetentionResult {
  purgedAuditCount: number;
  purgedClaimCheckCount: number;
}

/**
 * Durable NFR-SEC-02 audit relay (`#9`):
 * - Forwards ONLY non-expired events (`retention_expires_at > now`) keeping stable ID & original timestamps.
 * - Marks `FORWARDED` strictly AFTER collector ACK.
 * - Keeps failed records in `FAILED` for subsequent durable retry without resetting the 30-day retention clock.
 */
export async function relayPendingAuditEvents(input: {
  pool: pg.Pool;
  transport: AuditCollectorTransport;
  now?: () => Date;
  batchSize?: number;
}): Promise<RelayAuditResult> {
  const { pool, transport, now, batchSize = 50 } = input;
  const resolveNow = now ? now() : undefined;

  const client = await pool.connect();
  let rows: Array<{
    id: string;
    correlation_id: string;
    actor_type: string;
    actor_id_hmac: string | null;
    action: string;
    target_user_id: string | null;
    outcome: string;
    reason_code: string;
    original_occurred_at: Date;
    retention_expires_at: Date;
    forward_attempts: number;
  }> = [];

  try {
    await client.query('BEGIN');
    const timeRes = await client.query<{ effective_now: Date; expired_pending: string }>(
      `SELECT ${resolveNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "effective_now",
              (SELECT count(*)::text FROM "audit_outbox_events"
                WHERE "delivery_status" IN ('PENDING', 'FAILED')
                  AND "retention_expires_at" <= ${resolveNow ? '$1::timestamptz' : 'clock_timestamp()'}) AS "expired_pending"`,
      resolveNow ? [resolveNow] : []
    );
    const effectiveNow = timeRes.rows[0]!.effective_now;
    let skippedExpiredCount = Number.parseInt(timeRes.rows[0]!.expired_pending, 10) || 0;

    const selected = await client.query<{
      id: string;
      correlation_id: string;
      actor_type: string;
      actor_id_hmac: string | null;
      action: string;
      target_user_id: string | null;
      outcome: string;
      reason_code: string;
      original_occurred_at: Date;
      retention_expires_at: Date;
      forward_attempts: number;
    }>(
      `SELECT "id",
              "correlation_id",
              "actor_type",
              "actor_id_hmac",
              "action",
              "target_user_id",
              "outcome",
              "reason_code",
              "original_occurred_at",
              "retention_expires_at",
              "forward_attempts"
         FROM "audit_outbox_events"
        WHERE "delivery_status" IN ('PENDING', 'FAILED')
          AND "retention_expires_at" > $1
        ORDER BY "original_occurred_at" ASC, "id" ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [effectiveNow, batchSize]
    );

    if (selected.rows.length > 0) {
      const sendTime = now?.() ?? (await client.query<{ now: Date }>(
        'SELECT clock_timestamp() AS "now"'
      )).rows[0]!.now;
      rows = selected.rows.filter((row) => row.retention_expires_at > sendTime);
      skippedExpiredCount += selected.rows.length - rows.length;
    }
    if (rows.length === 0) {
      await client.query('COMMIT');
      return { attemptedCount: 0, forwardedCount: 0, failedCount: 0, skippedExpiredCount };
    }

    const batchPayload: ForwardableAuditEvent[] = rows.map((row) => ({
      id: row.id,
      correlationId: row.correlation_id,
      actorType: row.actor_type,
      actorIdHmac: row.actor_id_hmac,
      action: row.action,
      targetUserId: row.target_user_id,
      outcome: row.outcome,
      reasonCode: row.reason_code,
      originalOccurredAt: new Date(row.original_occurred_at).toISOString(),
      retentionExpiresAt: new Date(row.retention_expires_at).toISOString(),
      forwardAttempts: row.forward_attempts,
    }));
    const ids = rows.map(({ id }) => id);

    try {
      await transport.sendBatch(batchPayload);
    } catch {
      await client.query(
        `UPDATE "audit_outbox_events"
            SET "delivery_status" = 'FAILED',
                "forward_attempts" = "forward_attempts" + 1,
                "last_forward_error" = 'COLLECTOR_UNAVAILABLE'
          WHERE "id" = ANY($1::uuid[])
            AND "retention_expires_at" > COALESCE($2::timestamptz, clock_timestamp())`,
        [ids, now?.() ?? null]
      );
      await client.query('COMMIT');
      return {
        attemptedCount: rows.length,
        forwardedCount: 0,
        failedCount: rows.length,
        skippedExpiredCount,
      };
    }

    const upd = await client.query<{ id: string }>(
      `WITH ack AS MATERIALIZED (SELECT COALESCE($2::timestamptz, clock_timestamp()) AS received_at)
       UPDATE "audit_outbox_events"
          SET "delivery_status" = 'FORWARDED',
              "forward_attempts" = "forward_attempts" + 1,
              "forwarded_at" = ack.received_at,
              "last_forward_error" = NULL
         FROM ack
        WHERE "id" = ANY($1::uuid[])
          AND "retention_expires_at" > ack.received_at
        RETURNING "id"`,
      [ids, now?.() ?? null]
    );
    await client.query('COMMIT');
    return {
      attemptedCount: rows.length,
      forwardedCount: upd.rows.length,
      failedCount: rows.length - upd.rows.length,
      skippedExpiredCount,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Purges expired audit records past their original 30-day NFR retention (`retention_expires_at <= now`)
 * and expired/terminal encrypted Claim Check ciphertexts (`#9`) without affecting active challenges or attempt locks.
 */
export async function purgeExpiredAuditAndClaimChecks(input: {
  pool: pg.Pool;
  now?: () => Date;
  terminalClaimGraceMs?: number;
}): Promise<PurgeRetentionResult> {
  const { pool, now, terminalClaimGraceMs = 5 * 60 * 1000 } = input;
  const effectiveNow = now ? now() : undefined;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const timeRes = await client.query<{ effective_now: Date }>(
      `SELECT ${effectiveNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "effective_now"`,
      effectiveNow ? [effectiveNow] : []
    );
    const currentNow = timeRes.rows[0]!.effective_now;
    const graceCutoff = new Date(currentNow.getTime() - terminalClaimGraceMs);

    const purgedAudit = await client.query<{ id: string }>(
      `DELETE FROM "audit_outbox_events"
        WHERE "retention_expires_at" <= $1
        RETURNING "id"`,
      [currentNow]
    );

    const purgedClaims = await client.query<{ claim_id: string }>(
      `DELETE FROM "claim_check_payloads" ccp
        USING "email_verification_challenges" evc
        WHERE ccp."challenge_id" = evc."id"
          AND (
            ccp."expires_at" <= $1
            OR evc."expires_at" <= $1
            OR (
              evc."status" IN ('CONSUMED', 'REVOKED', 'SUPERSEDED')
              AND COALESCE(evc."consumed_at", evc."revoked_at", evc."superseded_at", evc."issued_at") <= $2
            )
          )
        RETURNING ccp."claim_id"`,
      [currentNow, graceCutoff]
    );

    await client.query('COMMIT');
    return {
      purgedAuditCount: purgedAudit.rows.length,
      purgedClaimCheckCount: purgedClaims.rows.length,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function createHttpAuditCollectorTransport(endpointUrl: string, timeoutMs = 4000): AuditCollectorTransport {
  const target = endpointUrl.trim();
  return {
    async sendBatch(events) {
      if (events.length === 0) return;
      const res = await fetch(target, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events }),
      });
      if (!res.ok) {
        throw new Error(`AUDIT_COLLECTOR_HTTP_${res.status}`);
      }
    },
  };
}

const MAX_AUDIT_BATCHES_PER_TICK = 5;

export function startAuditMaintenanceLoop(input: {
  pool: pg.Pool;
  transport?: AuditCollectorTransport;
  intervalMs?: number;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): { stop: () => void } {
  const { pool, transport, intervalMs = 60_000, now, onLog } = input;
  let stopped = false;
  let running = false;

  const timer = setInterval(async () => {
    if (stopped || running) return;
    running = true;
    try {
      if (transport) {
        for (let batch = 0; batch < MAX_AUDIT_BATCHES_PER_TICK && !stopped; batch++) {
          const relayRes = await relayPendingAuditEvents({ pool, transport, now });
          if (relayRes.attemptedCount > 0 || relayRes.skippedExpiredCount > 0) {
            onLog?.({
              component: 'audit-relay',
              step: 'relay_batch',
              outcome: relayRes.failedCount > 0 ? 'error' : 'ok',
              code: relayRes.failedCount > 0 ? 'AUDIT_RELAY_PARTIAL_FAIL' : 'AUDIT_RELAY_OK',
            });
          }
          // A collector failure waits for the next maintenance tick before retrying.
          if (relayRes.failedCount > 0 || relayRes.attemptedCount === 0) break;
        }
      }
    } catch {
      onLog?.({
        component: 'audit-relay',
        step: 'relay_batch',
        outcome: 'error',
        code: 'AUDIT_RELAY_ERROR',
      });
    }
    try {
      await purgeExpiredAuditAndClaimChecks({ pool, now });
    } catch {
      onLog?.({
        component: 'audit-relay',
        step: 'purge_retention',
        outcome: 'error',
        code: 'AUDIT_RETENTION_PURGE_ERROR',
      });
    } finally {
      running = false;
    }
  }, Math.max(5_000, intervalMs));

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
