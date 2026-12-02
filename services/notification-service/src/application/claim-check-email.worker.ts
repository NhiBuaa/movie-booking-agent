import crypto from 'node:crypto';
import type pg from 'pg';
import {
  buildCanonicalNotificationDispatchString,
  ClaimCheckPayloadFetchResponseSchema,
  evaluateNotificationPayloadMacCheck,
  isClaimCheckSourceInvalidation,
  NOTIFICATION_PAYLOAD_MAC_VERSION,
  SecurityEmailDispatchRequestedEventSchema,
  type ClaimCheckSenderIdentity,
} from '@platform/contracts';
import {
  resolveIdentityMtlsFetch,
  type TlsCertificateBundle,
} from '@platform/contracts/server/mtls-transport';
import type { NotificationEnvConfig } from '../config/env.ts';
import { runInPgTransaction } from '../infrastructure/db/pg-tx.ts';
import {
  renderPasswordResetOtpEmail,
  type ResendMailerTransport,
} from '../infrastructure/resend-mailer.ts';

function computeHmacSha256Hex(secretKey: string, message: string): string {
  return crypto.createHmac('sha256', secretKey).update(message, 'utf8').digest('hex');
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(aHex) || !/^[0-9a-f]{64}$/i.test(bHex)) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex.toLowerCase(), 'hex'), Buffer.from(bHex.toLowerCase(), 'hex'));
}

export interface ClaimCheckFetchClient {
  fetchPayload(claimId: string): Promise<{ httpStatus: number; body: unknown }>;
}

export function createHttpClaimCheckFetchClient(options: {
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal?: string;
  tls?: TlsCertificateBundle;
  fetchImpl?: typeof fetch;
}): ClaimCheckFetchClient {
  const baseUrl = options.identityInternalBaseUrl.replace(/\/+$/, '');
  const resolveFetch = () =>
    resolveIdentityMtlsFetch({
      identityBaseUrl: baseUrl,
      fetchImpl: options.fetchImpl,
      tls: options.tls,
      servicePrefix: 'NOTIFICATION_MTLS',
    });
  return {
    async fetchPayload(claimId: string) {
      const fetchImpl = resolveFetch();
      const response = await fetchImpl(`${baseUrl}/api/v1/internal/claim-check/${encodeURIComponent(claimId)}`, {
        method: 'GET',
        headers: {
          'x-internal-service-key': options.internalServiceKey,
          'x-service-principal': options.servicePrincipal ?? 'notification-service',
        },
      });
      const body = await response.json().catch(() => null);
      return { httpStatus: response.status, body };
    },
  };
}

export const DELIVERY_OUTCOME_ORDER: Record<string, number> = {
  PENDING: 0,
  ACCEPTED_BY_PROVIDER: 1,
  DELAYED: 2,
  DELIVERED: 3,
  BOUNCED: 3,
  PROVIDER_FAILED: 3,
};

export interface ClaimCheckEmailWorkerOptions {
  pool: pg.Pool;
  config: NotificationEnvConfig;
  claimCheckClient: ClaimCheckFetchClient;
  mailer: ResendMailerTransport;
  workerId?: string;
  onAlert?: (alert: { severity: 'CRITICAL'; code: string; intentId: string }) => void;
}

const BACKOFF_SECONDS_BY_ATTEMPT = [0, 15, 45, 120, 240, 240];

export class ClaimCheckEmailWorker {
  private readonly pool: pg.Pool;
  private readonly config: NotificationEnvConfig;
  private readonly claimCheckClient: ClaimCheckFetchClient;
  private readonly mailer: ResendMailerTransport;
  private readonly workerId: string;
  private readonly onAlert?: (alert: { severity: 'CRITICAL'; code: string; intentId: string }) => void;

  constructor(options: ClaimCheckEmailWorkerOptions) {
    this.pool = options.pool;
    this.config = options.config;
    this.claimCheckClient = options.claimCheckClient;
    this.mailer = options.mailer;
    this.workerId = options.workerId ?? `notif-worker-${process.pid}`;
    this.onAlert = options.onAlert;
  }

