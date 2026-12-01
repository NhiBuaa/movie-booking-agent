import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { ClaimCheckClient } from './claim-check-client.ts';
import type { EmailProvider } from './providers/resend-client.ts';
import { dispatchPendingOperationalAlerts, enqueueOperationalAlert, type OperationalAlertSender } from './alert-relay.ts';
import { safeNotificationErrorCode } from './error-codes.ts';
import { isResendWebhookEventType, nextWebhookDispatchStatus, webhookBounceErrorCode } from './webhook-status.ts';

export { createHttpAlertWebhookSender, dispatchPendingOperationalAlerts } from './alert-relay.ts';

export interface ClaimedDispatchIntentRow {
  id: string;
  claim_id: string;
  source_event_id: string;
  purpose: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  lease_token: string;
  lease_expires_at: Date;
  expires_at: Date;
}

export interface ProcessDispatchOutcome {
  processed: boolean;
  intentId?: string;
  claimId?: string;
  outcome?: 'SENT' | 'CANCELLED' | 'FAILED_RETRYABLE' | 'EXHAUSTED' | 'LEASE_LOST';
}

export interface NotificationWorkerDeps {
  pool: pg.Pool;
  claimCheckClient: ClaimCheckClient;
  emailProvider: EmailProvider;
  leaseSeconds?: number;
  safetyMarginMs?: number;
  now?: () => Date;
  alertSender?: OperationalAlertSender;
  onLog?: (entry: Record<string, unknown>) => void;
}

const DEFAULT_SAFETY_MARGIN_MS = 1_000;

function computeBackoffSeconds(attemptNumber: number): number {
  return Math.min(300, 5 * 2 ** Math.max(0, attemptNumber - 1));
}

async function resolveDbNow(client: pg.PoolClient, injectedNow?: () => Date): Promise<Date> {
  if (injectedNow) {
    return injectedNow();
  }
  const res = await client.query<{ now: Date }>('SELECT clock_timestamp() AS "now"');
  return new Date(res.rows[0]!.now);
}

function getLogicalNow(startedWallMs: number, claimedNow: Date, injectedNow?: () => Date): Date {
  const wallElapsed = Math.max(0, performance.now() - startedWallMs);
  const monotonicFloor = claimedNow.getTime() + wallElapsed;
  if (injectedNow) {
    return new Date(Math.max(monotonicFloor, injectedNow().getTime()));
  }
  return new Date(Math.max(monotonicFloor, Date.now()));
}

