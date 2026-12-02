import type pg from 'pg';
import {
  normalizeAndValidateOtpCode,
  normalizeAndValidateRecoveryEmail,
  OTP_MAX_FAILED_ATTEMPTS,
  PasswordRecoveryVerifyOtpRequestSchema,
  type PasswordRecoveryVerifyOtpResponse,
} from '@platform/contracts';
import type { IdentityRecoveryConfig } from '../recovery-config.ts';
import {
  computeEmailHmacHex,
  computeIpHmacHex,
  verifyOtpHmacConstantTime,
} from '../infrastructure/crypto/otp-crypto.ts';
import { issueResetGrantToken } from '../infrastructure/crypto/reset-token.ts';
import { PasswordRecoveryRedisRateLimiter } from '../infrastructure/rate-limiter.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

export interface VerifyOtpParams {
  rawBody: unknown;
  clientIp: string;
  requestId: string;
  actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
}

export type VerifyOtpResult =
  | { ok: true; status: 200; body: PasswordRecoveryVerifyOtpResponse }
  | {
      ok: false;
      status: 400 | 429 | 503;
      code:
        | 'INVALID_EMAIL_FORMAT'
        | 'INVALID_OTP_FORMAT'
        | 'INVALID_OR_EXPIRED_OTP'
        | 'RATE_LIMIT_EXCEEDED'
        | 'SERVICE_UNAVAILABLE';
      body: { success: false; code: string; message: string };
      retryAfterSeconds?: number;
    };

export interface VerifyOtpUseCaseHooks {
  onBeforeTxBCommit?: (info: { requestId: string; verificationId: string }) => Promise<void> | void;
  onAfterTxAMarkerCommit?: (info: { requestId: string; verificationId: string }) => Promise<void> | void;
  onBeforeAuditDenialInsert?: (info: { requestId: string; verificationId: string }) => Promise<void> | void;
  onBeforeAuditSuccessInsert?: (info: { requestId: string; verificationId: string }) => Promise<void> | void;
}

class Aud03SourcePersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Aud03SourcePersistenceError';
  }
}

export class VerifyOtpUseCase {
  private readonly pool: pg.Pool;
  private readonly recoveryConfig: IdentityRecoveryConfig;
  private readonly rateLimiter: PasswordRecoveryRedisRateLimiter;
  private readonly hooks: VerifyOtpUseCaseHooks;

  constructor(
    pool: pg.Pool,
    recoveryConfig: IdentityRecoveryConfig,
    rateLimiter: PasswordRecoveryRedisRateLimiter,
    hooks: VerifyOtpUseCaseHooks = {}
  ) {
    this.pool = pool;
    this.recoveryConfig = recoveryConfig;
    this.rateLimiter = rateLimiter;
    this.hooks = hooks;
  }

  private err400(code: 'INVALID_EMAIL_FORMAT' | 'INVALID_OTP_FORMAT' | 'INVALID_OR_EXPIRED_OTP', message: string): VerifyOtpResult {
    return { ok: false, status: 400, code, body: { success: false, code, message } };
  }

  private neutral400(): VerifyOtpResult {
    return this.err400(
      'INVALID_OR_EXPIRED_OTP',
      'Mã OTP không hợp lệ hoặc đã hết hạn.'
    );
  }

  private err503(): VerifyOtpResult {
    return {
      ok: false,
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      body: {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang bận, vui lòng thử lại sau ít phút.',
      },
    };
  }

  private runDummyOtpCompare(candidateOtp: string): void {
    verifyOtpHmacConstantTime({
      keyRing: this.recoveryConfig.otpHmacKeys,
      otpHmacKeyId: undefined,
      verificationId: '00000000-0000-7000-8000-000000000000',
      candidateRawOtp: candidateOtp,
      storedOtpHmacHex: undefined,
    });
  }