  /** Idempotent Kafka outbox ingestion keyed by UNIQUE(source_event_id) — stores 0 OTP/email */
  async ingestDispatchEvent(rawEvent: unknown): Promise<{ inserted: boolean; intentId: string | null }> {
    const parsed = SecurityEmailDispatchRequestedEventSchema.safeParse(rawEvent);
    if (!parsed.success) {
      return { inserted: false, intentId: null };
    }
    const ev = parsed.data;
    const intentId = crypto.randomUUID();
    const idempotencyKey = `pwd-reset/${intentId}`;
    const intentRefTag = `intent_${intentId.replace(/-/g, '')}`;

    const res = await this.pool.query<{ id: string }>(
      `INSERT INTO email_dispatch_intents (
         id, source_event_id, idempotency_key, intent_ref_tag, claim_check_id, claim_expires_at, status, delivery_outcome
       )
       VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::uuid, $6::timestamptz, 'PENDING', 'PENDING')
       ON CONFLICT (source_event_id) DO NOTHING
       RETURNING id`,
      [intentId, ev.eventId, idempotencyKey, intentRefTag, ev.data.claimId, ev.data.expiresAt]
    );
    return {
      inserted: (res.rowCount ?? 0) === 1,
      intentId: res.rows[0]?.id ?? null,
    };
  }

