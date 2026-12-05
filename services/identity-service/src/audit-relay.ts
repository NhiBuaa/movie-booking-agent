import crypto from 'node:crypto';
import type pg from 'pg';
import { generateUUIDv7 } from './utils/uuid.ts';

export interface ForwardableAuditEvent {
  id: string;
  correlationId: string;
  actorType: string;
  actorIdHmac: string | null;
  action: string;
  targetUserId: string | null;
  targetType?: string | null;
  targetId?: string | null;
  outcome: string;
  reasonCode: string;
  originalOccurredAt: string;
  retentionExpiresAt: string;
  forwardAttempts: number;
}

export interface AuditCollectorTransport {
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
  expiredCiphertextCount: number;
}

export interface PurgeQuotaLedgersResult {
  purgedRecipientIntentCount: number;
  purgedUserQuotaCount: number;
}

export interface MandatoryAuditInsertInput {
  correlationId: string;
  actorType: 'CUSTOMER' | 'SYSTEM' | 'INTERNAL_SERVICE' | 'GUEST';
  actorUserId?: string | null;
  action: string;
  targetUserId?: string | null;
  targetType?: 'USER' | 'SESSION' | 'EMAIL_CHANGE_REQUEST' | 'VERIFICATION_OTP' | 'MFA_CHALLENGE' | 'CLAIM_CHECK';
  targetId?: string | null;
  outcome: 'SUCCESS' | 'DENIED' | 'ERROR';
  reasonCode: string;
  hmacKey: string;
  occurredAt?: Date;
}

export function hmacAuditActorId(hmacKey: string, userId: string | null | undefined): string | null {
  if (!userId) return null;
  return crypto.createHmac('sha256', hmacKey).update(`audit-actor:${userId}`).digest('hex');
}

/**
 * Mandatory transactional audit writer (`AUD-01` / `AUD-03`):
 * Throws on DB failure so the caller rolls back the authoritative mutation and returns 503.
 */
export async function writeMandatorySourceAuditEvent(
  client: pg.PoolClient,
  input: MandatoryAuditInsertInput
): Promise<string> {
  const occurredAt = input.occurredAt;
  const eventId = generateUUIDv7(occurredAt?.getTime());
  const actorIdHmac = hmacAuditActorId(input.hmacKey, input.actorUserId);

  const timeExpr = occurredAt ? '$11::timestamptz' : 'clock_timestamp()';
  const params: unknown[] = [
    eventId,
    input.correlationId,
    input.actorType,
    actorIdHmac,
    input.action,
    input.targetUserId ?? null,
    input.targetType ?? null,
    input.targetId ?? null,
    input.outcome,
    input.reasonCode,
  ];
  if (occurredAt) {
    params.push(occurredAt);
  }

  await client.query(
    `INSERT INTO "audit_outbox_events" (
       "id",
       "correlation_id",
       "actor_type",
       "actor_id_hmac",
       "action",
       "target_user_id",
       "target_type",
       "target_id",
       "outcome",
       "reason_code",
       "original_occurred_at",
       "retention_expires_at"
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
       ${timeExpr},
       ${timeExpr} + INTERVAL '30 days'
     )`,
    params
  );

  return eventId;
}

/**
 * AUD-03 Branch 3 (`SAVEPOINT audit_denial`):
 * Preserves rejection counters/status inside an already-living TX even if audit insert fails,
 * while bubbling errors if the outer transaction/connection itself failed.
 */