  async execute(params: VerifyOtpParams): Promise<VerifyOtpResult> {
    const wire = PasswordRecoveryVerifyOtpRequestSchema.safeParse(params.rawBody);
    if (!wire.success) {
      // Distinguish bad OTP shape vs bad email shape
      const rawObj = (params.rawBody ?? {}) as Record<string, unknown>;
      if (typeof rawObj.otpCode === 'string' && rawObj.otpCode.trim().length > 16) {
        return this.err400('INVALID_OTP_FORMAT', 'Mã OTP phải gồm đúng 6 chữ số (ví dụ: 012345).');
      }
      return this.err400('INVALID_EMAIL_FORMAT', 'Định dạng địa chỉ email không hợp lệ.');
    }

    let canonicalEmail: string;
    try {
      canonicalEmail = normalizeAndValidateRecoveryEmail({ email: wire.data.email }).email;
    } catch {
      return this.err400('INVALID_EMAIL_FORMAT', 'Định dạng địa chỉ email không hợp lệ.');
    }

    let candidateOtp: string;
    try {
      candidateOtp = normalizeAndValidateOtpCode(wire.data.otpCode);
    } catch {
      return this.err400('INVALID_OTP_FORMAT', 'Mã OTP phải gồm đúng 6 chữ số (ví dụ: 012345).');
    }

    // (0) Redis quota uniformly 15/IP and 10/email (existing or unknown accounts)
    const quota = await this.rateLimiter.checkAndConsumeVerifyOtp({
      clientIp: params.clientIp,
      canonicalEmail,
    });
    if (!quota.allowed) {
      if (quota.status === 429) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: quota.retryAfterSeconds ?? 60,
          body: {
            success: false,
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Bạn đã nhập sai hoặc gửi yêu cầu quá nhiều lần. Vui lòng thử lại sau.',
          },
        };
      }
      return this.err503();
    }

    const emailHmac = computeEmailHmacHex(this.recoveryConfig.emailHmacKey, canonicalEmail);
    const ipHmac = computeIpHmacHex(this.recoveryConfig.emailHmacKey, params.clientIp);

    // (2) Tx A1: PRE-BRANCH durable intake marker RECEIVED (shared failure -> 503)
    const intakeRowId = generateUUIDv7();
    try {
      await this.pool.query(
        `INSERT INTO password_recovery_verify_intakes (
           id, request_id, email_hmac, canonical_ip_hmac, verification_id, user_id, marker_status, expires_at
         )
         VALUES (
           $1::uuid, $2::varchar, $3::char(64), $4::char(64), NULL, NULL, 'RECEIVED',
           clock_timestamp() + interval '15 minutes'
         )`,
        [intakeRowId, params.requestId, emailHmac, ipHmac]
      );
    } catch {
      return this.err503();
    }

    // Post-intake lookup without lock
    let lookupRow: { user_id: string; verification_id: string | null } | undefined;
    try {
      const lookupRes = await this.pool.query<{ user_id: string; verification_id: string | null }>(
        `SELECT u.id AS user_id, v.id AS verification_id
         FROM users u
         LEFT JOIN verifications v
           ON v.user_id = u.id AND v.purpose = 'PASSWORD_RESET' AND v.status = 'PENDING'
         WHERE LOWER(TRIM(u.email)) = $1
         LIMIT 1`,
        [canonicalEmail]
      );
      lookupRow = lookupRes.rows[0];
    } catch {
      // H1: post-branch DB error returns neutral 400
      return this.neutral400();
    }

    if (!lookupRow || !lookupRow.verification_id) {
      this.runDummyOtpCompare(candidateOtp);
      await this.pool
        .query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'NO_ACTIVE_CYCLE', resolved_at = clock_timestamp()
           WHERE request_id = $1::varchar AND marker_status = 'RECEIVED'`,
          [params.requestId]
        )
        .catch(() => undefined);
      return this.neutral400();
    }

    const { user_id: userId, verification_id: verificationId } = lookupRow;

    // (3) Tx A2 (R2): Persist PROCESSING_OTP marker BEFORE comparing OTP
    const txA2 = await this.pool.connect();
    let txA2CanProceed = false;
    try {
      await txA2.query('BEGIN');

      const uRes = await txA2.query<{
        id: string;
        email: string;
        email_version: number;
        status: string;
        security_locked_at: Date | null;
      }>(
        `SELECT id, email, email_version, status, security_locked_at
         FROM users WHERE id = $1::uuid FOR UPDATE`,
        [userId]
      );
      const user = uRes.rows[0];

      const vRes = await txA2.query<{
        id: string;
        status: string | null;
        attempt_count: number | null;
        target_email: string | null;
        target_email_version: number | null;
        expired: boolean;
        before_security_lock: boolean;
      }>(
        `SELECT
           v.id, v.status, v.attempt_count, v.target_email, v.target_email_version,
           v.expires_at <= clock_timestamp() AS expired,
           (v.issued_at <= COALESCE($2::timestamptz, '-infinity'::timestamptz)) AS before_security_lock
         FROM verifications v
         WHERE v.id = $1::uuid FOR UPDATE`,
        [verificationId, user?.security_locked_at ?? null]
      );
      const verif = vRes.rows[0];

      await txA2.query(
        `SELECT id FROM password_recovery_claim_check_payloads WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' FOR UPDATE`,
        [verificationId]
      );
      await txA2.query(
        `SELECT id FROM password_recovery_reset_grants WHERE user_id = $1::uuid AND status = 'ACTIVE' FOR UPDATE`,
        [userId]
      );

      // Check R2 unresolved marker on this verificationId
      const existingMarker = await txA2.query<{ request_id: string; marker_status: string }>(
        `SELECT request_id, marker_status
         FROM password_recovery_verify_intakes
         WHERE verification_id = $1::uuid
           AND marker_status IN ('PROCESSING_OTP', 'QUARANTINED')
         FOR UPDATE`,
        [verificationId]
      );

      if (existingMarker.rows.length > 0) {
        this.runDummyOtpCompare(candidateOtp);
        await txA2.query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'REJECTED_NON_ATTEMPT_CAUSE', resolved_at = clock_timestamp()
           WHERE request_id = $1::varchar`,
          [params.requestId]
        );
        await txA2.query('COMMIT');
        return this.neutral400();
      }

      const cycleEligible =
        Boolean(user) &&
        (user!.status === 'ACTIVE' || user!.status === 'PENDING_CLOSURE') &&
        Boolean(verif) &&
        verif!.status === 'PENDING' &&
        (verif!.attempt_count ?? 0) < OTP_MAX_FAILED_ATTEMPTS &&
        !verif!.expired &&
        !verif!.before_security_lock &&
        verif!.target_email === user!.email &&
        verif!.target_email_version === user!.email_version;

      if (!cycleEligible) {
        if (verif && verif.status === 'PENDING' && user) {
          const revokeReason =
            user.status === 'LOCKED'
              ? 'USER_LOCKED'
              : user.status === 'DELETED'
                ? 'USER_DELETED'
                : verif.target_email !== user.email || verif.target_email_version !== user.email_version
                  ? 'EMAIL_CHANGED'
                  : verif.before_security_lock
                    ? 'POST_UNLOCK_GUARD'
                    : null;

          if (revokeReason) {
            await txA2.query(
              `UPDATE verifications SET status = 'REVOKED', revocation_reason = $2::varchar, updated_at = clock_timestamp() WHERE id = $1::uuid`,
              [verificationId, revokeReason]
            );
            await txA2.query(
              `UPDATE password_recovery_claim_check_payloads SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp() WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
              [verificationId]
            );
          } else if (verif.expired) {
            await txA2.query(
              `UPDATE password_recovery_claim_check_payloads SET status = 'EXPIRED', encrypted_payload = NULL, revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
              [verificationId]
            );
          }
        }
        this.runDummyOtpCompare(candidateOtp);
        await txA2.query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'NO_ACTIVE_CYCLE', resolved_at = clock_timestamp()
           WHERE request_id = $1::varchar`,
          [params.requestId]
        );
        await txA2.query('COMMIT');
        return this.neutral400();
      }

      // Write durable PROCESSING_OTP marker BEFORE comparing OTP!
      await txA2.query(
        `UPDATE password_recovery_verify_intakes
         SET verification_id = $2::uuid, user_id = $3::uuid, marker_status = 'PROCESSING_OTP'
         WHERE request_id = $1::varchar AND marker_status = 'RECEIVED'`,
        [params.requestId, verificationId, userId]
      );

      await txA2.query('COMMIT');
      txA2CanProceed = true;
    } catch {
      await txA2.query('ROLLBACK').catch(() => undefined);
      await this.pool
        .query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'REJECTED_NON_ATTEMPT_CAUSE', resolved_at = clock_timestamp()
           WHERE request_id = $1::varchar AND marker_status = 'RECEIVED'`,
          [params.requestId]
        )
        .catch(() => undefined);
      return this.neutral400();
    } finally {
      txA2.release();
    }

    if (!txA2CanProceed) {
      return this.neutral400();
    }

    if (this.hooks.onAfterTxAMarkerCommit) {
      try {
        await this.hooks.onAfterTxAMarkerCommit({ requestId: params.requestId, verificationId });
      } catch {
        await this.quarantineStaleMarker(params.requestId, verificationId);
        return this.neutral400();
      }
    }

    // (4) Tx B: Re-acquire locks (1)..(4) + verify_intakes(requestId), compare OTP, write result + audit + mark RESOLVED
    const actorScope = `ACT-GUEST/${params.actorSource}`;
    const txB = await this.pool.connect();
    let matchedOtpBeforeCommit = false;
    try {
      await txB.query('BEGIN');

      const uRes = await txB.query<{
        id: string;
        email: string;
        email_version: number;
        status: string;
        security_locked_at: Date | null;
      }>(
        `SELECT id, email, email_version, status, security_locked_at
         FROM users WHERE id = $1::uuid FOR UPDATE`,
        [userId]
      );
      const user = uRes.rows[0];

      const vRes = await txB.query<{
        id: string;
        status: string | null;
        attempt_count: number | null;
        otp_hmac_key_id: string | null;
        otp_hmac: string | null;
        target_email: string | null;
        target_email_version: number | null;
        expired: boolean;
        before_security_lock: boolean;
      }>(
        `SELECT
           v.id, v.status, v.attempt_count, v.otp_hmac_key_id, v.otp_hmac,
           v.target_email, v.target_email_version,
           v.expires_at <= clock_timestamp() AS expired,
           (v.issued_at <= COALESCE($2::timestamptz, '-infinity'::timestamptz)) AS before_security_lock
         FROM verifications v
         WHERE v.id = $1::uuid FOR UPDATE`,
        [verificationId, user?.security_locked_at ?? null]
      );
      const verif = vRes.rows[0];

      await txB.query(
        `SELECT id FROM password_recovery_claim_check_payloads WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' FOR UPDATE`,
        [verificationId]
      );
      await txB.query(
        `SELECT id FROM password_recovery_reset_grants WHERE user_id = $1::uuid AND status = 'ACTIVE' FOR UPDATE`,
        [userId]
      );

      const markerRes = await txB.query<{ marker_status: string; verification_id: string | null }>(
        `SELECT marker_status, verification_id
         FROM password_recovery_verify_intakes
         WHERE request_id = $1::varchar
         FOR UPDATE`,
        [params.requestId]
      );
      const marker = markerRes.rows[0];

      const stillValidForAttempt =
        Boolean(marker) &&
        marker!.marker_status === 'PROCESSING_OTP' &&
        marker!.verification_id === verificationId &&
        Boolean(user) &&
        (user!.status === 'ACTIVE' || user!.status === 'PENDING_CLOSURE') &&
        Boolean(verif) &&
        verif!.status === 'PENDING' &&
        (verif!.attempt_count ?? 0) < OTP_MAX_FAILED_ATTEMPTS &&
        !verif!.expired &&
        !verif!.before_security_lock &&
        verif!.target_email === user!.email &&
        verif!.target_email_version === user!.email_version;

      if (!stillValidForAttempt) {
        this.runDummyOtpCompare(candidateOtp);
        await txB.query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'REJECTED_NON_ATTEMPT_CAUSE', resolved_at = clock_timestamp()
           WHERE request_id = $1::varchar`,
          [params.requestId]
        );
        await txB.query('COMMIT');
        return this.neutral400();
      }

      const otpCheck = verifyOtpHmacConstantTime({
        keyRing: this.recoveryConfig.otpHmacKeys,
        otpHmacKeyId: verif!.otp_hmac_key_id,
        verificationId,
        candidateRawOtp: candidateOtp,
        storedOtpHmacHex: verif!.otp_hmac,
      });

      if (!otpCheck.ok) {
        if (otpCheck.missingKey) {
          // Missing historical key after commit of marker -> quarantine safely, H1 neutral 400
          await txB.query('ROLLBACK');
          await this.quarantineStaleMarker(params.requestId, verificationId);
          return this.neutral400();
        }

        const nextAttempts = (verif!.attempt_count ?? 0) + 1;
        const exhausted = nextAttempts >= OTP_MAX_FAILED_ATTEMPTS;

        if (exhausted) {
          await txB.query(
            `UPDATE verifications
             SET attempt_count = $2::integer, status = 'REVOKED', revocation_reason = 'ATTEMPTS_EXCEEDED', updated_at = clock_timestamp()
             WHERE id = $1::uuid`,
            [verificationId, OTP_MAX_FAILED_ATTEMPTS]
          );
          await txB.query(
            `UPDATE password_recovery_claim_check_payloads
             SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp()
             WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET'`,
            [verificationId]
          );
          await txB.query(
            `UPDATE password_recovery_verify_intakes
             SET marker_status = 'RESOLVED', resolution_outcome = 'ATTEMPTS_EXCEEDED_REVOKED', resolved_at = clock_timestamp()
             WHERE request_id = $1::varchar`,
            [params.requestId]
          );
        } else {
          await txB.query(
            `UPDATE verifications
             SET attempt_count = $2::integer, updated_at = clock_timestamp()
             WHERE id = $1::uuid`,
            [verificationId, nextAttempts]
          );
          await txB.query(
            `UPDATE password_recovery_verify_intakes
             SET marker_status = 'RESOLVED', resolution_outcome = 'WRONG_OTP_RECORDED', resolved_at = clock_timestamp()
             WHERE request_id = $1::varchar`,
            [params.requestId]
          );
        }

        // SAVEPOINT audit_denial preserves attempt count + Claim Check revocation even if audit insert fails
        await txB.query('SAVEPOINT audit_denial');
        try {
          if (this.hooks.onBeforeAuditDenialInsert) {
            await this.hooks.onBeforeAuditDenialInsert({ requestId: params.requestId, verificationId });
          }
          await txB.query(
            `INSERT INTO password_recovery_audit_outbox_events (
               id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
             )
             VALUES (
               $1::uuid, 'PASSWORD_RESET_REJECTED', $2::varchar, $3::uuid, $4::varchar, 'VERIFICATION_OTP',
               $5::uuid, 'DENIED', $6::varchar, clock_timestamp() + interval '30 days'
             )`,
            [
              generateUUIDv7(),
              params.requestId,
              userId,
              actorScope,
              verificationId,
              exhausted ? 'OTP_ATTEMPTS_EXCEEDED' : 'WRONG_OTP',
            ]
          );
          await txB.query('RELEASE SAVEPOINT audit_denial');
        } catch {
          await txB.query('ROLLBACK TO SAVEPOINT audit_denial');
        }

        if (this.hooks.onBeforeTxBCommit) {
          await this.hooks.onBeforeTxBCommit({ requestId: params.requestId, verificationId });
        }
        await txB.query('COMMIT');
        return this.neutral400();
      }

      // Correct OTP: consume OTP, wipe Claim Check, issue single 5m Reset Grant, write mandatory AUD-03
      matchedOtpBeforeCommit = true;
      const grantId = generateUUIDv7();
      const { rawGrantToken, grantTokenHash } = issueResetGrantToken();

      await txB.query(
        `UPDATE verifications
         SET status = 'CONSUMED', consumed_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1::uuid`,
        [verificationId]
      );
      await txB.query(
        `UPDATE password_recovery_claim_check_payloads
         SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp()
         WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET'`,
        [verificationId]
      );
      await txB.query(
        `UPDATE password_recovery_reset_grants
         SET status = 'SUPERSEDED', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE user_id = $1::uuid AND status = 'ACTIVE'`,
        [userId]
      );

      const grantIns = await txB.query<{ grant_expires_iso: string }>(
        `INSERT INTO password_recovery_reset_grants (
           id, otp_verification_id, user_id, target_email, target_email_version, grant_token_hash, status, issued_at, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::varchar, $5::integer, $6::char(64), 'ACTIVE',
           clock_timestamp(), clock_timestamp() + interval '5 minutes'
         )
         RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS grant_expires_iso`,
        [grantId, verificationId, userId, user!.email, user!.email_version, grantTokenHash]
      );
      const grantExpiresAt = grantIns.rows[0]!.grant_expires_iso;

      await txB.query(
        `UPDATE password_recovery_verify_intakes
         SET marker_status = 'RESOLVED', resolution_outcome = 'OTP_VERIFIED_GRANT_ISSUED', resolved_at = clock_timestamp()
         WHERE request_id = $1::varchar`,
        [params.requestId]
      );

      // Mandatory source audit AUD-03 (PASSWORD_RESET_OTP_VERIFIED): failure aborts entire Tx B
      try {
        if (this.hooks.onBeforeAuditSuccessInsert) {
          await this.hooks.onBeforeAuditSuccessInsert({ requestId: params.requestId, verificationId });
        }
        await txB.query(
          `INSERT INTO password_recovery_audit_outbox_events (
             id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
           )
           VALUES (
             $1::uuid, 'PASSWORD_RESET_OTP_VERIFIED', $2::varchar, $3::uuid, $4::varchar, 'RESET_GRANT',
             $5::uuid, 'SUCCESS', 'OTP_VERIFIED_GRANT_ISSUED', clock_timestamp() + interval '30 days'
           )`,
          [generateUUIDv7(), params.requestId, userId, actorScope, grantId]
        );
      } catch (auditErr) {
        throw new Aud03SourcePersistenceError(
          auditErr instanceof Error ? auditErr.message : 'AUD-03 persistence failure'
        );
      }

      if (this.hooks.onBeforeTxBCommit) {
        await this.hooks.onBeforeTxBCommit({ requestId: params.requestId, verificationId });
      }
      await txB.query('COMMIT');

      return {
        ok: true,
        status: 200,
        body: {
          success: true,
          verified: true,
          resetGrantToken: rawGrantToken,
          grantExpiresAt,
        },
      };
    } catch (err) {
      await txB.query('ROLLBACK').catch(() => undefined);
      await this.quarantineStaleMarker(params.requestId, verificationId);
      if (err instanceof Aud03SourcePersistenceError || matchedOtpBeforeCommit) {
        return this.err503();
      }
      // H1: post-branch DB/ACK error on OTP attempt failure -> neutral 400 + durable PG quarantine
      return this.neutral400();
    } finally {
      txB.release();
    }
  }

  private async quarantineStaleMarker(requestId: string, verificationId: string): Promise<void> {
    try {
      const upd = await this.pool.query(
        `UPDATE password_recovery_verify_intakes
         SET marker_status = 'QUARANTINED'
         WHERE request_id = $1::varchar AND marker_status = 'PROCESSING_OTP'`,
        [requestId]
      );
      if ((upd.rowCount ?? 0) > 0) {
        await this.rateLimiter.markQuarantinedCycleHint(verificationId);
      }
    } catch {
      // PG reconciliation remains authoritative even if error-path quarantine update fails
    }
  }
}