  /** Claims at most 1 due PENDING/FAILED intent + inserts ATTEMPTING row inside the SAME ACID tx before any HTTP call */
  async processNextDueIntent(): Promise<{ processed: boolean; intentId?: string; status?: string }> {
    type LeasedIntent = {
      intentId: string;
      attemptId: string;
      attemptNumber: number;
      attemptRefTag: string;
      workerEpoch: number;
      idempotencyKey: string;
      intentRefTag: string;
      claimCheckId: string;
      maxAttempts: number;
      payloadMacVersion: string | null;
      payloadMacKeyId: string | null;
      payloadMac: string | null;
      hasPriorAmbiguous: boolean;
    };

    const claimOutcome = await runInPgTransaction(
      this.pool,
      async (
        claimClient
      ): Promise<
        | { kind: 'EMPTY' }
        | { kind: 'CLOSED'; intentId: string; status: string }
        | { kind: 'LEASED'; leased: LeasedIntent }
      > => {
        // Poller ONLY claims PENDING/FAILED (never SENDING: StaleLeaseReaperWorker owns stale SENDING leases)
        const due = await claimClient.query<{ id: string; expired: boolean }>(
          `SELECT id, claim_expires_at <= clock_timestamp() AS expired
           FROM email_dispatch_intents
           WHERE status IN ('PENDING', 'FAILED')
             AND next_retry_at <= clock_timestamp()
           ORDER BY next_retry_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`
        );
        const target = due.rows[0];
        if (!target) {
          return { kind: 'EMPTY' };
        }

        const rowRes = await claimClient.query<{
          id: string;
          idempotency_key: string;
          intent_ref_tag: string;
          claim_check_id: string;
          attempt_count: number;
          max_attempts: number;
          worker_epoch: number;
          payload_mac_version: string | null;
          payload_mac_key_id: string | null;
          payload_mac: string | null;
        }>(
          `SELECT id, idempotency_key, intent_ref_tag, claim_check_id, attempt_count, max_attempts, worker_epoch,
                  payload_mac_version, payload_mac_key_id, payload_mac
           FROM email_dispatch_intents WHERE id = $1::uuid`,
          [target.id]
        );
        const intent = rowRes.rows[0]!;

        const ambRes = await claimClient.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM email_delivery_attempts
           WHERE intent_id = $1::uuid AND status = 'AMBIGUOUS_TIMEOUT'`,
          [intent.id]
        );
        const hasPriorAmbiguous = Number(ambRes.rows[0]?.cnt ?? 0) > 0;

        if (target.expired) {
          const expiredStatus = hasPriorAmbiguous ? 'DELIVERY_UNCERTAIN' : 'EXPIRED';
          const expUpd = await claimClient.query<{ status: string }>(
            `UPDATE email_dispatch_intents
             SET status = $2::varchar, lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
             WHERE id = $1::uuid AND status IN ('PENDING', 'FAILED')
             RETURNING status`,
            [target.id, expiredStatus]
          );
          return {
            kind: 'CLOSED',
            intentId: target.id,
            status: expUpd.rows[0]?.status ?? expiredStatus,
          };
        }

        if (intent.attempt_count >= intent.max_attempts) {
          const closedStatus = hasPriorAmbiguous ? 'DELIVERY_UNCERTAIN' : 'EXHAUSTED';
          await claimClient.query(
            `UPDATE email_dispatch_intents
             SET status = $2::varchar, lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
             WHERE id = $1::uuid AND status IN ('PENDING', 'FAILED')`,
            [intent.id, closedStatus]
          );
          return { kind: 'CLOSED', intentId: intent.id, status: closedStatus };
        }

        const nextEpoch = intent.worker_epoch + 1;
        const nextAttemptNumber = intent.attempt_count + 1;
        const attemptId = crypto.randomUUID();
        const attemptRefTag = `att_${attemptId.replace(/-/g, '')}`;

        await claimClient.query(
          `UPDATE email_dispatch_intents
           SET status = 'SENDING',
               worker_epoch = $2::integer,
               attempt_count = $3::integer,
               lease_owner = $4::varchar,
               lease_expires_at = clock_timestamp() + interval '45 seconds',
               updated_at = clock_timestamp()
           WHERE id = $1::uuid AND status IN ('PENDING', 'FAILED')`,
          [intent.id, nextEpoch, nextAttemptNumber, this.workerId]
        );

        await claimClient.query(
          `INSERT INTO email_delivery_attempts (
             id, intent_id, attempt_number, attempt_ref_tag, worker_epoch, status
           )
           VALUES ($1::uuid, $2::uuid, $3::integer, $4::varchar, $5::integer, 'ATTEMPTING')`,
          [attemptId, intent.id, nextAttemptNumber, attemptRefTag, nextEpoch]
        );

        return {
          kind: 'LEASED',
          leased: {
            intentId: intent.id,
            attemptId,
            attemptNumber: nextAttemptNumber,
            attemptRefTag,
            workerEpoch: nextEpoch,
            idempotencyKey: intent.idempotency_key,
            intentRefTag: intent.intent_ref_tag,
            claimCheckId: intent.claim_check_id,
            maxAttempts: intent.max_attempts,
            payloadMacVersion: intent.payload_mac_version,
            payloadMacKeyId: intent.payload_mac_key_id,
            payloadMac: intent.payload_mac,
            hasPriorAmbiguous,
          },
        };
      }
    );

    if (claimOutcome.kind === 'EMPTY') return { processed: false };
    if (claimOutcome.kind === 'CLOSED') {
      return { processed: true, intentId: claimOutcome.intentId, status: claimOutcome.status };
    }
    const leased = claimOutcome.leased;

    // Step 2: Fetch FRESH Claim Check payload in local RAM ONLY (ZERO caching across attempts 1..5)
    let claimFetch: { httpStatus: number; body: unknown };
    try {
      claimFetch = await this.claimCheckClient.fetchPayload(leased.claimCheckId);
    } catch {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'TRANSIENT_ERROR',
        errorCode: 'CLAIM_CHECK_UNREACHABLE',
        cancelFromSource: false,
      });
    }

    if (isClaimCheckSourceInvalidation(claimFetch.httpStatus, claimFetch.body)) {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'SOURCE_INVALIDATED',
        errorCode: 'SOURCE_INVALIDATED',
        cancelFromSource: true,
      });
    }

    if (claimFetch.httpStatus === 401 || claimFetch.httpStatus === 403 || claimFetch.httpStatus === 404) {
      this.onAlert?.({ severity: 'CRITICAL', code: 'INTERNAL_AUTH_OR_ROUTING_ERROR', intentId: leased.intentId });
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'INTERNAL_AUTH_OR_ROUTING_ERROR',
        errorCode: `CLAIM_HTTP_${claimFetch.httpStatus}`,
        cancelFromSource: false,
      });
    }

    if (claimFetch.httpStatus !== 200) {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'TRANSIENT_ERROR',
        errorCode: `CLAIM_HTTP_${claimFetch.httpStatus}`,
        cancelFromSource: false,
      });
    }

    const parsedPayload = ClaimCheckPayloadFetchResponseSchema.safeParse(claimFetch.body);
    if (!parsedPayload.success) {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'INTERNAL_ERROR',
        errorCode: 'CLAIM_PAYLOAD_SCHEMA_INVALID',
        cancelFromSource: false,
      });
    }

    const payload = parsedPayload.data;
    const senderIdentity: ClaimCheckSenderIdentity = payload.senderIdentity;
    const rendered = renderPasswordResetOtpEmail({
      senderIdentity,
      userName: payload.userName,
      otpCode: payload.otpCode,
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt,
    });

    const canonicalStr = buildCanonicalNotificationDispatchString({
      purpose: 'PASSWORD_RESET',
      templateVersion: payload.templateVersion,
      idempotencyKey: leased.idempotencyKey,
      intentRefTag: leased.intentRefTag,
      senderIdentity,
      to: payload.recipientEmail,
      userName: payload.userName,
      otpCode: payload.otpCode,
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt,
      rendered,
    });

    // H2: Check or freeze keyed HMAC-SHA256 payload_mac + verify lease/epoch/owner/TTL atomically right before calling mailer
    let preSendBudgetMs = 0;

    if (!leased.payloadMac) {
      const activeKeyId = this.config.activePayloadMacKeyId;
      const activeKey = this.config.payloadMacKeys[activeKeyId];
      if (!activeKey || activeKey.length < 32) {
        this.onAlert?.({ severity: 'CRITICAL', code: 'KEY_RING_UNAVAILABLE', intentId: leased.intentId });
        return await this.finishAttemptFailure({
          leased,
          attemptStatus: 'INTERNAL_ERROR',
          errorCode: 'KEY_RING_UNAVAILABLE',
          cancelFromSource: false,
        });
      }
      const freezeMacKeyId = activeKeyId;
      const freezeMacHex = computeHmacSha256Hex(activeKey, canonicalStr);

      const freezeRes = await this.pool.query<{
        lease_remaining_ms: number;
        claim_remaining_ms: number;
      }>(
        `UPDATE email_dispatch_intents
         SET payload_mac_version = $2::varchar,
             payload_mac_key_id = $3::varchar,
             payload_mac = $4::char(64),
             updated_at = clock_timestamp()
         WHERE id = $1::uuid
           AND worker_epoch = $5::integer
           AND lease_owner = $6::varchar
           AND status = 'SENDING'
           AND payload_mac IS NULL
           AND lease_expires_at > clock_timestamp()
           AND claim_expires_at > clock_timestamp()
         RETURNING
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (lease_expires_at - clock_timestamp())) * 1000))::integer AS lease_remaining_ms,
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (claim_expires_at - clock_timestamp())) * 1000))::integer AS claim_remaining_ms`,
        [
          leased.intentId,
          NOTIFICATION_PAYLOAD_MAC_VERSION,
          freezeMacKeyId,
          freezeMacHex,
          leased.workerEpoch,
          this.workerId,
        ]
      );
      if (freezeRes.rowCount !== 1) {
        return await this.abortBeforeSendLostLease(leased);
      }
      preSendBudgetMs = Math.min(
        freezeRes.rows[0]!.lease_remaining_ms,
        freezeRes.rows[0]!.claim_remaining_ms
      );
    } else {
      const macResult = evaluateNotificationPayloadMacCheck({
        payloadMacVersion: leased.payloadMacVersion,
        payloadMacKeyId: leased.payloadMacKeyId,
        expectedMacHex: leased.payloadMac,
        keyRing: this.config.payloadMacKeys,
        canonicalPayload: canonicalStr,
        computeHmacSha256Hex,
        constantTimeEqualsHex: timingSafeHexEqual,
      });

      if (macResult.status === 'MISSING_KEY') {
        this.onAlert?.({ severity: 'CRITICAL', code: 'KEY_RING_UNAVAILABLE', intentId: leased.intentId });
        return await this.finishAttemptFailure({
          leased,
          attemptStatus: 'INTERNAL_ERROR',
          errorCode: 'KEY_RING_UNAVAILABLE',
          cancelFromSource: false,
        });
      }

      if (macResult.status === 'MAC_MISMATCH') {
        this.onAlert?.({ severity: 'CRITICAL', code: 'PAYLOAD_MAC_MISMATCH', intentId: leased.intentId });
        return await this.finishInvariantMismatch(leased, 'PAYLOAD_MAC_MISMATCH');
      }

      const guardRes = await this.pool.query<{
        lease_remaining_ms: number;
        claim_remaining_ms: number;
      }>(
        `UPDATE email_dispatch_intents
         SET updated_at = clock_timestamp()
         WHERE id = $1::uuid
           AND worker_epoch = $2::integer
           AND lease_owner = $3::varchar
           AND status = 'SENDING'
           AND payload_mac = $4::char(64)
           AND lease_expires_at > clock_timestamp()
           AND claim_expires_at > clock_timestamp()
         RETURNING
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (lease_expires_at - clock_timestamp())) * 1000))::integer AS lease_remaining_ms,
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (claim_expires_at - clock_timestamp())) * 1000))::integer AS claim_remaining_ms`,
        [leased.intentId, leased.workerEpoch, this.workerId, leased.payloadMac]
      );
      if (guardRes.rowCount !== 1) {
        return await this.abortBeforeSendLostLease(leased);
      }
      preSendBudgetMs = Math.min(
        guardRes.rows[0]!.lease_remaining_ms,
        guardRes.rows[0]!.claim_remaining_ms
      );
    }

    if (preSendBudgetMs <= 0) {
      return await this.abortBeforeSendLostLease(leased);
    }

    // Step 3: Call Resend Mailer with same idempotencyKey and frozen payload, bounded by remaining lease/Claim Check TTL
    const sendResult = await this.mailer.sendEmail({
      idempotencyKey: leased.idempotencyKey,
      intentRefTag: leased.intentRefTag,
      senderIdentity,
      to: payload.recipientEmail,
      rendered,
      timeoutMs: preSendBudgetMs,
    });

    if (sendResult.kind === 'OK') {
      return await runInPgTransaction(this.pool, async (client) => {
        // Unified lock order: intent FOR UPDATE -> attempt FOR UPDATE
        const intentLock = await client.query<{
          id: string;
          status: string;
          worker_epoch: number;
          lease_owner: string | null;
        }>(
          `SELECT id, status, worker_epoch, lease_owner
           FROM email_dispatch_intents
           WHERE id = $1::uuid
           FOR UPDATE`,
          [leased.intentId]
        );
        const curIntent = intentLock.rows[0];
        await client.query(
          `SELECT id, status FROM email_delivery_attempts WHERE id = $1::uuid FOR UPDATE`,
          [leased.attemptId]
        );

        if (
          !curIntent ||
          curIntent.status !== 'SENDING' ||
          curIntent.worker_epoch !== leased.workerEpoch ||
          curIntent.lease_owner !== this.workerId
        ) {
          return {
            processed: false,
            intentId: leased.intentId,
            status: curIntent?.status ?? 'UNKNOWN',
          };
        }

        await client.query(
          `UPDATE email_delivery_attempts
           SET status = 'SUCCEEDED', provider_message_id = $2::varchar
           WHERE id = $1::uuid AND status = 'ATTEMPTING'`,
          [leased.attemptId, sendResult.providerMessageId]
        );
        await client.query(
          `UPDATE email_dispatch_intents
           SET status = 'SENT',
               provider_message_id = COALESCE(provider_message_id, $2::varchar),
               delivery_outcome = CASE
                 WHEN delivery_outcome = 'PENDING' THEN 'ACCEPTED_BY_PROVIDER'
                 ELSE delivery_outcome
               END,
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = clock_timestamp()
           WHERE id = $1::uuid AND worker_epoch = $3::integer AND lease_owner = $4::varchar AND status = 'SENDING'`,
          [leased.intentId, sendResult.providerMessageId, leased.workerEpoch, this.workerId]
        );
        return { processed: true, intentId: leased.intentId, status: 'SENT' };
      });
    }

    if (sendResult.kind === 'INVALID_IDEMPOTENT_REQUEST') {
      this.onAlert?.({ severity: 'CRITICAL', code: 'INVALID_IDEMPOTENT_REQUEST', intentId: leased.intentId });
      return await this.finishInvariantMismatch(leased, 'INVALID_IDEMPOTENT_REQUEST');
    }

    if (sendResult.kind === 'AMBIGUOUS_TIMEOUT') {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'AMBIGUOUS_TIMEOUT',
        errorCode: sendResult.errorCode,
        cancelFromSource: false,
      });
    }

    if (sendResult.kind === 'CONCURRENT_CONFLICT' || sendResult.kind === 'RATE_LIMITED') {
      return await this.finishAttemptFailure({
        leased,
        attemptStatus: 'TRANSIENT_ERROR',
        errorCode: sendResult.kind,
        cancelFromSource: false,
      });
    }

    return await this.finishAttemptFailure({
      leased,
      attemptStatus: 'TRANSIENT_ERROR',
      errorCode: sendResult.errorCode,
      cancelFromSource: false,
    });
  }

  private async abortBeforeSendLostLease(leased: {
    intentId: string;
    attemptId: string;
    attemptNumber: number;
    workerEpoch: number;
    maxAttempts: number;
    hasPriorAmbiguous: boolean;
  }): Promise<{ processed: boolean; intentId?: string; status?: string }> {
    return await runInPgTransaction(this.pool, async (client) => {
      // Unified lock order: intent FOR UPDATE -> attempt FOR UPDATE
      const intentLock = await client.query<{
        id: string;
        status: string;
        worker_epoch: number;
        lease_owner: string | null;
        claim_expired: boolean;
      }>(
        `SELECT id, status, worker_epoch, lease_owner,
                claim_expires_at <= clock_timestamp() AS claim_expired
         FROM email_dispatch_intents
         WHERE id = $1::uuid
         FOR UPDATE`,
        [leased.intentId]
      );
      const curIntent = intentLock.rows[0];
      await client.query(
        `SELECT id, status FROM email_delivery_attempts WHERE id = $1::uuid FOR UPDATE`,
        [leased.attemptId]
      );

      if (
        !curIntent ||
        curIntent.status !== 'SENDING' ||
        curIntent.worker_epoch !== leased.workerEpoch ||
        curIntent.lease_owner !== this.workerId
      ) {
        return {
          processed: false,
          intentId: leased.intentId,
          status: curIntent?.status ?? 'UNKNOWN',
        };
      }

      const nextStatus = curIntent.claim_expired
        ? leased.hasPriorAmbiguous
          ? 'DELIVERY_UNCERTAIN'
          : 'EXPIRED'
        : leased.attemptNumber >= leased.maxAttempts
          ? leased.hasPriorAmbiguous
            ? 'DELIVERY_UNCERTAIN'
            : 'EXHAUSTED'
          : 'FAILED';

      await client.query(
        `UPDATE email_delivery_attempts
         SET status = 'INTERNAL_ERROR', error_code = 'LEASE_OR_CLAIM_EXPIRED_BEFORE_SEND'
         WHERE id = $1::uuid AND status = 'ATTEMPTING'`,
        [leased.attemptId]
      );
      await client.query(
        `UPDATE email_dispatch_intents
         SET status = $2::varchar,
             last_error_code = 'LEASE_OR_CLAIM_EXPIRED_BEFORE_SEND',
             next_retry_at = clock_timestamp() + interval '15 seconds',
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1::uuid AND worker_epoch = $3::integer AND lease_owner = $4::varchar AND status = 'SENDING'`,
        [leased.intentId, nextStatus, leased.workerEpoch, this.workerId]
      );

      return { processed: false, intentId: leased.intentId, status: nextStatus };
    });
  }

  private async finishInvariantMismatch(
    leased: {
      intentId: string;
      attemptId: string;
      workerEpoch: number;
      hasPriorAmbiguous: boolean;
    },
    errorCode: string
  ) {
    const terminalStatus = leased.hasPriorAmbiguous ? 'DELIVERY_UNCERTAIN' : 'FAILED_INVARIANT_MISMATCH';
    return await runInPgTransaction(this.pool, async (client) => {
      // Unified lock order: intent FOR UPDATE -> attempt FOR UPDATE
      const intentLock = await client.query<{
        id: string;
        status: string;
        worker_epoch: number;
        lease_owner: string | null;
      }>(
        `SELECT id, status, worker_epoch, lease_owner
         FROM email_dispatch_intents
         WHERE id = $1::uuid
         FOR UPDATE`,
        [leased.intentId]
      );
      const curIntent = intentLock.rows[0];
      await client.query(
        `SELECT id, status FROM email_delivery_attempts WHERE id = $1::uuid FOR UPDATE`,
        [leased.attemptId]
      );

      if (
        !curIntent ||
        curIntent.status !== 'SENDING' ||
        curIntent.worker_epoch !== leased.workerEpoch ||
        curIntent.lease_owner !== this.workerId
      ) {
        return {
          processed: false,
          intentId: leased.intentId,
          status: curIntent?.status ?? 'UNKNOWN',
        };
      }

      await client.query(
        `UPDATE email_delivery_attempts
         SET status = 'INTERNAL_ERROR', error_code = $2::varchar
         WHERE id = $1::uuid AND status = 'ATTEMPTING'`,
        [leased.attemptId, errorCode]
      );
      await client.query(
        `UPDATE email_dispatch_intents
         SET status = $2::varchar, last_error_code = $3::varchar, lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
         WHERE id = $1::uuid AND worker_epoch = $4::integer AND lease_owner = $5::varchar AND status = 'SENDING'`,
        [leased.intentId, terminalStatus, errorCode, leased.workerEpoch, this.workerId]
      );
      return { processed: true, intentId: leased.intentId, status: terminalStatus };
    });
  }

  private async finishAttemptFailure(params: {
    leased: {
      intentId: string;
      attemptId: string;
      attemptNumber: number;
      workerEpoch: number;
      maxAttempts: number;
      hasPriorAmbiguous: boolean;
    };
    attemptStatus:
      | 'TRANSIENT_ERROR'
      | 'AMBIGUOUS_TIMEOUT'
      | 'SOURCE_INVALIDATED'
      | 'INTERNAL_AUTH_OR_ROUTING_ERROR'
      | 'INTERNAL_ERROR';
    errorCode: string;
    cancelFromSource: boolean;
  }) {
    const { leased, attemptStatus, errorCode, cancelFromSource } = params;
    const isAmbiguous = attemptStatus === 'AMBIGUOUS_TIMEOUT' || leased.hasPriorAmbiguous;
    const isFinalAttempt = leased.attemptNumber >= leased.maxAttempts;

    const nextIntentStatus = cancelFromSource
      ? 'CANCELLED_BY_SOURCE'
      : isFinalAttempt
        ? isAmbiguous
          ? 'DELIVERY_UNCERTAIN'
          : 'EXHAUSTED'
        : 'FAILED';

    const backoffSec = BACKOFF_SECONDS_BY_ATTEMPT[leased.attemptNumber] ?? 240;

    return await runInPgTransaction(this.pool, async (client) => {
      // Unified lock order: intent FOR UPDATE -> attempt FOR UPDATE
      const intentLock = await client.query<{
        id: string;
        status: string;
        worker_epoch: number;
        lease_owner: string | null;
      }>(
        `SELECT id, status, worker_epoch, lease_owner
         FROM email_dispatch_intents
         WHERE id = $1::uuid
         FOR UPDATE`,
        [leased.intentId]
      );
      const curIntent = intentLock.rows[0];
      await client.query(
        `SELECT id, status FROM email_delivery_attempts WHERE id = $1::uuid FOR UPDATE`,
        [leased.attemptId]
      );

      if (
        !curIntent ||
        curIntent.status !== 'SENDING' ||
        curIntent.worker_epoch !== leased.workerEpoch ||
        curIntent.lease_owner !== this.workerId
      ) {
        return {
          processed: false,
          intentId: leased.intentId,
          status: curIntent?.status ?? 'UNKNOWN',
        };
      }

      await client.query(
        `UPDATE email_delivery_attempts
         SET status = $2::varchar, error_code = $3::varchar
         WHERE id = $1::uuid AND status = 'ATTEMPTING'`,
        [leased.attemptId, attemptStatus, errorCode]
      );
      await client.query(
        `UPDATE email_dispatch_intents
         SET status = $2::varchar,
             last_error_code = $3::varchar,
             next_retry_at = clock_timestamp() + make_interval(secs => $4::integer),
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1::uuid AND worker_epoch = $5::integer AND lease_owner = $6::varchar AND status = 'SENDING'`,
        [leased.intentId, nextIntentStatus, errorCode, backoffSec, leased.workerEpoch, this.workerId]
      );
      return { processed: true, intentId: leased.intentId, status: nextIntentStatus };
    });
  }
}
