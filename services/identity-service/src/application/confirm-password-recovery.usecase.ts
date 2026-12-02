import crypto from 'node:crypto';
import type pg from 'pg';
import {
  normalizeAndValidateResetGrantToken,
  PasswordRecoveryConfirmRequestSchema,
  PasswordRecoveryDomainError,
  PasswordRecoverySystemError,
  PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE,
  validateResetPasswordPairServer,
  type InternalIdentityConfirmResponse,
} from '@platform/contracts';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRecoveryConfig } from '../recovery-config.ts';
import { hashResetGrantToken } from '../infrastructure/crypto/reset-token.ts';
import { PasswordRecoveryRedisRateLimiter } from '../infrastructure/rate-limiter.ts';
import type { PasswordBlocklistService } from '../infrastructure/security/password-blocklist.ts';
import { hashPasswordPwd2Nfc } from '../password-hash.ts';
import { verifySignedSessionCookieToken } from '../session-policy.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

export interface ConfirmPasswordRecoveryParams {
  rawBody: unknown;
  clientIp: string;
  requestId: string;
  actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
  cookieHeader: string | null;
  authorizationHeader: string | null;
}

export type ConfirmPasswordRecoveryResult =
  | { ok: true; status: 200; body: InternalIdentityConfirmResponse }
  | {
      ok: false;
      status: 400 | 429 | 503;
      code:
        | 'INVALID_OR_EXPIRED_RESET_GRANT'
        | 'PASSWORD_CONFIRM_MISMATCH'
        | 'PWD_LENGTH_INVALID'
        | 'PASSWORD_IN_BLOCKLIST'
        | 'RATE_LIMIT_EXCEEDED'
        | 'SERVICE_UNAVAILABLE';
      body: { success: false; code: string; message: string };
      retryAfterSeconds?: number;
    };

function timingSafeTokenMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class ConfirmPasswordRecoveryUseCase {
  private readonly pool: pg.Pool;
  private readonly baseConfig: IdentityConfig;
  private readonly recoveryConfig: IdentityRecoveryConfig;
  private readonly rateLimiter: PasswordRecoveryRedisRateLimiter;
  private readonly blocklistService: PasswordBlocklistService;
  private readonly testHooks: {
    onBeforeAuditInsert?: () => Promise<void> | void;
  };

  constructor(
    pool: pg.Pool,
    baseConfig: IdentityConfig,
    recoveryConfig: IdentityRecoveryConfig,
    rateLimiter: PasswordRecoveryRedisRateLimiter,
    blocklistService: PasswordBlocklistService,
    testHooks: { onBeforeAuditInsert?: () => Promise<void> | void } = {}
  ) {
    this.pool = pool;
    this.baseConfig = baseConfig;
    this.recoveryConfig = recoveryConfig;
    this.rateLimiter = rateLimiter;
    this.blocklistService = blocklistService;
    this.testHooks = testHooks;
  }

  private async extractClientRawSessionToken(
    cookieHeader: string | null,
    authorizationHeader: string | null
  ): Promise<string | null> {
    if (authorizationHeader && authorizationHeader.startsWith('Bearer ')) {
      const raw = authorizationHeader.slice('Bearer '.length).trim();
      return raw.length > 0 ? raw : null;
    }
    const useSecureCookies = this.baseConfig.baseUrl.startsWith('https://');
    return verifySignedSessionCookieToken(
      cookieHeader,
      this.baseConfig.betterAuthSecret,
      useSecureCookies
    );
  }

  async execute(params: ConfirmPasswordRecoveryParams): Promise<ConfirmPasswordRecoveryResult> {
    const wire = PasswordRecoveryConfirmRequestSchema.safeParse(params.rawBody);
    if (!wire.success) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_OR_EXPIRED_RESET_GRANT',
        body: {
          success: false,
          code: 'INVALID_OR_EXPIRED_RESET_GRANT',
          message: 'Phiên đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
        },
      };
    }

    let rawGrantToken: string;
    try {
      rawGrantToken = normalizeAndValidateResetGrantToken(wire.data.resetGrantToken);
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_OR_EXPIRED_RESET_GRANT',
        body: {
          success: false,
          code: 'INVALID_OR_EXPIRED_RESET_GRANT',
          message: 'Phiên đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
        },
      };
    }

    const quota = await this.rateLimiter.checkAndConsumeConfirm({
      clientIp: params.clientIp,
      rawGrantToken,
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
            message: 'Bạn đã thử quá nhiều lần. Vui lòng thử lại sau ít phút.',
          },
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        body: {
          success: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Hệ thống đang bận, vui lòng thử lại sau.',
        },
      };
    }

    let normalizedPasswordNfc: string;
    try {
      normalizedPasswordNfc = validateResetPasswordPairServer(
        wire.data.newPassword,
        wire.data.confirmPassword,
        (nfcLower) => this.blocklistService.isBlocked(nfcLower)
      ).normalizedPasswordNfc;
    } catch (err) {
      if (err instanceof PasswordRecoveryDomainError) {
        const code =
          err.code === 'PASSWORD_CONFIRM_MISMATCH' ||
          err.code === 'PWD_LENGTH_INVALID' ||
          err.code === 'PASSWORD_IN_BLOCKLIST'
            ? err.code
            : 'INVALID_OR_EXPIRED_RESET_GRANT';
        return {
          ok: false,
          status: 400,
          code,
          body: { success: false, code, message: err.message },
        };
      }
      if (err instanceof PasswordRecoverySystemError) {
        return {
          ok: false,
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          body: { success: false, code: 'SERVICE_UNAVAILABLE', message: err.message },
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        body: {
          success: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Không thể kiểm tra mật khẩu an toàn lúc này.',
        },
      };
    }

    const grantTokenHash = hashResetGrantToken(rawGrantToken);
    const preGrant = await this.pool.query<{
      id: string;
      user_id: string;
      otp_verification_id: string;
      status: string;
    }>(
      `SELECT id, user_id, otp_verification_id, status
       FROM password_recovery_reset_grants
       WHERE grant_token_hash = $1::char(64)
       LIMIT 1`,
      [grantTokenHash]
    );
    const candidateGrant = preGrant.rows[0];
    if (!candidateGrant || candidateGrant.status !== 'ACTIVE') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_OR_EXPIRED_RESET_GRANT',
        body: {
          success: false,
          code: 'INVALID_OR_EXPIRED_RESET_GRANT',
          message: 'Phiên đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
        },
      };
    }

    // Compute Argon2id OUTSIDE DB transaction / lock
    const newPasswordHash = await hashPasswordPwd2Nfc(
      normalizedPasswordNfc,
      this.recoveryConfig.argon2Parallelism
    );

    const clientRawSessionToken = await this.extractClientRawSessionToken(
      params.cookieHeader,
      params.authorizationHeader
    );
    const actorScope = `ACT-GUEST/${params.actorSource}`;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Canonical lock order (1)..(6): users -> verifications -> password_recovery_claim_check_payloads -> reset_grants -> accounts -> two_factor_challenges
      const userRes = await client.query<{
        id: string;
        email: string;
        email_version: number;
        status: string;
        security_locked_at: Date | null;
      }>(
        `SELECT id, email, email_version, status, security_locked_at
         FROM users WHERE id = $1::uuid FOR UPDATE`,
        [candidateGrant.user_id]
      );
      const user = userRes.rows[0];

      await client.query(
        `SELECT id FROM verifications WHERE id = $1::uuid FOR UPDATE`,
        [candidateGrant.otp_verification_id]
      );
      await client.query(
        `SELECT id FROM password_recovery_claim_check_payloads WHERE reference_id = $1::uuid AND purpose = 'PASSWORD_RESET' FOR UPDATE`,
        [candidateGrant.otp_verification_id]
      );

      const grantRes = await client.query<{
        id: string;
        status: string;
        target_email: string;
        target_email_version: number;
        expired: boolean;
        before_security_lock: boolean;
      }>(
        `SELECT
           g.id, g.status, g.target_email, g.target_email_version,
           g.expires_at <= clock_timestamp() AS expired,
           (g.issued_at <= COALESCE($2::timestamptz, '-infinity'::timestamptz)) AS before_security_lock
         FROM password_recovery_reset_grants g
         WHERE g.id = $1::uuid FOR UPDATE`,
        [candidateGrant.id, user?.security_locked_at ?? null]
      );
      const grant = grantRes.rows[0];

      const accRes = await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE user_id = $1::uuid AND provider_id = 'credential' FOR UPDATE`,
        [candidateGrant.user_id]
      );
      await client.query(
        `SELECT id FROM two_factor_challenges WHERE user_id = $1::uuid AND status = 'PENDING' FOR UPDATE`,
        [candidateGrant.user_id]
      );

      const eligible =
        Boolean(user) &&
        (user!.status === 'ACTIVE' || user!.status === 'PENDING_CLOSURE') &&
        Boolean(accRes.rows[0]) &&
        Boolean(grant) &&
        grant!.status === 'ACTIVE' &&
        !grant!.expired &&
        !grant!.before_security_lock &&
        grant!.target_email === user!.email &&
        grant!.target_email_version === user!.email_version;

      if (!eligible) {
        if (grant && grant.status === 'ACTIVE' && user) {
          const revokeReason =
            user.status === 'LOCKED'
              ? 'USER_LOCKED'
              : user.status === 'DELETED'
                ? 'USER_DELETED'
                : grant.target_email !== user.email || grant.target_email_version !== user.email_version
                  ? 'EMAIL_CHANGED'
                  : grant.before_security_lock
                    ? 'POST_UNLOCK_GUARD'
                    : null;
          if (revokeReason) {
            await client.query(
              `UPDATE password_recovery_reset_grants
               SET status = 'REVOKED', revocation_reason = $2::varchar, revoked_at = clock_timestamp(), updated_at = clock_timestamp()
               WHERE id = $1::uuid`,
              [grant.id, revokeReason]
            );
          }
        }
        await client.query('COMMIT');
        return {
          ok: false,
          status: 400,
          code: 'INVALID_OR_EXPIRED_RESET_GRANT',
          body: {
            success: false,
            code: 'INVALID_OR_EXPIRED_RESET_GRANT',
            message: 'Phiên đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
          },
        };
      }

      await client.query(
        `UPDATE accounts
         SET password_hash = $2::text, password_compromised_at = NULL, updated_at = clock_timestamp()
         WHERE user_id = $1::uuid AND provider_id = 'credential'`,
        [user!.id, newPasswordHash]
      );

      await client.query(
        `UPDATE password_recovery_reset_grants
         SET status = 'CONSUMED', consumed_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1::uuid`,
        [grant!.id]
      );

      // Delete ALL sessions for this user per 006 schema (no revoked_at/token_hash)
      const deletedSessions = await client.query<{ id: string; token: string }>(
        `DELETE FROM sessions WHERE user_id = $1::uuid RETURNING id, token`,
        [user!.id]
      );

      let revokedClientSessionMatched = false;
      if (clientRawSessionToken) {
        for (const row of deletedSessions.rows) {
          if (timingSafeTokenMatch(row.token, clientRawSessionToken)) {
            revokedClientSessionMatched = true;
          }
        }
      }

      // Expire pending two_factor_challenges while preserving two_factors & backup codes
      await client.query(
        `UPDATE two_factor_challenges
         SET status = 'EXPIRED'
         WHERE user_id = $1::uuid AND status = 'PENDING'`,
        [user!.id]
      );

      // Update users.session_epoch and watermark right before commit (gapless revocation_seq)
      const userEpochRes = await client.query<{ session_epoch: number }>(
        `UPDATE users
         SET session_epoch = session_epoch + 1, version = version + 1, updated_at = clock_timestamp()
         WHERE id = $1::uuid
         RETURNING session_epoch`,
        [user!.id]
      );
      const nextSessionEpoch = userEpochRes.rows[0]!.session_epoch;

      const wmRes = await client.query<{ last_seq: string; now_iso: string }>(
        `UPDATE identity_revocation_watermarks
         SET last_seq = last_seq + 1, updated_at = clock_timestamp()
         WHERE scope = 'SESSION_REVOCATION'
         RETURNING last_seq::text, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now_iso`
      );
      const nextRevocationSeq = Number(wmRes.rows[0]!.last_seq);
      const recordedIso = wmRes.rows[0]!.now_iso;

      const outboxEventId = generateUUIDv7();
      const revocationEventPayload = {
        eventId: outboxEventId,
        eventType: 'USER_SESSIONS_REVOKED' as const,
        eventVersion: 'v1' as const,
        timestamp: recordedIso,
        data: {
          userId: user!.id,
          reason: 'PASSWORD_RESET' as const,
          revokedBeforeEpoch: nextSessionEpoch,
          revocationSeq: nextRevocationSeq,
          sourceRecordedAt: recordedIso,
        },
      };

      await client.query(
        `INSERT INTO outbox_events (
           id, aggregate_type, aggregate_id, aggregate_sequence_number, event_type, payload, revocation_seq, topic
         )
         VALUES (
           $1::uuid, 'USER', $2::uuid, $3::bigint, 'USER_SESSIONS_REVOKED', $4::jsonb, $3::bigint, 'USER_SESSION_REVOCATION'
         )`,
        [outboxEventId, user!.id, nextRevocationSeq, JSON.stringify(revocationEventPayload)]
      );

      if (this.testHooks.onBeforeAuditInsert) {
        await this.testHooks.onBeforeAuditInsert();
      }

      await client.query(
        `INSERT INTO password_recovery_audit_outbox_events (
           id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
         )
         VALUES (
           $1::uuid, 'PASSWORD_RESET_COMPLETED', $2::varchar, $3::uuid, $4::varchar, 'RESET_GRANT',
           $5::uuid, 'SUCCESS', 'PASSWORD_UPDATED_SESSIONS_REVOKED', clock_timestamp() + interval '30 days'
         )`,
        [generateUUIDv7(), params.requestId, user!.id, actorScope, grant!.id]
      );

      await client.query('COMMIT');
      return {
        ok: true,
        status: 200,
        body: {
          success: true,
          message: PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE,
          identityPasswordUpdated: true,
          identitySessionsRevoked: true,
          coreSyncStatus: 'PENDING_PROPAGATION',
          nextStep: 'SIGN_IN_REQUIRED',
          revokedClientSessionMatched,
        },
      };
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        body: {
          success: false,
          code: 'SERVICE_UNAVAILABLE',
          message: 'Không thể cập nhật mật khẩu lúc này. Vui lòng thử lại.',
        },
      };
    } finally {
      client.release();
    }
  }
}
