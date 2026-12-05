import crypto from 'node:crypto';
import {
  EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
  EMAIL_CHANGE_RETRY_DELAYS_SECONDS,
  InternalClaimCheckAuthorizeSendRequestSchema,
  InternalClaimCheckAuthorizeSendResponseSchema,
  InternalClaimCheckConsumeAcquireRequestSchema,
  InternalClaimCheckConsumeReadyA02OtpSchema,
  InternalClaimCheckConsumeReadyEmailChangeOtpSchema,
  InternalClaimCheckConsumeReadyNoticeSchema,
  InternalClaimCheckConsumeReplayLeaseRequestSchema,
  InternalClaimCheckConsumeTakeOverRequestSchema,
  InternalClaimCheckConsumeV1RequestSchema,
  InternalClaimCheckReleaseRequestSchema,
  InternalClaimCheckReleaseResponseSchema,
  InternalClaimCheckTurnOutcomeRequestSchema,
  InternalClaimCheckTurnOutcomeResponseSchema,
  InternalClaimCheckV2BackoffErrorSchema,
  InternalClaimCheckV2DispatchCapReachedErrorSchema,
  InternalClaimCheckV2DispatchStartedNextTurnErrorSchema,
  InternalClaimCheckV2GenericErrorSchema,
  InternalClaimCheckV2LeaseContentionErrorSchema,
  InternalClaimCheckV2StaleLeaseErrorSchema,
  InternalClaimCheckV2TerminalErrorSchema,
  type ClaimCheckDeliveryTurnStatus,
} from '@platform/contracts';
import type pg from 'pg';
import type { IdentityConfig } from './config.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from './server.ts';
import { generateUUIDv7 } from './utils/uuid.ts';

const CLAIM_CHECK_LEASE_TTL_MS = 30_000;

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function deriveClaimCheckAesKey(secretSource: string): Buffer {
  return crypto.createHash('sha256').update(`claim-check-aes256:${secretSource}`).digest();
}

