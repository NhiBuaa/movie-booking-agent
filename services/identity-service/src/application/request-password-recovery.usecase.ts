import type pg from 'pg';
import {
  normalizeAndValidateRecoveryEmail,
  PasswordRecoveryRequestSchema,
  RESEND_COOLDOWN_SECONDS,
  UNIFIED_RECOVERY_ACCEPTED_MESSAGE,
  type PasswordRecoveryAcceptedResponse,
} from '@platform/contracts';
import type { IdentityRecoveryConfig } from '../recovery-config.ts';
import { encryptClaimCheckJson } from '../infrastructure/crypto/claim-check-cipher.ts';
import { computeEmailHmacHex } from '../infrastructure/crypto/otp-crypto.ts';
import { PasswordRecoveryRedisRateLimiter } from '../infrastructure/rate-limiter.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

export interface IntakeRecoveryParams {
  kind: 'REQUEST' | 'RESEND';
  rawBody: unknown;
  clientIp: string;
  requestId: string;
  actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
}

export type IntakeRecoveryResult =
  | { ok: true; status: 200; body: PasswordRecoveryAcceptedResponse }
  | {
      ok: false;
      status: 400 | 429 | 503;
      code:
        | 'INVALID_EMAIL_FORMAT'
        | 'RATE_LIMIT_EXCEEDED'
        | 'SERVICE_UNAVAILABLE';
      message: string;
      retryAfterSeconds?: number;
    };

export class RequestPasswordRecoveryUseCase {
  private readonly pool: pg.Pool;
  private readonly recoveryConfig: IdentityRecoveryConfig;
  private readonly rateLimiter: PasswordRecoveryRedisRateLimiter;

  constructor(
    pool: pg.Pool,
    recoveryConfig: IdentityRecoveryConfig,
    rateLimiter: PasswordRecoveryRedisRateLimiter
  ) {
    this.pool = pool;
    this.recoveryConfig = recoveryConfig;
    this.rateLimiter = rateLimiter;
  }

  /**
   * Pha A: Uniform account-blind durable intake on `password_recovery_intake_requests` + `password_recovery_audit_outbox_events`.
   * Zero queries against `users` so existing vs unknown accounts share identical failure surface.
   */
  async execute(params: IntakeRecoveryParams): Promise<IntakeRecoveryResult> {
    const wire = PasswordRecoveryRequestSchema.safeParse(params.rawBody);
    if (!wire.success) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_EMAIL_FORMAT',
        message: 'Định dạng địa chỉ email không hợp lệ.',
      };
    }

    let canonicalEmail: string;
    try {
      canonicalEmail = normalizeAndValidateRecoveryEmail(wire.data).email;
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_EMAIL_FORMAT',
        message: 'Định dạng địa chỉ email không hợp lệ.',
      };
    }

    const quota = await this.rateLimiter.checkAndConsumeRequestOrResend({
      clientIp: params.clientIp,
      canonicalEmail,
      requireCooldown: true,
    });

    if (!quota.allowed) {
      if (quota.status === 429) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Bạn đã thao tác quá nhanh. Vui lòng đợi 60 giây trước khi gửi lại mã xác thực.',
          retryAfterSeconds: quota.retryAfterSeconds ?? RESEND_COOLDOWN_SECONDS,
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang bận, vui lòng thử lại sau ít phút.',
      };
    }

    const intakeId = generateUUIDv7();
    const auditId = generateUUIDv7();
    const actorScope = `ACT-GUEST/${params.actorSource}`;
    const emailHmac = computeEmailHmacHex(this.recoveryConfig.emailHmacKey, canonicalEmail);

    let encryptedEmail: string;
    try {
      encryptedEmail = encryptClaimCheckJson({
        plaintextObject: { canonicalEmail },
        keyVersion: this.recoveryConfig.claimCheckActiveKeyVersion,
        keyRing: this.recoveryConfig.claimCheckEncryptionKeys,
        aadContext: `RECOVERY_INTAKE:${intakeId}`,
      });
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang bận, vui lòng thử lại sau ít phút.',
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO password_recovery_intake_requests (
           id, request_kind, email_hmac, encrypted_email, key_version, request_id, actor_scope, status, expires_at
         )
         VALUES (
           $1::uuid, $2::varchar, $3::char(64), $4::text, $5::varchar, $6::varchar, $7::varchar, 'ACCEPTED',
           clock_timestamp() + interval '15 minutes'
         )`,
        [
          intakeId,
          params.kind,
          emailHmac,
          encryptedEmail,
          this.recoveryConfig.claimCheckActiveKeyVersion,
          params.requestId,
          actorScope,
        ]
      );

      await client.query(
        `INSERT INTO password_recovery_audit_outbox_events (
           id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
         )
         VALUES (
           $1::uuid, 'PASSWORD_RESET_REQUESTED', $2::varchar, NULL, $3::varchar, 'VERIFICATION_OTP', NULL,
           'SUCCESS', $4::varchar, clock_timestamp() + interval '30 days'
         )`,
        [
          auditId,
          params.requestId,
          actorScope,
          params.kind === 'RESEND' ? 'RESEND_INTAKE_ACCEPTED' : 'REQUEST_INTAKE_ACCEPTED',
        ]
      );

      await client.query('COMMIT');
      return {
        ok: true,
        status: 200,
        body: {
          success: true,
          message: UNIFIED_RECOVERY_ACCEPTED_MESSAGE,
          cooldownSeconds: RESEND_COOLDOWN_SECONDS,
        },
      };
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Hệ thống đang bận, vui lòng thử lại sau ít phút.',
      };
    } finally {
      client.release();
    }
  }
}