/**
 * R2 PostgreSQL-authoritative reconciliation for unresolved PROCESSING_OTP / QUARANTINED markers:
 * - Preserves active PROCESSING_OTP whose owner is still working before the safe deadline.
 * - Acquires locks in exact order: (1) users -> (2) verifications -> (3) password_recovery_claim_check_payloads
 *   -> (4) password_recovery_reset_grants -> (5) password_recovery_verify_intakes FOR UPDATE.
 * - Re-reads marker status, request owner, and verification cycle state AFTER locking before any mutation.
 */
export async function reconcileVerifyIntakes(pool: pg.Pool, batchSize = 100): Promise<{
  reconciledUncertainCount: number;
  reconciledExpiredCount: number;
}> {
  const unresolved = await pool.query<{
    id: string;
    request_id: string;
    verification_id: string | null;
    user_id: string | null;
    marker_status: string;
  }>(
    `SELECT vi.id, vi.request_id, vi.verification_id, vi.user_id, vi.marker_status
     FROM password_recovery_verify_intakes vi
     LEFT JOIN verifications v ON v.id = vi.verification_id
     WHERE vi.marker_status = 'QUARANTINED'
        OR (
          vi.marker_status = 'PROCESSING_OTP'
          AND (
            vi.verification_id IS NULL
            OR vi.user_id IS NULL
            OR v.id IS NULL
            OR v.status <> 'PENDING'
            OR v.expires_at <= clock_timestamp()
            OR vi.expires_at <= clock_timestamp()
          )
        )
     ORDER BY vi.created_at ASC
     LIMIT $1`,
    [batchSize]
  );

  let reconciledUncertainCount = 0;
  let reconciledExpiredCount = 0;

  for (const row of unresolved.rows) {
    const client = await pool.connect();
    let rollbackErr: Error | boolean | undefined;
    try {
      await client.query('BEGIN');

      let verif: { id: string; status: string | null; expired: boolean } | undefined;
      if (row.user_id && row.verification_id) {
        // Lock order strictly matches Tx A2 / Tx B: (1) users -> (2) verifications -> (3) claim_check -> (4) reset_grants -> (5) verify_intakes
        await client.query(`SELECT id FROM users WHERE id = $1::uuid FOR UPDATE`, [row.user_id]);
        const vRes = await client.query<{ id: string; status: string | null; expired: boolean }>(
          `SELECT id, status, expires_at <= clock_timestamp() AS expired
           FROM verifications WHERE id = $1::uuid FOR UPDATE`,
          [row.verification_id]
        );
        verif = vRes.rows[0];
        await client.query(
          `SELECT id FROM password_recovery_claim_check_payloads WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' FOR UPDATE`,
          [row.verification_id]
        );
        await client.query(
          `SELECT id FROM password_recovery_reset_grants WHERE user_id = $1::uuid AND status = 'ACTIVE' FOR UPDATE`,
          [row.user_id]
        );
      }

      const markerRes = await client.query<{
        id: string;
        request_id: string;
        verification_id: string | null;
        user_id: string | null;
        marker_status: string;
        marker_expired: boolean;
      }>(
        `SELECT id, request_id, verification_id, user_id, marker_status,
                expires_at <= clock_timestamp() AS marker_expired
         FROM password_recovery_verify_intakes
         WHERE id = $1::uuid
         FOR UPDATE`,
        [row.id]
      );
      const marker = markerRes.rows[0];

      // Re-read status and owning request/association AFTER acquiring locks
      if (
        !marker ||
        (marker.marker_status !== 'QUARANTINED' && marker.marker_status !== 'PROCESSING_OTP') ||
        marker.request_id !== row.request_id ||
        marker.verification_id !== row.verification_id ||
        marker.user_id !== row.user_id
      ) {
        await client.query('COMMIT');
        continue;
      }

      if (!marker.verification_id || !marker.user_id) {
        if (marker.marker_status === 'QUARANTINED' || marker.marker_expired) {
          await client.query(
            `UPDATE password_recovery_verify_intakes
             SET marker_status = 'RESOLVED', resolution_outcome = 'RECONCILED_EXPIRED', resolved_at = clock_timestamp()
             WHERE id = $1::uuid`,
            [marker.id]
          );
          reconciledExpiredCount += 1;
        }
        await client.query('COMMIT');
        continue;
      }

      // Keep active PROCESSING_OTP whose owner is still working before safe deadline
      const isConfirmedQuarantined = marker.marker_status === 'QUARANTINED';
      const cycleMissingOrEnded = !verif || verif.status !== 'PENDING';
      const deadlineReached = Boolean(verif?.expired) || marker.marker_expired;
      if (!isConfirmedQuarantined && !cycleMissingOrEnded && !deadlineReached) {
        await client.query('COMMIT');
        continue;
      }

      if (!verif || verif.expired) {
        await client.query(
          `UPDATE password_recovery_claim_check_payloads
           SET status = 'EXPIRED', encrypted_payload = NULL, revoked_at = COALESCE(revoked_at, clock_timestamp())
           WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
          [marker.verification_id]
        );
        await client.query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'RECONCILED_EXPIRED', resolved_at = clock_timestamp()
           WHERE id = $1::uuid`,
          [marker.id]
        );
        reconciledExpiredCount += 1;
      } else {
        if (verif.status === 'PENDING') {
          await client.query(
            `UPDATE verifications
             SET status = 'REVOKED', revocation_reason = 'ATTEMPT_TRACKING_UNCERTAIN', updated_at = clock_timestamp()
             WHERE id = $1::uuid`,
            [marker.verification_id]
          );
          await client.query(
            `UPDATE password_recovery_claim_check_payloads
             SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp()
             WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'ACTIVE'`,
            [marker.verification_id]
          );
        }
        await client.query(
          `UPDATE password_recovery_verify_intakes
           SET marker_status = 'RESOLVED', resolution_outcome = 'RECONCILED_REVOKED_UNCERTAIN', resolved_at = clock_timestamp()
           WHERE id = $1::uuid`,
          [marker.id]
        );
        reconciledUncertainCount += 1;
      }
      await client.query('COMMIT');
    } catch {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        rollbackErr = rbErr instanceof Error ? rbErr : true;
      }
    } finally {
      client.release(rollbackErr);
    }
  }

  return { reconciledUncertainCount, reconciledExpiredCount };
}