export async function recordDenialAuditWithSavepoint(
  client: pg.PoolClient,
  input: Omit<MandatoryAuditInsertInput, 'outcome'>,
  onEvidenceGap?: (gap: { code: 'audit_denial_evidence_gap'; action: string; reasonCode: string }) => void
): Promise<{ recorded: boolean }> {
  await client.query('SAVEPOINT audit_denial');
  try {
    await writeMandatorySourceAuditEvent(client, { ...input, outcome: 'DENIED' });
    await client.query('RELEASE SAVEPOINT audit_denial');
    return { recorded: true };
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT audit_denial');
    await client.query('RELEASE SAVEPOINT audit_denial');
    onEvidenceGap?.({
      code: 'audit_denial_evidence_gap',
      action: input.action,
      reasonCode: input.reasonCode,
    });
    return { recorded: false };
  }
}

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
    target_type: string | null;
    target_id: string | null;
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

    const selected = await client.query<typeof rows[number]>(
      `SELECT "id",
              "correlation_id",
              "actor_type",
              "actor_id_hmac",
              "action",
              "target_user_id",
              "target_type",
              "target_id",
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
      const sendTime =
        now?.() ?? (await client.query<{ now: Date }>('SELECT clock_timestamp() AS "now"')).rows[0]!.now;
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
      targetType: row.target_type,
      targetId: row.target_id,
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
 * Purges:
 * 1) Audit records past 30-day NFR retention (`retention_expires_at <= now`),
 * 2) Expired/terminal encrypted Claim Check payloads (both A-02 `challenge_id` & A-04 `challenge_id IS NULL` purposes),
 *    wiping `encrypted_payload = NULL` before hard purge after grace.
 */
export async function purgeExpiredAuditAndClaimChecks(input: {
  pool: pg.Pool;
  now?: () => Date;
  terminalClaimGraceMs?: number;
  a04OtpHardDeleteGraceMs?: number;
  a04NoticeHardDeleteGraceMs?: number;
}): Promise<PurgeRetentionResult> {
  const {
    pool,
    now,
    terminalClaimGraceMs = 5 * 60 * 1000,
    a04OtpHardDeleteGraceMs = 60 * 60 * 1000,
    a04NoticeHardDeleteGraceMs = 24 * 60 * 60 * 1000,
  } = input;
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
    const a04OtpDeleteCutoff = new Date(currentNow.getTime() - a04OtpHardDeleteGraceMs);
    const a04NoticeDeleteCutoff = new Date(currentNow.getTime() - a04NoticeHardDeleteGraceMs);

    const purgedAudit = await client.query<{ id: string }>(
      `DELETE FROM "audit_outbox_events"
        WHERE "retention_expires_at" <= $1
        RETURNING "id"`,
      [currentNow]
    );

    // Wipe ciphertext immediately for expired A-04 Claim Checks (OTP or Notice) and closed source entities
    const wipedA04 = await client.query<{ claim_id: string }>(
      `UPDATE "claim_check_payloads" ccp
          SET "status" = 'EXPIRED',
              "encrypted_payload" = NULL,
              "revoked_at" = COALESCE(ccp."revoked_at", $1)
        WHERE ccp."challenge_id" IS NULL
          AND ccp."status" = 'ACTIVE'
          AND (
            ccp."expires_at" <= $1
            OR (
              ccp."purpose" IN ('EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')
              AND EXISTS (
                SELECT 1 FROM "verifications" v
                 WHERE v."id" = ccp."reference_id"
                   AND (v."status" <> 'PENDING' OR v."expires_at" <= $1)
              )
            )
          )
        RETURNING ccp."claim_id"`,
      [currentNow]
    );

    let purgedCount = 0;

    // A-02 compatible branch (only runs when email_verification_challenges table is installed)
    const hasA02Table = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.email_verification_challenges') IS NOT NULL AS "exists"`
    );
    if (hasA02Table.rows[0]?.exists) {
      const purgedA02 = await client.query<{ claim_id: string }>(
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
      purgedCount += purgedA02.rows.length;
    }

    // A-04 cleanup branch for non-A-02 payloads: ensure zero FK blocks from email_change_requests
    const purgedA04Otp = await client.query<{ claim_id: string }>(
      `DELETE FROM "claim_check_payloads" ccp
        WHERE ccp."challenge_id" IS NULL
          AND ccp."purpose" IN ('EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW', 'PASSWORD_RESET')
          AND ccp."status" IN ('EXPIRED', 'REVOKED')
          AND COALESCE(ccp."revoked_at", ccp."expires_at") <= $1
          AND NOT EXISTS (
            SELECT 1 FROM "email_change_requests" ecr
             WHERE ecr."old_claim_check_id" = ccp."claim_id"
                OR ecr."new_claim_check_id" = ccp."claim_id"
          )
        RETURNING ccp."claim_id"`,
      [a04OtpDeleteCutoff]
    );
    purgedCount += purgedA04Otp.rows.length;

    const purgedA04Notice = await client.query<{ claim_id: string }>(
      `DELETE FROM "claim_check_payloads" ccp
        WHERE ccp."challenge_id" IS NULL
          AND ccp."purpose" = 'EMAIL_CHANGE_CONFIRMED_NOTICE'
          AND (ccp."status" IN ('EXPIRED', 'REVOKED') OR ccp."expires_at" <= $1)
          AND COALESCE(ccp."revoked_at", ccp."expires_at") <= $1
          AND NOT EXISTS (
            SELECT 1 FROM "email_change_requests" ecr
             WHERE ecr."notice_claim_check_id" = ccp."claim_id"
          )
        RETURNING ccp."claim_id"`,
      [a04NoticeDeleteCutoff]
    );
    purgedCount += purgedA04Notice.rows.length;

    await client.query('COMMIT');
    return {
      purgedAuditCount: purgedAudit.rows.length,
      purgedClaimCheckCount: purgedCount,
      expiredCiphertextCount: wipedA04.rows.length,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * R5: Standalone heartbeat cleanup (> 1h, revocation_seq IS NULL) that NEVER touches unacked revocation events.
 */
export async function purgeExpiredRevocationHeartbeats(input: {
  pool: pg.Pool;
  now?: () => Date;
  maxHeartbeatAgeMs?: number;
}): Promise<number> {
  const { pool, now, maxHeartbeatAgeMs = 60 * 60 * 1000 } = input;
  const currentNow = now ? now() : new Date();
  const cutoff = new Date(currentNow.getTime() - maxHeartbeatAgeMs);

  const res = await pool.query<{ id: string }>(
    `DELETE FROM "outbox_events"
      WHERE "aggregate_type" = 'revocation'
        AND "event_type" = 'REVOCATION_STREAM_HEARTBEAT'
        AND "revocation_seq" IS NULL
        AND "created_at" <= $1
      RETURNING "id"`,
    [cutoff]
  );
  return res.rows.length;
}

/**
 * AN-07 & N5: Batched SKIP LOCKED cleanup of PostgreSQL email-change quota ledgers (>= 24h retention),
 * explicitly refusing to delete any row younger than the 15-minute quota window.
 */
export async function purgeExpiredQuotaLedgersBatch(input: {
  pool: pg.Pool;
  now?: () => Date;
  batchSize?: number;
}): Promise<PurgeQuotaLedgersResult> {
  const { pool, now, batchSize = 200 } = input;
  const effectiveNow = now ? now() : undefined;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const timeRes = await client.query<{ effective_now: Date }>(
      `SELECT ${effectiveNow ? '$1::timestamptz' : 'clock_timestamp()'} AS "effective_now"`,
      effectiveNow ? [effectiveNow] : []
    );
    const currentNow = timeRes.rows[0]!.effective_now;
    const minWindowCutoff = new Date(currentNow.getTime() - 15 * 60 * 1000);

    const purgedRecip = await client.query<{ id: string }>(
      `WITH doomed AS (
         SELECT "id"
           FROM "email_change_recipient_intent_ledger"
          WHERE "retention_expires_at" <= $1
            AND "issued_at" <= $2
          ORDER BY "retention_expires_at" ASC, "id" ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM "email_change_recipient_intent_ledger" l
        USING doomed
        WHERE l."id" = doomed."id"
        RETURNING l."id"`,
      [currentNow, minWindowCutoff, batchSize]
    );

    const purgedUser = await client.query<{ id: string }>(
      `WITH doomed AS (
         SELECT "id"
           FROM "email_change_user_quota_ledger"
          WHERE "retention_expires_at" <= $1
            AND "issued_at" <= $2
          ORDER BY "retention_expires_at" ASC, "id" ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM "email_change_user_quota_ledger" l
        USING doomed
        WHERE l."id" = doomed."id"
        RETURNING l."id"`,
      [currentNow, minWindowCutoff, batchSize]
    );

    await client.query('COMMIT');
    return {
      purgedRecipientIntentCount: purgedRecip.rows.length,
      purgedUserQuotaCount: purgedUser.rows.length,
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

export async function runAuditMaintenanceCycle(input: {
  pool: pg.Pool;
  transport?: AuditCollectorTransport;
  a04OtpHardDeleteGraceMs?: number;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
  shouldStop?: () => boolean;
}): Promise<void> {
  const { pool, transport, a04OtpHardDeleteGraceMs, now, onLog, shouldStop } = input;
  try {
    if (transport) {
      for (let batch = 0; batch < MAX_AUDIT_BATCHES_PER_TICK && !shouldStop?.(); batch++) {
        const relayRes = await relayPendingAuditEvents({ pool, transport, now });
        if (relayRes.attemptedCount > 0 || relayRes.skippedExpiredCount > 0) {
          onLog?.({
            component: 'audit-relay',
            step: 'relay_batch',
            outcome: relayRes.failedCount > 0 ? 'error' : 'ok',
            code: relayRes.failedCount > 0 ? 'AUDIT_RELAY_PARTIAL_FAIL' : 'AUDIT_RELAY_OK',
          });
        }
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
  if (shouldStop?.()) return;
  try {
    await purgeExpiredAuditAndClaimChecks({ pool, now, a04OtpHardDeleteGraceMs });
    await purgeExpiredRevocationHeartbeats({ pool, now });
    await purgeExpiredQuotaLedgersBatch({ pool, now });
  } catch {
    onLog?.({
      component: 'audit-relay',
      step: 'purge_retention',
      outcome: 'error',
      code: 'AUDIT_RETENTION_PURGE_ERROR',
    });
  }
}

export function startAuditMaintenanceLoop(input: {
  pool: pg.Pool;
  transport?: AuditCollectorTransport;
  a04OtpHardDeleteGraceMs?: number;
  intervalMs?: number;
  minIntervalMs?: number;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): { stop: () => Promise<void> } {
  const { pool, transport, a04OtpHardDeleteGraceMs, intervalMs = 60_000, minIntervalMs = 5_000, now, onLog } = input;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (stopped || inFlight) return inFlight ?? Promise.resolve();
    const promise = runAuditMaintenanceCycle({
      pool,
      transport,
      a04OtpHardDeleteGraceMs,
      now,
      onLog,
      shouldStop: () => stopped,
    }).finally(() => {
      if (inFlight === promise) {
        inFlight = null;
      }
    });
    inFlight = promise;
    return promise;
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