export function sealClaimCheckPayload(options: {
  encryptionKeySecret: string;
  claimId: string;
  purpose: string;
  payload: unknown;
}): string {
  const key = deriveClaimCheckAesKey(options.encryptionKeySecret);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`${options.claimId}:${options.purpose}`, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(options.payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2gcm:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function unsealClaimCheckPayload<T = Record<string, unknown>>(options: {
  encryptionKeySecret: string;
  claimId: string;
  purpose: string;
  ciphertext: string;
}): T | null {
  if (!options.ciphertext.startsWith('v2gcm:')) {
    return null;
  }
  const parts = options.ciphertext.split(':');
  if (parts.length !== 4) {
    return null;
  }
  try {
    const key = deriveClaimCheckAesKey(options.encryptionKeySecret);
    const iv = Buffer.from(parts[1]!, 'hex');
    const tag = Buffer.from(parts[2]!, 'hex');
    const encrypted = Buffer.from(parts[3]!, 'hex');
    const aad = Buffer.from(`${options.claimId}:${options.purpose}`, 'utf8');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch {
    return null;
  }
}

interface ClaimCheckRow {
  claim_id: string;
  challenge_id: string | null;
  reference_id: string | null;
  user_id: string;
  purpose: string;
  status: string;
  encrypted_payload: string | null;
  consume_count: number;
  expires_at: Date;
  tx_now: Date;
}

interface EcrBackingRow {
  id: string;
  status: string;
  old_otp_verification_id: string;
  new_otp_verification_id: string;
  old_verified_at: Date | null;
  new_verified_at: Date | null;
  expires_at: Date;
}

interface TurnRow {
  claim_id: string;
  attempt_number: number;
  status: string;
  worker_id: string | null;
  lease_epoch: number;
  lease_token: string | null;
  lease_expires_at: Date | null;
  last_acquisition_id: string | null;
  released_at: Date | null;
  dispatch_id: string | null;
  dispatch_started_at: Date | null;
  dispatch_outcome: string | null;
  provider_message_id: string | null;
  idempotency_key: string;
  outcome_recorded_at: Date | null;
  retry_eligible_at: Date | null;
  outcome_code: string | null;
  provider_call_initiated: boolean | null;
}

function computeRetryEligibleAt(attemptNumber: number, recordedAt: Date, claimExpiresAt: Date): Date | null {
  if (attemptNumber >= EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
    return null;
  }
  const delaySec = EMAIL_CHANGE_RETRY_DELAYS_SECONDS[attemptNumber - 1] ?? 240;
  const candidate = new Date(recordedAt.getTime() + delaySec * 1000);
  return candidate.getTime() < claimExpiresAt.getTime() ? candidate : claimExpiresAt;
}

function isBackingChallengeActiveForClaim(
  claim: ClaimCheckRow,
  ecr: EcrBackingRow | undefined,
  verifStatus: string | undefined
): boolean {
  if (claim.status !== 'ACTIVE' || !claim.encrypted_payload || claim.tx_now >= claim.expires_at) {
    return false;
  }
  if (claim.purpose === 'EMAIL_VERIFICATION') {
    return !verifStatus || verifStatus === 'PENDING';
  }
  if (!ecr) {
    return false;
  }
  if (claim.purpose === 'EMAIL_CHANGE_CONFIRMED_NOTICE') {
    return ecr.status === 'COMPLETED';
  }
  if (ecr.status !== 'PENDING_VERIFICATION' || claim.tx_now >= ecr.expires_at) {
    return false;
  }
  if (claim.purpose === 'EMAIL_CHANGE_OLD') {
    return ecr.old_verified_at === null && verifStatus === 'PENDING';
  }
  if (claim.purpose === 'EMAIL_CHANGE_NEW') {
    return ecr.new_verified_at === null && verifStatus === 'PENDING';
  }
  return false;
}

function isActiveTurnLeaseValid(
  turn: TurnRow,
  workerId: string,
  leaseEpoch: number,
  leaseToken: string,
  txNow: Date
): boolean {
  return (
    turn.status === 'IN_FLIGHT' &&
    turn.worker_id === workerId &&
    turn.lease_epoch === leaseEpoch &&
    turn.lease_token === leaseToken &&
    turn.lease_expires_at !== null &&
    txNow < turn.lease_expires_at &&
    turn.released_at === null
  );
}

export interface ClaimCheckInternalDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
}

/**
 * Internal Claim Check v1 + A-04 v2 Handlers (T030 / R2a / R2b / N2 / N3):
 * - /api/internal/claim-check/consume (A-02 v1 | ACQUIRE | TAKE_OVER | REPLAY_LEASE)
 * - /api/internal/claim-check/authorize-send
 * - /api/internal/claim-check/release
 * - /api/internal/claim-check/turn-outcome
 */
export function createClaimCheckInternalHandlers(deps: ClaimCheckInternalDeps): {
  consume: IdentityRouteHandler;
  authorizeSend: IdentityRouteHandler;
  release: IdentityRouteHandler;
  turnOutcome: IdentityRouteHandler;
} {
  const { config, pool, now } = deps;

  async function loadLockedClaimContext(
    client: pg.PoolClient,
    claimId: string,
    resolvedNow: Date | undefined
  ): Promise<{
    claim: ClaimCheckRow | undefined;
    ecr: EcrBackingRow | undefined;
    verifStatus: string | undefined;
  }> {
    // Unlocked preview of purpose/refs so locks strictly ascend Layer 4 -> 5 -> 6 -> turns
    const ptrRes = await client.query<{
      claim_id: string;
      purpose: string;
      reference_id: string | null;
      challenge_id: string | null;
      user_id: string;
    }>(
      'SELECT "claim_id", "purpose", "reference_id", "challenge_id", "user_id" FROM "claim_check_payloads" WHERE "claim_id" = $1 LIMIT 1',
      [claimId]
    );
    const ptr = ptrRes.rows[0];
    if (!ptr) {
      return { claim: undefined, ecr: undefined, verifStatus: undefined };
    }

    let ecr: EcrBackingRow | undefined;
    if (
      ptr.reference_id &&
      (ptr.purpose === 'EMAIL_CHANGE_OLD' ||
        ptr.purpose === 'EMAIL_CHANGE_NEW' ||
        ptr.purpose === 'EMAIL_CHANGE_CONFIRMED_NOTICE')
    ) {
      const ecrRes = await client.query<EcrBackingRow>(
        `SELECT "id", "status", "old_otp_verification_id", "new_otp_verification_id", "old_verified_at", "new_verified_at", "expires_at"
           FROM "email_change_requests"
          WHERE "id" = $1
          FOR SHARE`,
        [ptr.reference_id]
      );
      ecr = ecrRes.rows[0];
    }

    let verifStatus: string | undefined;
    const targetVerifId =
      ptr.purpose === 'EMAIL_CHANGE_OLD'
        ? (ecr?.old_otp_verification_id ?? ptr.challenge_id)
        : ptr.purpose === 'EMAIL_CHANGE_NEW'
          ? (ecr?.new_otp_verification_id ?? ptr.challenge_id)
          : (ptr.challenge_id ?? (ptr.purpose === 'EMAIL_VERIFICATION' ? ptr.reference_id : null));
    if (targetVerifId && ptr.purpose !== 'EMAIL_CHANGE_CONFIRMED_NOTICE') {
      const vRes = await client.query<{ status: string | null }>(
        'SELECT "status" FROM "verifications" WHERE "id" = $1 FOR SHARE',
        [targetVerifId]
      );
      verifStatus = vRes.rows[0]?.status ?? undefined;
      if (!verifStatus && ptr.purpose === 'EMAIL_VERIFICATION') {
        const evcRes = await client.query<{ status: string | null }>(
          'SELECT "status" FROM "email_verification_challenges" WHERE "id" = $1 FOR SHARE',
          [targetVerifId]
        );
        verifStatus = evcRes.rows[0]?.status ?? undefined;
      }
    }

    const claimRes = await client.query<ClaimCheckRow>(
      `SELECT "claim_id",
              "challenge_id",
              "reference_id",
              "user_id",
              "purpose",
              "status",
              "encrypted_payload",
              "consume_count",
              "expires_at",
              ${resolvedNow ? '$2::timestamptz' : 'clock_timestamp()'} AS "tx_now"
         FROM "claim_check_payloads"
        WHERE "claim_id" = $1
        FOR UPDATE`,
      resolvedNow ? [claimId, resolvedNow] : [claimId]
    );

    return {
      claim: claimRes.rows[0],
      ecr,
      verifStatus,
    };
  }

  function buildConsumePayloadResponse(
    claim: ClaimCheckRow,
    leaseEpoch: number,
    leaseToken: string,
    leaseExpiresAt: Date
  ) {
    const encryptionKeySecret =
      claim.purpose === 'EMAIL_VERIFICATION'
        ? config.claimCheckEncryptionKey
        : config.emailChangeClaimCheckEncryptionKey;
    if (!encryptionKeySecret) {
      return null;
    }
    const unsealed = unsealClaimCheckPayload<{
      toEmail?: string;
      otp?: string;
      userName?: string;
      completedAt?: string;
      requestId?: string;
      expiresAt?: string;
    }>({
      encryptionKeySecret,
      claimId: claim.claim_id,
      purpose: claim.purpose,
      ciphertext: claim.encrypted_payload!,
    });

    if (!unsealed) {
      return null;
    }

    if (claim.purpose === 'EMAIL_VERIFICATION') {
      return InternalClaimCheckConsumeReadyA02OtpSchema.parse({
        deliver: true,
        toEmail: unsealed.toEmail,
        otp: unsealed.otp,
        expiresAt: unsealed.expiresAt ?? toIso(claim.expires_at),
      });
    }

    const idempotencyBase = `a04-v2:${claim.claim_id}`;
    if (claim.purpose === 'EMAIL_CHANGE_CONFIRMED_NOTICE') {
      return InternalClaimCheckConsumeReadyNoticeSchema.parse({
        deliver: true,
        schemaVersion: 2,
        kind: 'EMAIL_CHANGE_COMPLETED_NOTICE',
        purpose: 'EMAIL_CHANGE_CONFIRMED_NOTICE',
        requestId: unsealed.requestId ?? claim.reference_id,
        leaseEpoch,
        leaseToken,
        leaseExpiresAt: toIso(leaseExpiresAt),
        idempotencyKey: idempotencyBase,
        toEmail: unsealed.toEmail,
        userName: unsealed.userName ?? 'Khách hàng',
        completedAt: unsealed.completedAt ?? toIso(claim.tx_now),
        expiresAt: unsealed.expiresAt ?? toIso(claim.expires_at),
      });
    }

    return InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse({
      deliver: true,
      schemaVersion: 2,
      kind: 'OTP',
      purpose: claim.purpose as 'EMAIL_CHANGE_OLD' | 'EMAIL_CHANGE_NEW',
      requestId: unsealed.requestId ?? claim.reference_id,
      leaseEpoch,
      leaseToken,
      leaseExpiresAt: toIso(leaseExpiresAt),
      idempotencyKey: idempotencyBase,
      toEmail: unsealed.toEmail,
      otp: unsealed.otp,
      expiresAt: unsealed.expiresAt ?? toIso(claim.expires_at),
    });
  }

  const consume: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Malformed JSON body.' }, 400);
    }

    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid request body.' }, 400);
    }

    const rec = rawJson as { claimId?: unknown; action?: unknown; attemptNumber?: unknown };
    if (typeof rec.claimId !== 'string') {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'claimId is required.' }, 400);
    }

    const resolvedNow = now ? now() : undefined;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { claim, ecr, verifStatus } = await loadLockedClaimContext(client, rec.claimId, resolvedNow);
      if (!claim) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Claim check payload not found.',
          }),
          410
        );
      }

      // Protocol selection from DB claim.purpose:
      if (claim.purpose === 'EMAIL_VERIFICATION') {
        if ('action' in rec && rec.action !== undefined) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2GenericErrorSchema.parse({
              success: false,
              code: 'PROTOCOL_VERSION_MISMATCH',
              message: 'A-02 EMAIL_VERIFICATION requires v1 payload without A-04 action.',
            }),
            400
          );
        }
        const parsedV1 = InternalClaimCheckConsumeV1RequestSchema.safeParse(rawJson);
        if (!parsedV1.success) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid A-02 v1 consume schema.' }, 400);
        }
        if (!isBackingChallengeActiveForClaim(claim, ecr, verifStatus)) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'CHALLENGE_SUPERSEDED', message: 'A-02 v1 verification inactive.' }, 409);
        }

        const outPayload = buildConsumePayloadResponse(claim, 1, generateUUIDv7(), claim.expires_at);
        if (!outPayload) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to decrypt payload.' }, 503);
        }
        await client.query(
          'UPDATE "claim_check_payloads" SET "consume_count" = "consume_count" + 1, "last_consumed_at" = $2::timestamptz WHERE "claim_id" = $1',
          [claim.claim_id, claim.tx_now]
        );
        await client.query('COMMIT');
        return jsonResponse(outPayload, 200);
      }

      // A-04 v2 Claim Check protocol: strictly validate ACQUIRE / TAKE_OVER / REPLAY_LEASE
      if (!('action' in rec) || typeof rec.action !== 'string') {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2GenericErrorSchema.parse({
            success: false,
            code: 'PROTOCOL_VERSION_MISMATCH',
            message: 'A-04 claim requires v2 lease action.',
          }),
          400
        );
      }

      const active = isBackingChallengeActiveForClaim(claim, ecr, verifStatus);
      if (!active) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Email change claim has expired or been revoked.',
          }),
          410
        );
      }

      const txNow = claim.tx_now;
      const newLeaseExpires = new Date(Math.min(claim.expires_at.getTime(), txNow.getTime() + CLAIM_CHECK_LEASE_TTL_MS));

      if (rec.action === 'ACQUIRE') {
        const parsedAcquire = InternalClaimCheckConsumeAcquireRequestSchema.safeParse(rawJson);
        if (!parsedAcquire.success) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid ACQUIRE payload.' }, 400);
        }
        const req = parsedAcquire.data;
        if (req.attemptNumber > EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2DispatchCapReachedErrorSchema.parse({
              success: false,
              code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
              message: 'Maximum delivery attempts (5) exhausted.',
              attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
              reconciliationOnly: true,
              nextAttemptNumber: null,
            }),
            409
          );
        }

        // Check previous attempt state & backoff when attemptNumber > 1
        if (req.attemptNumber > 1) {
          const prevRes = await client.query<TurnRow>(
            'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR SHARE',
            [req.claimId, req.attemptNumber - 1]
          );
          const prev = prevRes.rows[0];
          if (!prev || (prev.status !== 'RETRYABLE_FAILED' && prev.status !== 'UNKNOWN_OUTCOME')) {
            await client.query('ROLLBACK');
            return jsonResponse(
              InternalClaimCheckV2GenericErrorSchema.parse({
                success: false,
                code: 'TURN_NOT_FOUND',
                message: 'Previous attempt is not eligible for retry.',
              }),
              409
            );
          }
          if (prev.retry_eligible_at && txNow < prev.retry_eligible_at) {
            await client.query('ROLLBACK');
            return jsonResponse(
              InternalClaimCheckV2BackoffErrorSchema.parse({
                success: false,
                code: 'RETRY_BACKOFF_NOT_ELIGIBLE',
                message: 'Sequential retry backoff window has not elapsed.',
                retryEligibleAt: toIso(prev.retry_eligible_at),
                nextAttemptNumber: req.attemptNumber,
              }),
              409
            );
          }
        }

        const existingRes = await client.query<TurnRow>(
          'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR UPDATE',
          [req.claimId, req.attemptNumber]
        );
        const existing = existingRes.rows[0];

        if (!existing) {
          const leaseToken = generateUUIDv7(txNow.getTime());
          const idempotencyKey = `a04-v2:${req.claimId}:${req.attemptNumber}`;
          await client.query(
            `INSERT INTO "claim_check_delivery_turns" (
               "claim_id", "attempt_number", "status", "worker_id", "lease_epoch", "lease_token",
               "lease_expires_at", "last_acquisition_id", "idempotency_key", "created_at", "updated_at"
             )
             VALUES ($1, $2, 'IN_FLIGHT', $3, 1, $4, $5::timestamptz, $6, $7, $8::timestamptz, $8::timestamptz)`,
            [req.claimId, req.attemptNumber, req.workerId, leaseToken, newLeaseExpires, req.acquisitionId, idempotencyKey, txNow]
          );
          await client.query(
            'UPDATE "claim_check_payloads" SET "consume_count" = "consume_count" + 1, "last_consumed_at" = $2::timestamptz WHERE "claim_id" = $1',
            [req.claimId, txNow]
          );
          const ready = buildConsumePayloadResponse(claim, 1, leaseToken, newLeaseExpires);
          if (!ready || !('leaseToken' in ready)) {
            await client.query('ROLLBACK');
            return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to unseal payload.' }, 503);
          }
          await client.query('COMMIT');
          ctx.logStep('claim_check_acquire', performance.now() - started, 'ACQUIRED', 'ok');
          return jsonResponse({ ...ready, idempotencyKey }, 200);
        }

        // Idempotent ACQUIRE ack replay
        if (
          existing.status === 'IN_FLIGHT' &&
          existing.last_acquisition_id === req.acquisitionId &&
          existing.worker_id === req.workerId &&
          existing.dispatch_started_at === null &&
          existing.released_at === null &&
          existing.lease_expires_at !== null &&
          txNow < existing.lease_expires_at
        ) {
          const ready = buildConsumePayloadResponse(claim, existing.lease_epoch, existing.lease_token!, existing.lease_expires_at);
          if (!ready || !('leaseToken' in ready)) {
            await client.query('ROLLBACK');
            return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to unseal payload.' }, 503);
          }
          await client.query('COMMIT');
          return jsonResponse({ ...ready, idempotencyKey: existing.idempotency_key }, 200);
        }

        if (existing.dispatch_started_at !== null) {
          await client.query('ROLLBACK');
          if (req.attemptNumber < EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
            const retryAt =
              existing.retry_eligible_at ??
              computeRetryEligibleAt(req.attemptNumber, existing.outcome_recorded_at ?? txNow, claim.expires_at) ??
              claim.expires_at;
            return jsonResponse(
              InternalClaimCheckV2DispatchStartedNextTurnErrorSchema.parse({
                success: false,
                code: 'TURN_DISPATCH_ALREADY_STARTED',
                message: 'Attempt already dispatched; advance to next retry turn.',
                attemptNumber: req.attemptNumber,
                nextAttemptNumber: req.attemptNumber + 1,
                retryEligibleAt: toIso(retryAt),
              }),
              409
            );
          }
          return jsonResponse(
            InternalClaimCheckV2DispatchCapReachedErrorSchema.parse({
              success: false,
              code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
              message: 'Turn 5 already dispatched; webhook/provider reconciliation only.',
              attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
              reconciliationOnly: true,
              nextAttemptNumber: null,
            }),
            409
          );
        }

        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2LeaseContentionErrorSchema.parse({
            success: false,
            code: 'LEASE_ALREADY_HELD',
            message: 'Delivery turn lease already created; use TAKE_OVER if expired/released or REPLAY_LEASE.',
            leaseExpiresAt: toIso(existing.lease_expires_at ?? txNow),
          }),
          409
        );
      }

      if (rec.action === 'TAKE_OVER') {
        const parsedTakeOver = InternalClaimCheckConsumeTakeOverRequestSchema.safeParse(rawJson);
        if (!parsedTakeOver.success) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid TAKE_OVER payload.' }, 400);
        }
        const req = parsedTakeOver.data;
        const turnRes = await client.query<TurnRow>(
          'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR UPDATE',
          [req.claimId, req.attemptNumber]
        );
        const turn = turnRes.rows[0];
        if (!turn) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2GenericErrorSchema.parse({
              success: false,
              code: 'TURN_NOT_FOUND',
              message: 'Cannot take over non-existent turn; use ACQUIRE.',
            }),
            409
          );
        }

        // Idempotent TAKE_OVER ack replay
        if (
          turn.status === 'IN_FLIGHT' &&
          turn.last_acquisition_id === req.acquisitionId &&
          turn.worker_id === req.workerId &&
          turn.dispatch_started_at === null &&
          turn.released_at === null &&
          turn.lease_expires_at !== null &&
          txNow < turn.lease_expires_at
        ) {
          const ready = buildConsumePayloadResponse(claim, turn.lease_epoch, turn.lease_token!, turn.lease_expires_at);
          if (!ready || !('leaseToken' in ready)) {
            await client.query('ROLLBACK');
            return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Decrypt error.' }, 503);
          }
          await client.query('COMMIT');
          return jsonResponse({ ...ready, idempotencyKey: turn.idempotency_key }, 200);
        }

        if (turn.status !== 'IN_FLIGHT') {
          await client.query('ROLLBACK');
          if (turn.dispatch_started_at !== null || turn.status === 'UNKNOWN_OUTCOME' || turn.status === 'RETRYABLE_FAILED') {
            if (req.attemptNumber < EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
              const retryAt =
                turn.retry_eligible_at ??
                computeRetryEligibleAt(req.attemptNumber, turn.outcome_recorded_at ?? txNow, claim.expires_at) ??
                claim.expires_at;
              return jsonResponse(
                InternalClaimCheckV2DispatchStartedNextTurnErrorSchema.parse({
                  success: false,
                  code: 'TURN_DISPATCH_ALREADY_STARTED',
                  message: 'Attempt finished/dispatched; schedule next turn.',
                  attemptNumber: req.attemptNumber,
                  nextAttemptNumber: req.attemptNumber + 1,
                  retryEligibleAt: toIso(retryAt),
                }),
                409
              );
            }
            return jsonResponse(
              InternalClaimCheckV2DispatchCapReachedErrorSchema.parse({
                success: false,
                code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
                message: 'Attempt 5 finished/dispatched; reconciliation only.',
                attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
                reconciliationOnly: true,
                nextAttemptNumber: null,
              }),
              409
            );
          }
          return jsonResponse(
            InternalClaimCheckV2GenericErrorSchema.parse({
              success: false,
              code: 'TURN_NOT_FOUND',
              message: 'Turn is no longer IN_FLIGHT.',
            }),
            409
          );
        }

        // Still actively held & unreleased -> refuse TAKE_OVER (409 LEASE_STILL_ACTIVE)
        if (turn.released_at === null && turn.lease_expires_at !== null && txNow < turn.lease_expires_at) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2LeaseContentionErrorSchema.parse({
              success: false,
              code: 'LEASE_STILL_ACTIVE',
              message: 'Current worker lease is still active and unreleased.',
              leaseExpiresAt: toIso(turn.lease_expires_at),
            }),
            409
          );
        }

        // Dispatch ALREADY authorized before interruption -> transition turn to UNKNOWN_OUTCOME and return R2b 409!
        if (turn.dispatch_started_at !== null) {
          const retryEligibleAt = computeRetryEligibleAt(req.attemptNumber, txNow, claim.expires_at);
          await client.query(
            `UPDATE "claim_check_delivery_turns"
                SET "status" = 'UNKNOWN_OUTCOME',
                    "outcome_recorded_at" = $3::timestamptz,
                    "retry_eligible_at" = $4::timestamptz,
                    "outcome_code" = 'INTERRUPTED_AFTER_AUTHORIZE',
                    "provider_call_initiated" = true,
                    "updated_at" = $3::timestamptz
              WHERE "claim_id" = $1 AND "attempt_number" = $2`,
            [req.claimId, req.attemptNumber, txNow, retryEligibleAt]
          );
          await client.query('COMMIT');
          if (req.attemptNumber < EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
            return jsonResponse(
              InternalClaimCheckV2DispatchStartedNextTurnErrorSchema.parse({
                success: false,
                code: 'TURN_DISPATCH_ALREADY_STARTED',
                message: 'Previous worker had already authorized provider send; closed turn as UNKNOWN_OUTCOME.',
                attemptNumber: req.attemptNumber,
                nextAttemptNumber: req.attemptNumber + 1,
                retryEligibleAt: toIso(retryEligibleAt ?? claim.expires_at),
              }),
              409
            );
          }
          return jsonResponse(
            InternalClaimCheckV2DispatchCapReachedErrorSchema.parse({
              success: false,
              code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
              message: 'Attempt 5 had already authorized send; enter reconciliation-only mode.',
              attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
              reconciliationOnly: true,
              nextAttemptNumber: null,
            }),
            409
          );
        }

        // Valid TAKE_OVER (W1 released OR lease expired with dispatch_started_at IS NULL):
        // Increment lease_epoch, rotate lease_token, clear released_at = NULL atomically!
        const nextEpoch = turn.lease_epoch + 1;
        const nextLeaseToken = generateUUIDv7(txNow.getTime());
        await client.query(
          `UPDATE "claim_check_delivery_turns"
              SET "worker_id" = $3,
                  "lease_epoch" = $4,
                  "lease_token" = $5,
                  "lease_expires_at" = $6::timestamptz,
                  "last_acquisition_id" = $7,
                  "released_at" = NULL,
                  "updated_at" = $8::timestamptz
            WHERE "claim_id" = $1 AND "attempt_number" = $2`,
          [req.claimId, req.attemptNumber, req.workerId, nextEpoch, nextLeaseToken, newLeaseExpires, req.acquisitionId, txNow]
        );
        await client.query(
          'UPDATE "claim_check_payloads" SET "consume_count" = "consume_count" + 1, "last_consumed_at" = $2::timestamptz WHERE "claim_id" = $1',
          [req.claimId, txNow]
        );
        const ready = buildConsumePayloadResponse(claim, nextEpoch, nextLeaseToken, newLeaseExpires);
        if (!ready || !('leaseToken' in ready)) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Decrypt error.' }, 503);
        }
        await client.query('COMMIT');
        ctx.logStep('claim_check_take_over', performance.now() - started, 'TOOK_OVER', 'ok');
        return jsonResponse({ ...ready, idempotencyKey: turn.idempotency_key }, 200);
      }

      if (rec.action === 'REPLAY_LEASE') {
        const parsedReplay = InternalClaimCheckConsumeReplayLeaseRequestSchema.safeParse(rawJson);
        if (!parsedReplay.success) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid REPLAY_LEASE payload.' }, 400);
        }
        const req = parsedReplay.data;
        const turnRes = await client.query<TurnRow>(
          'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR SHARE',
          [req.claimId, req.attemptNumber]
        );
        const turn = turnRes.rows[0];
        if (!turn || !isActiveTurnLeaseValid(turn, req.workerId, req.leaseEpoch, req.leaseToken, txNow)) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2StaleLeaseErrorSchema.parse({
              success: false,
              code: 'STALE_WORKER_LEASE',
              message: 'Worker lease is stale, released, or expired.',
            }),
            409
          );
        }
        const ready = buildConsumePayloadResponse(claim, turn.lease_epoch, turn.lease_token!, turn.lease_expires_at!);
        if (!ready || !('leaseToken' in ready)) {
          await client.query('ROLLBACK');
          return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Decrypt error.' }, 503);
        }
        await client.query('COMMIT');
        return jsonResponse({ ...ready, idempotencyKey: turn.idempotency_key }, 200);
      }

      await client.query('ROLLBACK');
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Unsupported consume action.' }, 400);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Claim Check DB failure.' }, 503);
    } finally {
      client.release();
    }
  };

  const authorizeSend: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Malformed JSON body.' }, 400);
    }

    const parsed = InternalClaimCheckAuthorizeSendRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid authorize-send payload.' }, 400);
    }
    const req = parsed.data;
    const resolvedNow = now ? now() : undefined;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { claim, ecr, verifStatus } = await loadLockedClaimContext(client, req.claimId, resolvedNow);
      if (!claim || claim.purpose === 'EMAIL_VERIFICATION') {
        await client.query('ROLLBACK');
        if (claim?.purpose === 'EMAIL_VERIFICATION') {
          return jsonResponse(
            InternalClaimCheckV2GenericErrorSchema.parse({
              success: false,
              code: 'PROTOCOL_VERSION_MISMATCH',
              message: 'A-02 v1 does not use v2 authorize-send.',
            }),
            400
          );
        }
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Claim check payload not found.',
          }),
          410
        );
      }

      if (!isBackingChallengeActiveForClaim(claim, ecr, verifStatus)) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Email change claim is expired or revoked.',
          }),
          410
        );
      }

      const turnRes = await client.query<TurnRow>(
        'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR UPDATE',
        [req.claimId, req.attemptNumber]
      );
      const turn = turnRes.rows[0];
      if (!turn) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2GenericErrorSchema.parse({
            success: false,
            code: 'TURN_NOT_FOUND',
            message: 'Delivery turn not found.',
          }),
          404
        );
      }

      const txNow = claim.tx_now;

      // R2a lost-ACK idempotent reconciliation: same (worker, lease, dispatchAttemptId) returns reconciliation without granting duplicate send!
      if (
        turn.dispatch_started_at !== null &&
        turn.dispatch_id === req.dispatchAttemptId &&
        turn.worker_id === req.workerId &&
        turn.lease_epoch === req.leaseEpoch &&
        turn.lease_token === req.leaseToken
      ) {
        await client.query('COMMIT');
        return jsonResponse(
          InternalClaimCheckAuthorizeSendResponseSchema.parse({
            authorizedToSend: false,
            alreadyDispatched: true,
            reasonCode: 'DISPATCH_ALREADY_AUTHORIZED',
            reconciliation: {
              claimId: turn.claim_id,
              attemptNumber: turn.attempt_number,
              dispatchAttemptId: turn.dispatch_id,
              dispatchStartedAt: toIso(turn.dispatch_started_at),
              turnStatus: turn.status as ClaimCheckDeliveryTurnStatus,
              providerMessageId: turn.provider_message_id ?? null,
              nextRetryAllowedAt: turn.retry_eligible_at ? toIso(turn.retry_eligible_at) : null,
            },
          }),
          200
        );
      }

      if (turn.dispatch_started_at !== null) {
        await client.query('ROLLBACK');
        if (req.attemptNumber < EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
          const retryAt =
            turn.retry_eligible_at ??
            computeRetryEligibleAt(req.attemptNumber, turn.outcome_recorded_at ?? txNow, claim.expires_at) ??
            claim.expires_at;
          return jsonResponse(
            InternalClaimCheckV2DispatchStartedNextTurnErrorSchema.parse({
              success: false,
              code: 'TURN_DISPATCH_ALREADY_STARTED',
              message: 'Attempt already dispatched under another dispatchAttemptId.',
              attemptNumber: req.attemptNumber,
              nextAttemptNumber: req.attemptNumber + 1,
              retryEligibleAt: toIso(retryAt),
            }),
            409
          );
        }
        return jsonResponse(
          InternalClaimCheckV2DispatchCapReachedErrorSchema.parse({
            success: false,
            code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
            message: 'Attempt 5 dispatch already authorized; reconciliation only.',
            attemptNumber: EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
            reconciliationOnly: true,
            nextAttemptNumber: null,
          }),
          409
        );
      }

      if (!isActiveTurnLeaseValid(turn, req.workerId, req.leaseEpoch, req.leaseToken, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2StaleLeaseErrorSchema.parse({
            success: false,
            code: 'STALE_WORKER_LEASE',
            message: 'Lease is invalid, expired, or released.',
          }),
          409
        );
      }

      const leaseExpiresAt = turn.lease_expires_at!;
      const dispatchDeadlineAt = new Date(Math.min(leaseExpiresAt.getTime(), claim.expires_at.getTime()));
      const remainingBudgetMs = Math.max(0, dispatchDeadlineAt.getTime() - txNow.getTime());

      await client.query(
        `UPDATE "claim_check_delivery_turns"
            SET "dispatch_id" = $3,
                "dispatch_started_at" = $4::timestamptz,
                "updated_at" = $4::timestamptz
          WHERE "claim_id" = $1 AND "attempt_number" = $2`,
        [req.claimId, req.attemptNumber, req.dispatchAttemptId, txNow]
      );
      await client.query('COMMIT');

      const granted = InternalClaimCheckAuthorizeSendResponseSchema.parse({
        authorizedToSend: true,
        alreadyDispatched: false,
        claimId: turn.claim_id,
        attemptNumber: turn.attempt_number,
        leaseEpoch: turn.lease_epoch,
        dispatchAttemptId: req.dispatchAttemptId,
        dispatchStartedAt: toIso(txNow),
        dbNow: toIso(txNow),
        leaseExpiresAt: toIso(leaseExpiresAt),
        claimExpiresAt: toIso(claim.expires_at),
        dispatchDeadlineAt: toIso(dispatchDeadlineAt),
        remainingBudgetMs,
        idempotencyKey: turn.idempotency_key,
      });
      ctx.logStep('claim_check_authorize_send', performance.now() - started, 'AUTHORIZED', 'ok');
      return jsonResponse(granted, 200);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to authorize send.' }, 503);
    } finally {
      client.release();
    }
  };

  const release: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Malformed JSON body.' }, 400);
    }

    const parsed = InternalClaimCheckReleaseRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid release payload.' }, 400);
    }
    const req = parsed.data;
    const resolvedNow = now ? now() : undefined;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { claim } = await loadLockedClaimContext(client, req.claimId, resolvedNow);
      if (!claim) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Claim not found.',
          }),
          410
        );
      }

      const turnRes = await client.query<TurnRow>(
        'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR UPDATE',
        [req.claimId, req.attemptNumber]
      );
      const turn = turnRes.rows[0];
      if (!turn) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2GenericErrorSchema.parse({
            success: false,
            code: 'TURN_NOT_FOUND',
            message: 'Turn not found.',
          }),
          404
        );
      }

      if (
        turn.worker_id !== req.workerId ||
        turn.lease_epoch !== req.leaseEpoch ||
        turn.lease_token !== req.leaseToken ||
        turn.status !== 'IN_FLIGHT'
      ) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2StaleLeaseErrorSchema.parse({
            success: false,
            code: 'STALE_WORKER_LEASE',
            message: 'Cannot release stale or non-IN_FLIGHT lease.',
          }),
          409
        );
      }

      if (turn.released_at !== null) {
        await client.query('COMMIT');
        return jsonResponse(
          InternalClaimCheckReleaseResponseSchema.parse({
            released: true,
            alreadyReleasedReplay: true,
            claimId: turn.claim_id,
            attemptNumber: turn.attempt_number,
            leaseEpoch: turn.lease_epoch,
            releasedAt: toIso(turn.released_at),
          }),
          200
        );
      }

      if (turn.lease_expires_at !== null && claim.tx_now >= turn.lease_expires_at) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2StaleLeaseErrorSchema.parse({
            success: false,
            code: 'STALE_WORKER_LEASE',
            message: 'Cannot release already-expired lease.',
          }),
          409
        );
      }

      await client.query(
        `UPDATE "claim_check_delivery_turns"
            SET "released_at" = $3::timestamptz,
                "updated_at" = $3::timestamptz
          WHERE "claim_id" = $1 AND "attempt_number" = $2`,
        [req.claimId, req.attemptNumber, claim.tx_now]
      );
      await client.query('COMMIT');
      ctx.logStep('claim_check_release', performance.now() - started, 'RELEASED', 'ok');
      return jsonResponse(
        InternalClaimCheckReleaseResponseSchema.parse({
          released: true,
          alreadyReleasedReplay: false,
          claimId: turn.claim_id,
          attemptNumber: turn.attempt_number,
          leaseEpoch: turn.lease_epoch,
          releasedAt: toIso(claim.tx_now),
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Release failed.' }, 503);
    } finally {
      client.release();
    }
  };

  const turnOutcome: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Malformed JSON body.' }, 400);
    }

    const parsed = InternalClaimCheckTurnOutcomeRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ success: false, code: 'BAD_REQUEST', message: 'Invalid turn-outcome payload.' }, 400);
    }
    const req = parsed.data;
    const resolvedNow = now ? now() : undefined;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { claim } = await loadLockedClaimContext(client, req.claimId, resolvedNow);
      if (!claim) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2TerminalErrorSchema.parse({
            success: false,
            code: 'CHALLENGE_EXPIRED_OR_REVOKED',
            message: 'Claim not found.',
          }),
          410
        );
      }

      const turnRes = await client.query<TurnRow>(
        'SELECT * FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = $2 FOR UPDATE',
        [req.claimId, req.attemptNumber]
      );
      const turn = turnRes.rows[0];
      if (!turn) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2GenericErrorSchema.parse({
            success: false,
            code: 'TURN_NOT_FOUND',
            message: 'Turn not found.',
          }),
          404
        );
      }

      // Separate idempotent receipt replay cleanly from new state commit!
      if (turn.status !== 'IN_FLIGHT') {
        if (
          turn.worker_id === req.workerId &&
          turn.lease_epoch === req.leaseEpoch &&
          turn.lease_token === req.leaseToken &&
          turn.status === req.outcome &&
          turn.provider_call_initiated === req.providerCallInitiated
        ) {
          await client.query('COMMIT');
          return jsonResponse(
            InternalClaimCheckTurnOutcomeResponseSchema.parse({
              recorded: true,
              alreadyCommittedReplay: true,
              claimId: turn.claim_id,
              attemptNumber: turn.attempt_number,
              leaseEpoch: turn.lease_epoch,
              turnStatus: turn.status as ClaimCheckDeliveryTurnStatus,
              outcomeRecordedAt: toIso(turn.outcome_recorded_at ?? claim.tx_now),
              nextRetryAllowedAt: turn.retry_eligible_at ? toIso(turn.retry_eligible_at) : null,
            }),
            200
          );
        }

        if (turn.worker_id === req.workerId && turn.lease_epoch === req.leaseEpoch && turn.lease_token === req.leaseToken) {
          await client.query('ROLLBACK');
          return jsonResponse(
            InternalClaimCheckV2GenericErrorSchema.parse({
              success: false,
              code: 'CONFLICTING_TURN_OUTCOME',
              message: 'Turn already closed with a different outcome.',
            }),
            409
          );
        }

        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2StaleLeaseErrorSchema.parse({
            success: false,
            code: 'STALE_WORKER_LEASE',
            message: 'Turn already closed by another lease epoch.',
          }),
          409
        );
      }

      const txNow = claim.tx_now;
      if (!isActiveTurnLeaseValid(turn, req.workerId, req.leaseEpoch, req.leaseToken, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2StaleLeaseErrorSchema.parse({
            success: false,
            code: 'STALE_WORKER_LEASE',
            message: 'Worker lease expired, released, or superseded.',
          }),
          409
        );
      }

      if (!req.providerCallInitiated && req.outcome === 'SUCCEEDED') {
        await client.query('ROLLBACK');
        return jsonResponse(
          InternalClaimCheckV2GenericErrorSchema.parse({
            success: false,
            code: 'CONFLICTING_TURN_OUTCOME',
            message: 'SUCCEEDED requires providerCallInitiated=true.',
          }),
          400
        );
      }

      const retryEligibleAt =
        req.outcome === 'RETRYABLE_FAILED' || req.outcome === 'UNKNOWN_OUTCOME'
          ? computeRetryEligibleAt(req.attemptNumber, txNow, claim.expires_at)
          : null;

      await client.query(
        `UPDATE "claim_check_delivery_turns"
            SET "status" = $3,
                "dispatch_outcome" = $3,
                "provider_message_id" = COALESCE($4, "provider_message_id"),
                "outcome_recorded_at" = $5::timestamptz,
                "retry_eligible_at" = $6::timestamptz,
                "outcome_code" = $7,
                "provider_call_initiated" = $8,
                "updated_at" = $5::timestamptz
          WHERE "claim_id" = $1 AND "attempt_number" = $2`,
        [
          req.claimId,
          req.attemptNumber,
          req.outcome,
          req.providerMessageId ?? null,
          txNow,
          retryEligibleAt,
          req.outcomeCode,
          req.providerCallInitiated,
        ]
      );
      await client.query('COMMIT');
      ctx.logStep('claim_check_turn_outcome', performance.now() - started, req.outcome, 'ok');
      return jsonResponse(
        InternalClaimCheckTurnOutcomeResponseSchema.parse({
          recorded: true,
          alreadyCommittedReplay: false,
          claimId: turn.claim_id,
          attemptNumber: turn.attempt_number,
          leaseEpoch: turn.lease_epoch,
          turnStatus: req.outcome,
          outcomeRecordedAt: toIso(txNow),
          nextRetryAllowedAt: retryEligibleAt ? toIso(retryEligibleAt) : null,
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ success: false, code: 'SERVICE_UNAVAILABLE', message: 'Failed to record turn outcome.' }, 503);
    } finally {
      client.release();
    }
  };

  return { consume, authorizeSend, release, turnOutcome };
}