async function recordFailureOutcome(input: {
  pool: pg.Pool;
  intent: ClaimedDispatchIntentRow;
  errorCode: string;
  retryable: boolean;
  outcomeUnknown?: boolean;
  providerStatusCode?: number;
  currentNow: Date;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): Promise<'FAILED_RETRYABLE' | 'EXHAUSTED' | 'LEASE_LOST'> {
  const {
    pool,
    intent,
    retryable,
    outcomeUnknown = false,
    providerStatusCode,
    currentNow,
    now,
    onLog,
  } = input;

  const errorCode = safeNotificationErrorCode(input.errorCode);
  const exhausted = !retryable || intent.attempt_count >= intent.max_attempts;
  const nextStatus = exhausted ? 'EXHAUSTED' : 'FAILED_RETRYABLE';
  const attemptStatus = outcomeUnknown
    ? 'UNKNOWN_OUTCOME'
    : exhausted
      ? 'TERMINAL_ERROR'
      : 'RETRYABLE_ERROR';
  const nextRetryAt = exhausted
    ? currentNow
    : new Date(currentNow.getTime() + computeBackoffSeconds(intent.attempt_count) * 1000);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE "email_dispatch_intents"
          SET "status" = $3,
              "lease_token" = NULL,
              "lease_expires_at" = NULL,
              "next_retry_at" = $4,
              "last_error_code" = $5,
              "updated_at" = $6
        WHERE "id" = $1
          AND "lease_token" = $2
          AND "status" = 'SENDING'
          AND "lease_expires_at" > COALESCE($7::timestamptz, clock_timestamp())`,
      [intent.id, intent.lease_token, nextStatus, nextRetryAt, errorCode, currentNow, now ? currentNow : null]
    );

    if ((updated.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return 'LEASE_LOST';
    }

    await client.query(
      `UPDATE "email_delivery_attempts"
          SET "status" = $3,
              "provider_status_code" = $4,
              "error_code" = $5,
              "attempted_at" = $6
        WHERE "intent_id" = $1
          AND "attempt_number" = $2`,
      [
        intent.id,
        intent.attempt_count,
        attemptStatus,
        providerStatusCode ?? null,
        errorCode,
        currentNow,
      ]
    );

    if (exhausted) {
      await enqueueOperationalAlert(client, {
        intentId: intent.id,
        alertType: 'DISPATCH_EXHAUSTED',
        errorCode,
        createdAt: currentNow,
      });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  onLog?.({
    level: exhausted ? 'error' : 'warn',
    component: 'notification-worker',
    event: exhausted ? 'DISPATCH_EXHAUSTED' : 'DISPATCH_RETRY_SCHEDULED',
    intentId: intent.id,
    claimId: intent.claim_id,
    attemptNumber: intent.attempt_count,
    errorCode,
    outcomeUnknown,
  });

  return nextStatus;
}

async function recordCancelOutcome(input: {
  pool: pg.Pool;
  intent: ClaimedDispatchIntentRow;
  reasonCode: string;
  currentNow: Date;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): Promise<'CANCELLED' | 'LEASE_LOST'> {
  const { pool, intent, currentNow, now, onLog } = input;
  const reasonCode = safeNotificationErrorCode(input.reasonCode);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE "email_dispatch_intents"
          SET "status" = 'CANCELLED',
              "lease_token" = NULL,
              "lease_expires_at" = NULL,
              "last_error_code" = $3,
              "updated_at" = $4
        WHERE "id" = $1
          AND "lease_token" = $2
          AND "status" = 'SENDING'
          AND "lease_expires_at" > COALESCE($5::timestamptz, clock_timestamp())`,
      [intent.id, intent.lease_token, reasonCode, currentNow, now ? currentNow : null]
    );
    if ((updated.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return 'LEASE_LOST';
    }

    await client.query(
      `UPDATE "email_delivery_attempts"
          SET "status" = 'CANCELLED',
              "error_code" = $3,
              "attempted_at" = $4
        WHERE "intent_id" = $1
          AND "attempt_number" = $2`,
      [intent.id, intent.attempt_count, reasonCode, currentNow]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  onLog?.({
    level: 'info',
    component: 'notification-worker',
    event: 'DISPATCH_CANCELLED_BY_IDENTITY',
    intentId: intent.id,
    claimId: intent.claim_id,
    reasonCode,
  });

  return 'CANCELLED';
}

/**
 * Claims at most one due notification dispatch intent inside an atomic TX (`#8`, `#16`):
 * - Recovers stale `SENDING` leases (`attempt_count >= max_attempts` transitions directly to `EXHAUSTED` + alert without exceeding `max_attempts`).
 * - Inserts `'CLAIMED'` attempt row atomically with `attempt_count + 1` (preserving the persisted provider key across retries).
 * - Enforces OTP TTL & lease deadlines before AND during Claim Check + Resend with `AbortSignal`.
 * - Serializes webhook arrival & worker `SENT` CAS under `pg_advisory_xact_lock('prov:' || providerMessageId)` (`#6`).
 */
export async function processNextDispatchIntent(
  deps: NotificationWorkerDeps
): Promise<ProcessDispatchOutcome> {
  const {
    pool,
    claimCheckClient,
    emailProvider,
    leaseSeconds = 30,
    safetyMarginMs = DEFAULT_SAFETY_MARGIN_MS,
    now,
    onLog,
  } = deps;
  const startedWallMs = performance.now();
  const newLeaseToken = randomUUID();

  let claimNow: Date;
  let intent: ClaimedDispatchIntentRow | undefined;
  let idempotencyKey = '';
  let resendCorrelationEnabled = false;
  let earlyExitOutcome: ProcessDispatchOutcome | undefined;

  const claimClient = await pool.connect();
  try {
    await claimClient.query('BEGIN');
    claimNow = await resolveDbNow(claimClient, now);
    const leaseExpiresAt = new Date(claimNow.getTime() + leaseSeconds * 1000);

    // 1) Recover stale expired leases without exceeding max_attempts (`#16`)
    const staleRes = await claimClient.query<{
      id: string;
      attempt_count: number;
      max_attempts: number;
      expires_at: Date;
      last_error_code: string | null;
    }>(
      `SELECT "id", "attempt_count", "max_attempts", "expires_at", "last_error_code"
         FROM "email_dispatch_intents"
        WHERE "status" = 'SENDING'
          AND "lease_expires_at" IS NOT NULL
          AND "lease_expires_at" < $1
        ORDER BY "lease_expires_at" ASC
        LIMIT 10
        FOR UPDATE SKIP LOCKED`,
      [claimNow]
    );

    for (const stale of staleRes.rows) {
      await claimClient.query(
        `UPDATE "email_delivery_attempts"
            SET "status" = 'UNKNOWN_OUTCOME',
                "error_code" = COALESCE("error_code", 'LEASE_EXPIRED_STALE')
          WHERE "intent_id" = $1
            AND "attempt_number" = $2
            AND "status" = 'CLAIMED'`,
        [stale.id, stale.attempt_count]
      );

      // A stale final attempt may already have reached the provider, even after the challenge expires.
      if (stale.attempt_count >= stale.max_attempts) {
        const errCode = safeNotificationErrorCode(stale.last_error_code ?? 'LEASE_EXPIRED_MAX_ATTEMPTS');
        await claimClient.query(
          `UPDATE "email_dispatch_intents"
              SET "status" = 'EXHAUSTED',
                  "lease_token" = NULL,
                  "lease_expires_at" = NULL,
                  "last_error_code" = $2,
                  "updated_at" = $3
            WHERE "id" = $1`,
          [stale.id, errCode, claimNow]
        );
        await enqueueOperationalAlert(claimClient, {
          intentId: stale.id,
          alertType: 'DISPATCH_EXHAUSTED',
          errorCode: errCode,
          createdAt: claimNow,
        });
      } else if (new Date(stale.expires_at).getTime() <= claimNow.getTime()) {
        await claimClient.query(
          `UPDATE "email_dispatch_intents"
              SET "status" = 'CANCELLED',
                  "lease_token" = NULL,
                  "lease_expires_at" = NULL,
                  "last_error_code" = 'CHALLENGE_EXPIRED',
                  "updated_at" = $2
            WHERE "id" = $1`,
          [stale.id, claimNow]
        );
      } else {
        await claimClient.query(
          `UPDATE "email_dispatch_intents"
              SET "status" = 'FAILED_RETRYABLE',
                  "lease_token" = NULL,
                  "lease_expires_at" = NULL,
                  "next_retry_at" = $2,
                  "last_error_code" = COALESCE("last_error_code", 'LEASE_EXPIRED_STALE'),
                  "updated_at" = $2
            WHERE "id" = $1`,
          [stale.id, claimNow]
        );
      }
    }

    // 2) Select next due row (`PENDING` or `FAILED_RETRYABLE`)
    const dueRes = await claimClient.query<ClaimedDispatchIntentRow>(
      `SELECT "id", "claim_id", "source_event_id", "purpose", "status", "attempt_count", "max_attempts", "lease_token", "lease_expires_at", "expires_at"
         FROM "email_dispatch_intents"
        WHERE "status" IN ('PENDING', 'FAILED_RETRYABLE')
          AND "next_retry_at" <= $1
        ORDER BY "next_retry_at" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
      [claimNow]
    );

    const candidate = dueRes.rows[0];
    if (!candidate) {
      await claimClient.query('COMMIT');
      return { processed: false };
    }

    if (new Date(candidate.expires_at).getTime() <= claimNow.getTime()) {
      await claimClient.query(
        `UPDATE "email_dispatch_intents"
            SET "status" = 'CANCELLED',
                "lease_token" = NULL,
                "lease_expires_at" = NULL,
                "last_error_code" = 'CHALLENGE_EXPIRED',
                "updated_at" = $2
          WHERE "id" = $1`,
        [candidate.id, claimNow]
      );
      await claimClient.query('COMMIT');
      return { processed: true, intentId: candidate.id, claimId: candidate.claim_id, outcome: 'CANCELLED' };
    }

    if (candidate.attempt_count >= candidate.max_attempts) {
      const errCode = 'MAX_ATTEMPTS_EXHAUSTED';
      await claimClient.query(
        `UPDATE "email_dispatch_intents"
            SET "status" = 'EXHAUSTED',
                "lease_token" = NULL,
                "lease_expires_at" = NULL,
                "last_error_code" = $2,
                "updated_at" = $3
          WHERE "id" = $1`,
        [candidate.id, errCode, claimNow]
      );
      await enqueueOperationalAlert(claimClient, {
        intentId: candidate.id,
        alertType: 'DISPATCH_EXHAUSTED',
        errorCode: errCode,
        createdAt: claimNow,
      });
      await claimClient.query('COMMIT');
      earlyExitOutcome = { processed: true, intentId: candidate.id, claimId: candidate.claim_id, outcome: 'EXHAUSTED' };
    } else {
      const nextAttemptNumber = candidate.attempt_count + 1;
      const previousAttempt = await claimClient.query<{ idempotency_key: string; resend_correlation_enabled: boolean }>(
        `SELECT "idempotency_key", "resend_correlation_enabled"
           FROM "email_delivery_attempts"
          WHERE "intent_id" = $1
          ORDER BY ("status" IN ('UNKNOWN_OUTCOME', 'CLAIMED')) DESC, "attempt_number" DESC
          LIMIT 1`,
        [candidate.id]
      );
      idempotencyKey = previousAttempt.rows[0]?.idempotency_key ?? `email-verification/${candidate.id}`;
      // Resend rejects an idempotent replay if the original request body had no tag.
      resendCorrelationEnabled = previousAttempt.rows[0]?.resend_correlation_enabled ?? true;

      const updatedClaim = await claimClient.query<ClaimedDispatchIntentRow>(
        `UPDATE "email_dispatch_intents"
            SET "status" = 'SENDING',
                "lease_token" = $2,
                "lease_expires_at" = $3,
                "attempt_count" = $4,
                "updated_at" = $5
          WHERE "id" = $1
          RETURNING "id", "claim_id", "source_event_id", "purpose", "status", "attempt_count", "max_attempts", "lease_token", "lease_expires_at", "expires_at"`,
        [candidate.id, newLeaseToken, leaseExpiresAt, nextAttemptNumber, claimNow]
      );
      intent = updatedClaim.rows[0]!;

      await claimClient.query(
        `INSERT INTO "email_delivery_attempts" (
           "id", "intent_id", "attempt_number", "idempotency_key", "status", "attempted_at", "resend_correlation_enabled"
         ) VALUES ($1, $2, $3, $4, 'CLAIMED', $5, $6)`,
        [randomUUID(), intent.id, intent.attempt_count, idempotencyKey, claimNow, resendCorrelationEnabled]
      );
      await claimClient.query('COMMIT');
    }
  } catch (err) {
    await claimClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    claimClient.release();
  }

  if (earlyExitOutcome) return earlyExitOutcome;

  if (!intent) {
    return { processed: false };
  }

  // Enforce bounded execution budget prior to Claim Check (`#8`)
  const preClaimNow = getLogicalNow(startedWallMs, claimNow, now);
  const preClaimLeaseMs = new Date(intent.lease_expires_at).getTime() - preClaimNow.getTime();
  const preClaimOtpMs = new Date(intent.expires_at).getTime() - preClaimNow.getTime();
  if (preClaimOtpMs <= 0) {
    const cancelOut = await recordCancelOutcome({
      pool,
      intent,
      reasonCode: 'CHALLENGE_EXPIRED',
      currentNow: preClaimNow,
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: cancelOut };
  }
  const preClaimBudgetMs = Math.min(preClaimLeaseMs, preClaimOtpMs) - safetyMarginMs;
  if (preClaimBudgetMs <= 0) {
    const failOut = await recordFailureOutcome({
      pool,
      intent,
      errorCode: 'LEASE_BUDGET_EXCEEDED_BEFORE_CLAIM_CHECK',
      retryable: true,
      currentNow: preClaimNow,
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: failOut };
  }

  const claimAbort = new AbortController();
  const claimAbortTimer = setTimeout(() => claimAbort.abort(), preClaimBudgetMs);
  let resolution: Awaited<ReturnType<ClaimCheckClient['consume']>>;
  try {
    resolution = await claimCheckClient.consume({
      claimId: intent.claim_id,
      attemptNumber: intent.attempt_count,
      signal: claimAbort.signal,
    });
  } finally {
    clearTimeout(claimAbortTimer);
  }

  if (resolution.status === 'CANCEL') {
    const cancelOut = await recordCancelOutcome({
      pool,
      intent,
      reasonCode: resolution.reasonCode,
      currentNow: getLogicalNow(startedWallMs, claimNow, now),
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: cancelOut };
  }

  if (resolution.status === 'RETRYABLE_ERROR') {
    const outcome = await recordFailureOutcome({
      pool,
      intent,
      errorCode: resolution.errorCode,
      retryable: true,
      currentNow: getLogicalNow(startedWallMs, claimNow, now),
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome };
  }

  // Fresh pre-send DB fencing + remaining lease/OTP TTL check right before invoking Resend (`#8`)
  const resolvedClaimExpiry = Date.parse(resolution.expiresAt);
  const effectiveOtpExpiryMs = Number.isFinite(resolvedClaimExpiry)
    ? Math.min(new Date(intent.expires_at).getTime(), resolvedClaimExpiry)
    : new Date(intent.expires_at).getTime();

  const fenceRes = await pool.query<{
    status: string;
    lease_token: string | null;
    lease_expires_at: Date | null;
    expires_at: Date;
    db_now: Date;
  }>(
    `SELECT "status", "lease_token", "lease_expires_at", "expires_at", clock_timestamp() AS "db_now"
       FROM "email_dispatch_intents"
      WHERE "id" = $1`,
    [intent.id]
  );
  const currentRow = fenceRes.rows[0];
  if (!currentRow || currentRow.status !== 'SENDING' || currentRow.lease_token !== intent.lease_token) {
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: 'LEASE_LOST' };
  }

  const logicalNowMs = getLogicalNow(startedWallMs, claimNow, now).getTime();
  const preSendNow = new Date(now ? logicalNowMs : Math.max(logicalNowMs, currentRow.db_now.getTime()));
  const dbLeaseExpiryMs = currentRow.lease_expires_at ? new Date(currentRow.lease_expires_at).getTime() : 0;
  const dbOtpExpiryMs = Math.min(new Date(currentRow.expires_at).getTime(), effectiveOtpExpiryMs);
  if (dbLeaseExpiryMs <= preSendNow.getTime()) {
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: 'LEASE_LOST' };
  }
  if (dbOtpExpiryMs <= preSendNow.getTime()) {
    const cancelOut = await recordCancelOutcome({
      pool,
      intent,
      reasonCode: 'CHALLENGE_EXPIRED',
      currentNow: preSendNow,
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: cancelOut };
  }
  const sendBudgetMs = Math.min(
    dbLeaseExpiryMs - preSendNow.getTime(),
    dbOtpExpiryMs - preSendNow.getTime()
  ) - safetyMarginMs;
  if (sendBudgetMs <= 0) {
    const failOut = await recordFailureOutcome({
      pool,
      intent,
      errorCode: 'LEASE_OR_TTL_BUDGET_EXPIRED_BEFORE_SEND',
      retryable: true,
      currentNow: preSendNow,
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: failOut };
  }

  const sendAbort = new AbortController();
  const sendAbortTimer = setTimeout(() => sendAbort.abort(), sendBudgetMs);
  let sendResult: Awaited<ReturnType<EmailProvider['sendVerificationOtp']>>;
  try {
    sendResult = await emailProvider.sendVerificationOtp({
      toEmail: resolution.toEmail,
      otp: resolution.otp,
      expiresAt: resolution.expiresAt,
      idempotencyKey,
      ...(resendCorrelationEnabled ? { dispatchIntentId: intent.id } : {}),
      signal: sendAbort.signal,
    });
  } finally {
    clearTimeout(sendAbortTimer);
  }

  const finishNow = getLogicalNow(startedWallMs, claimNow, now);

  if (!sendResult.ok) {
    const outcome = await recordFailureOutcome({
      pool,
      intent,
      errorCode: sendResult.errorCode,
      retryable: sendResult.retryable,
      outcomeUnknown: Boolean(sendResult.outcomeUnknown),
      providerStatusCode: sendResult.statusCode,
      currentNow: finishNow,
      now,
      onLog,
    });
    return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome };
  }

  // Serialized CAS completion reconciling any early webhook events under advisory lock (`#6`).
  const finishClient = await pool.connect();
  let finalStatus: 'SENT' | 'DELIVERED' | 'BOUNCED' = 'SENT';
  try {
    await finishClient.query('BEGIN');
    await finishClient.query(`SELECT pg_advisory_xact_lock(hashtext('prov:' || $1))`, [
      sendResult.providerMessageId,
    ]);

    const lockedIntent = await finishClient.query<{ id: string }>(
      `SELECT "id"
         FROM "email_dispatch_intents"
        WHERE "id" = $1
          AND "lease_token" = $2
          AND "status" = 'SENDING'
          AND "lease_expires_at" > COALESCE($3::timestamptz, clock_timestamp())
          AND ("provider_message_id" IS NULL OR "provider_message_id" = $4)
        FOR UPDATE`,
      [intent.id, intent.lease_token, now ? getLogicalNow(startedWallMs, claimNow, now) : null, sendResult.providerMessageId]
    );
    if (lockedIntent.rows.length === 0) {
      await finishClient.query('ROLLBACK');
      return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: 'LEASE_LOST' };
    }

    const earlyWebhooks = await finishClient.query<{ provider_event_id: string; event_type: string }>(
      `SELECT "provider_event_id", "event_type"
         FROM "notification_webhook_events"
        WHERE "provider_message_id" = $1
          AND "applied" = false
        ORDER BY "receipt_order" ASC
        FOR UPDATE`,
      [sendResult.providerMessageId]
    );

    const appliedEventIds: string[] = [];
    let bounceErrorCode: ReturnType<typeof webhookBounceErrorCode>;
    for (const webhook of earlyWebhooks.rows) {
      if (!isResendWebhookEventType(webhook.event_type)) continue;
      bounceErrorCode ??= webhookBounceErrorCode(webhook.event_type);
      const nextStatus = nextWebhookDispatchStatus(finalStatus, webhook.event_type);
      if (nextStatus) {
        finalStatus = nextStatus;
        appliedEventIds.push(webhook.provider_event_id);
      }
    }
    if (appliedEventIds.length > 0) {
      await finishClient.query(
        `UPDATE "notification_webhook_events"
            SET "applied" = true
          WHERE "provider_event_id" = ANY($1::text[])`,
        [appliedEventIds]
      );
    }

    const updated = await finishClient.query(
      `UPDATE "email_dispatch_intents"
          SET "status" = $3,
              "lease_token" = NULL,
              "lease_expires_at" = NULL,
              "provider_message_id" = $4,
              "last_error_code" = NULL,
              "updated_at" = $5
        WHERE "id" = $1
          AND "lease_token" = $2
          AND "status" = 'SENDING'
          AND "lease_expires_at" > COALESCE($6::timestamptz, clock_timestamp())`,
      [
        intent.id, intent.lease_token, finalStatus, sendResult.providerMessageId,
        finishNow, now ? getLogicalNow(startedWallMs, claimNow, now) : null,
      ]
    );
    if (!updated.rowCount) {
      await finishClient.query('ROLLBACK');
      return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: 'LEASE_LOST' };
    }

    if (bounceErrorCode) {
      await enqueueOperationalAlert(finishClient, {
        intentId: intent.id,
        alertType: 'DISPATCH_BOUNCED',
        errorCode: bounceErrorCode,
        createdAt: finishNow,
      });
    }

    await finishClient.query(
      `UPDATE "email_delivery_attempts"
          SET "status" = 'SENT',
              "provider_message_id" = $3,
              "error_code" = NULL,
              "attempted_at" = $4
        WHERE "intent_id" = $1
          AND "attempt_number" = $2`,
      [intent.id, intent.attempt_count, sendResult.providerMessageId, finishNow]
    );

    await finishClient.query('COMMIT');
  } catch (err) {
    await finishClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    finishClient.release();
  }

  onLog?.({
    level: finalStatus === 'BOUNCED' ? 'warn' : 'info',
    component: 'notification-worker',
    event: finalStatus === 'SENT' ? 'DISPATCH_SENT' : `DISPATCH_RECONCILED_${finalStatus}`,
    intentId: intent.id,
    claimId: intent.claim_id,
    providerMessageId: sendResult.providerMessageId,
    attemptNumber: intent.attempt_count,
  });

  return { processed: true, intentId: intent.id, claimId: intent.claim_id, outcome: 'SENT' };
}

export function startNotificationWorkerLoop(
  deps: NotificationWorkerDeps & { pollIntervalMs: number }
): { stop: () => Promise<void> } {
  let stopped = false;
  let mailTimer: ReturnType<typeof setTimeout> | undefined;
  let alertTimer: ReturnType<typeof setTimeout> | undefined;
  let activeMail: Promise<void> | undefined;
  let activeAlert: Promise<void> | undefined;

  const scheduleMail = (delayMs: number) => {
    if (stopped) return;
    mailTimer = setTimeout(() => {
      activeMail = processNextDispatchIntent(deps).then(
        (result) => scheduleMail(result.processed ? 10 : deps.pollIntervalMs),
        () => {
          deps.onLog?.({
            level: 'error',
            component: 'notification-worker',
            event: 'WORKER_TICK_ERROR',
            errorCode: 'WORKER_ERROR',
          });
          scheduleMail(deps.pollIntervalMs);
        }
      );
    }, delayMs);
  };

  const scheduleAlerts = (delayMs: number) => {
    if (stopped || !deps.alertSender) return;
    alertTimer = setTimeout(() => {
      activeAlert = dispatchPendingOperationalAlerts({
        pool: deps.pool,
        sender: deps.alertSender,
        now: deps.now,
        onLog: deps.onLog,
      }).then(
        () => scheduleAlerts(deps.pollIntervalMs),
        () => {
          deps.onLog?.({
            level: 'error',
            component: 'notification-alert-relay',
            event: 'ALERT_RELAY_TICK_ERROR',
            errorCode: 'ALERT_RELAY_ERROR',
          });
          scheduleAlerts(deps.pollIntervalMs);
        }
      );
    }, delayMs);
  };

  scheduleMail(50);
  scheduleAlerts(50);

  return {
    async stop() {
      stopped = true;
      if (mailTimer) clearTimeout(mailTimer);
      if (alertTimer) clearTimeout(alertTimer);
      await Promise.all([activeMail, activeAlert]);
    },
  };
}