/**
 * Composes A-02 v1 Claim Check consumer (verification-crypto `v1:` + email_verification_challenges)
 * with A-04 v2 Claim Check state machine (`ACQUIRE` | `TAKE_OVER` | `REPLAY_LEASE` | A-04 harness v1).
 */
export function createComposedClaimCheckConsumeHandler(deps: {
  pool: pg.Pool;
  a02Consume?: IdentityRouteHandler;
  a04Consume: IdentityRouteHandler;
}): IdentityRouteHandler {
  const { pool, a02Consume, a04Consume } = deps;
  return async (ctx: IdentityRouteContext): Promise<Response> => {
    let body: { claimId?: unknown; action?: unknown; workerId?: unknown } | null = null;
    try {
      const parsed = JSON.parse(ctx.bodyBuffer.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as { claimId?: unknown; action?: unknown; workerId?: unknown };
      }
    } catch {
      // Let downstream validator return 400 malformed JSON.
    }

    if (body && ('action' in body || 'workerId' in body)) {
      return a04Consume(ctx);
    }

    if (a02Consume && body && typeof body.claimId === 'string') {
      const rowRes = await pool.query<{ purpose: string; encrypted_payload: string | null }>(
        'SELECT "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "claim_id" = $1 LIMIT 1',
        [body.claimId]
      );
      const row = rowRes.rows[0];
      if (!row || (row.purpose === 'EMAIL_VERIFICATION' && !row.encrypted_payload?.startsWith('v2gcm:'))) {
        return a02Consume(ctx);
      }
    }

    return a04Consume(ctx);
  };
}
