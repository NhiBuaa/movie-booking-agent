import {
  ChangeCustomerPasswordRequestSchema,
  ChangeCustomerPasswordResponseSchema,
  ProfileErrorCode,
} from '@platform/contracts';
import type pg from 'pg';
import { recordDenialAuditWithSavepoint, writeMandatorySourceAuditEvent } from './audit-relay.ts';
import type { IdentityConfig } from './config.ts';
import { PasswordBlocklistUnavailableError, type PasswordBlocklistService } from './password-blocklist.ts';
import { hashRawArgon2id, verifyCustomerPassword } from './password-hash.ts';
import { buildExpiredAuthCookies } from './routes/logout-current.ts';
import { emitRevocationEventsInTx } from './routes/revocations-internal.ts';
import type { SecurityRateLimiter } from './security-rate-limiter.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from './server.ts';
import { verifySignedSessionCookieToken } from './session-policy.ts';
import { isSessionExpiredAt, sampleAuthoritativeNow } from './utils/db-clock.ts';

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
  setCookies: string[] = []
): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  for (const cookieStr of setCookies) {
    headers.append('set-cookie', cookieStr);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export interface PasswordChangeHandlerDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  rateLimiter: SecurityRateLimiter;
  blocklist: PasswordBlocklistService;
  now?: () => Date;
}

/**
 * POST /api/v1/identity/profile/password (T024):
 * - R3: Allows ACTIVE account with password_compromised_at IS NOT NULL to change password cleanly.
 * - M2/N8: Checks same-as-current (hash verify including NFKC legacy scrypt + exact NFC equality) BEFORE policy checks.
 * - PWD-004: Fail-closed 503 if blocklist dataset missing/tampered (zero DB mutations).
 * - SP-04=A / N7 / C1: Atomically locks 1->2->4->5->6->7->8->9->10, invalidates A-05 grants, open OTPs/email-change/MFA challenges,
 *   deletes all user sessions matching user_id, emits USER_SESSIONS_REVOKED, writes AUD-03 audit, clears password_compromised_at = NULL.
 */
export function createPasswordChangeHandler(deps: PasswordChangeHandlerDeps): IdentityRouteHandler {
  const { config, pool, rateLimiter, blocklist, now } = deps;
  const useSecureCookies = config.baseUrl.startsWith('https://');

  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('password_change_parse', performance.now() - started, ProfileErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Dữ liệu JSON không hợp lệ.' }, 400);
    }

    const parsed = ChangeCustomerPasswordRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      ctx.logStep('password_change_schema', performance.now() - started, ProfileErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Thiếu trường bắt buộc để đổi mật khẩu.' }, 400);
    }

    if (parsed.data.newPassword.normalize('NFC') !== parsed.data.confirmPassword.normalize('NFC')) {
      return jsonResponse(
        {
          code: ProfileErrorCode.PASSWORD_POLICY_VIOLATION,
          message: 'Mật khẩu xác nhận không khớp với mật khẩu mới.',
          field: 'confirmPassword',
        },
        422
      );
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập không hợp lệ.' }, 401);
    }

    // Step 1: Lightweight unlocked check + consistent session/account snapshot before CPU-heavy Argon2
    let preSnapshot: {
      sessionId: string;
      userId: string;
      userStatus: string;
      passwordHash: string;
      passwordCompromised: boolean;
    };

    try {
      const preClient = await pool.connect();
      try {
        const res = await preClient.query<{
          session_id: string;
          user_id: string;
          user_status: string;
          password_hash: string | null;
          password_compromised_at: Date | null;
          expires_at: Date;
          idle_expires_at: Date;
          absolute_expires_at: Date;
          tx_now: Date;
        }>(
          `SELECT s."id" AS "session_id",
                  s."user_id",
                  u."status" AS "user_status",
                  a."password_hash",
                  a."password_compromised_at",
                  s."expires_at",
                  s."idle_expires_at",
                  s."absolute_expires_at",
                  clock_timestamp() AS "tx_now"
             FROM "sessions" s
             JOIN "users" u ON u."id" = s."user_id"
             LEFT JOIN "accounts" a
               ON a."user_id" = u."id"
              AND a."provider_id" = 'credential'
              AND a."account_id" = u."id"::text
            WHERE s."token" = $1
            LIMIT 1`,
          [token]
        );
        const row = res.rows[0];
        const preNow = row ? (now ? now() : row.tx_now) : new Date();
        if (!row || isSessionExpiredAt(row, preNow)) {
          return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
        }
        if (row.user_status === 'PENDING_CLOSURE') {
          return jsonResponse(
            {
              code: ProfileErrorCode.ACCOUNT_READ_ONLY,
              message: 'Tài khoản đang chờ đóng không thể đổi mật khẩu.',
            },
            403
          );
        }
        if (row.user_status !== 'ACTIVE') {
          return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không hoạt động.' }, 401);
        }
        if (!row.password_hash) {
          return jsonResponse(
            { code: ProfileErrorCode.FORBIDDEN, message: 'Tài khoản chưa hỗ trợ mật khẩu đăng nhập.' },
            403
          );
        }
        preSnapshot = {
          sessionId: row.session_id,
          userId: row.user_id,
          userStatus: row.user_status,
          passwordHash: row.password_hash,
          passwordCompromised: row.password_compromised_at !== null,
        };
      } finally {
        preClient.release();
      }
    } catch {
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể kết nối Identity lúc này.' }, 503);
    }

    // Step 2: Check shared 5/15m reauth budget & verify currentPassword OUTSIDE exclusive DB locks
    const reauthCheckNow = await sampleAuthoritativeNow(pool, now);
    const preLimit = await rateLimiter.checkReauthAllowed(preSnapshot.userId, reauthCheckNow);
    if (!preLimit.allowed) {
      if (preLimit.status === 503) {
        return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Dịch vụ kiểm tra giới hạn gián đoạn.' }, 503);
      }
      const auditClient = await pool.connect().catch(() => null);
      if (auditClient) {
        try {
          await auditClient.query('BEGIN');
          const auditNow = await sampleAuthoritativeNow(auditClient, now);
          await recordDenialAuditWithSavepoint(auditClient, {
            correlationId: `pwd-change-${started}`,
            actorType: 'CUSTOMER',
            actorUserId: preSnapshot.userId,
            action: 'CUSTOMER_PASSWORD_CHANGE',
            targetUserId: preSnapshot.userId,
            targetType: 'USER',
            targetId: preSnapshot.userId,
            reasonCode: ProfileErrorCode.REAUTH_RATE_LIMITED,
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: auditNow,
          });
          await auditClient.query('COMMIT');
        } catch {
          await auditClient.query('ROLLBACK').catch(() => undefined);
        } finally {
          auditClient.release();
        }
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.REAUTH_RATE_LIMITED,
          message: 'Bạn đã nhập sai mật khẩu hiện tại quá nhiều lần. Vui lòng thử lại sau.',
          retryAfterSeconds: preLimit.retryAfterSeconds,
        },
        429,
        { 'Retry-After': String(preLimit.retryAfterSeconds) }
      );
    }

    const currentVerify = await verifyCustomerPassword(preSnapshot.passwordHash, parsed.data.currentPassword);
    const postVerifyNow = await sampleAuthoritativeNow(pool, now);
    const postLimit = await rateLimiter.recordReauthResult(preSnapshot.userId, currentVerify.verified, postVerifyNow);
    if (!postLimit.allowed && postLimit.status === 503) {
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Dịch vụ kiểm tra giới hạn gián đoạn.' }, 503);
    }

    if (!currentVerify.verified) {
      const auditClient = await pool.connect().catch(() => null);
      if (auditClient) {
        try {
          await auditClient.query('BEGIN');
          const auditNow = await sampleAuthoritativeNow(auditClient, now);
          await recordDenialAuditWithSavepoint(auditClient, {
            correlationId: `pwd-change-${started}`,
            actorType: 'CUSTOMER',
            actorUserId: preSnapshot.userId,
            action: 'CUSTOMER_PASSWORD_CHANGE',
            targetUserId: preSnapshot.userId,
            targetType: 'USER',
            targetId: preSnapshot.userId,
            reasonCode: ProfileErrorCode.INVALID_CURRENT_PASSWORD,
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: auditNow,
          });
          await auditClient.query('COMMIT');
        } catch {
          await auditClient.query('ROLLBACK').catch(() => undefined);
        } finally {
          auditClient.release();
        }
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.INVALID_CURRENT_PASSWORD,
          message: 'Mật khẩu hiện tại không đúng.',
          field: 'currentPassword',
        },
        401
      );
    }

    // Step 3: M2 / N8 Priority check BEFORE blocklist/length policy (including legacy scrypt NFKC equivalence)
    const newMatchesCurrentHash = await verifyCustomerPassword(preSnapshot.passwordHash, parsed.data.newPassword);
    const sameAsCurrent =
      newMatchesCurrentHash.verified ||
      parsed.data.newPassword.normalize('NFC') === parsed.data.currentPassword.normalize('NFC');

    if (sameAsCurrent) {
      if (preSnapshot.passwordCompromised) {
        return jsonResponse(
          {
            code: ProfileErrorCode.COMPROMISED_PASSWORD_REUSE,
            message: 'Mật khẩu này đã bị đánh dấu lộ trước đó; vui lòng chọn mật khẩu mới hoàn toàn khác.',
            field: 'newPassword',
          },
          422
        );
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.PASSWORD_UNCHANGED,
          message: 'Mật khẩu mới trùng với mật khẩu hiện tại (không có thay đổi).',
          field: 'newPassword',
        },
        409
      );
    }

    // Step 4: PWD-004 fail-closed policy & blocklist verification + Argon2id hash CPU calculation
    let validation: Awaited<ReturnType<PasswordBlocklistService['validateNewPassword']>>;
    try {
      validation = await blocklist.validateNewPassword(parsed.data.newPassword);
    } catch (err) {
      if (err instanceof PasswordBlocklistUnavailableError) {
        ctx.logStep('password_change_blocklist_503', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'error');
        return jsonResponse(
          {
            code: ProfileErrorCode.SERVICE_UNAVAILABLE,
            message: 'Dịch vụ kiểm tra mật khẩu bị lộ tạm thời gián đoạn. Vui lòng thử lại sau.',
          },
          503
        );
      }
      throw err;
    }

    if (!validation.ok || !validation.normalizedPassword) {
      if (validation.reason === 'COMPROMISED_PASSWORD') {
        return jsonResponse(
          {
            code: ProfileErrorCode.COMPROMISED_PASSWORD_REUSE,
            message: 'Mật khẩu mới nằm trong danh sách mật khẩu yếu hoặc từng bị rò rỉ.',
            field: 'newPassword',
          },
          422
        );
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.PASSWORD_POLICY_VIOLATION,
          message:
            validation.reason === 'TOO_LONG'
              ? 'Mật khẩu mới vượt quá 128 ký tự chuẩn Unicode.'
              : 'Mật khẩu mới phải có tối thiểu 15 ký tự chuẩn Unicode.',
          field: 'newPassword',
        },
        422
      );
    }

    const newPhc = await hashRawArgon2id(validation.normalizedPassword);
    const storedNewHash = `pwd2-nfc:${newPhc}`;

    // Step 5: Single atomic ACID TX locking strict Layers 1 -> 2 -> 4 -> 5 -> 6 -> 7 -> 8 -> 9 -> 10
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Layer 1: users FOR UPDATE
      const userRes = await client.query<{
        id: string;
        status: string;
        credential_version: number;
        session_epoch: number;
      }>(
        `SELECT "id",
                "status",
                "credential_version",
                "session_epoch"
           FROM "users"
          WHERE "id" = $1
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const userRow = userRes.rows[0];
      if (!userRow) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không tồn tại.' }, 401);
      }
      if (userRow.status === 'PENDING_CLOSURE') {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.ACCOUNT_READ_ONLY, message: 'Tài khoản đang chờ đóng không thể đổi mật khẩu.' },
          403
        );
      }
      if (userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không hoạt động.' }, 401);
      }

      // Layer 2: accounts FOR UPDATE
      const accRes = await client.query<{
        password_hash: string | null;
        password_compromised_at: Date | null;
      }>(
        `SELECT "password_hash", "password_compromised_at"
           FROM "accounts"
          WHERE "user_id" = $1
            AND "provider_id" = 'credential'
            AND "account_id" = $1::text
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const accRow = accRes.rows[0];
      if (!accRow?.password_hash || accRow.password_hash !== preSnapshot.passwordHash) {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: ProfileErrorCode.UNAUTHENTICATED,
            message: 'Thông tin xác thực đã thay đổi đồng thời; vui lòng đăng nhập lại.',
          },
          401
        );
      }

      // Layer 4 -> 5 -> 6 -> 7 -> 8: acquire ordered row locks BEFORE Layer 9 sessions lock without mutating prior to post-lock auth check
      const openEcrRes = await client.query<{ id: string }>(
        `SELECT "id"
           FROM "email_change_requests"
          WHERE "user_id" = $1
            AND "status" = 'PENDING_VERIFICATION'
          ORDER BY "id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const openVerifRes = await client.query<{ id: string }>(
        `SELECT "id"
           FROM "verifications"
          WHERE "user_id" = $1
            AND "purpose" IN ('PASSWORD_RESET', 'EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW')
            AND "status" = 'PENDING'
          ORDER BY "id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const openClaimRes = await client.query<{ claim_id: string }>(
        `SELECT "claim_id"
           FROM "claim_check_payloads"
          WHERE "user_id" = $1
            AND "purpose" IN ('EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW', 'EMAIL_CHANGE_CONFIRMED_NOTICE')
            AND "status" = 'ACTIVE'
          ORDER BY "claim_id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const openGrantRes = await client.query<{ id: string }>(
        `SELECT "id"
           FROM "password_recovery_reset_grants"
          WHERE "user_id" = $1
            AND "status" = 'ACTIVE'
          ORDER BY "id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );
      const openChallengeRes = await client.query<{ id: string }>(
        `SELECT "id"
           FROM "two_factor_challenges"
          WHERE "user_id" = $1
            AND "status" IN ('PENDING', 'SESSION_CREATED')
          ORDER BY "id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );

      // Layer 9: Verify current session is still active under FOR UPDATE ORDER BY id ASC using authoritative post-lock time
      const sessList = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
      }>(
        `SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at"
           FROM "sessions"
          WHERE "user_id" = $1
          ORDER BY "id" ASC
          FOR UPDATE`,
        [preSnapshot.userId]
      );

      const authNow = await sampleAuthoritativeNow(client, now);
      const callingSession = sessList.rows.find((r) => r.id === preSnapshot.sessionId);
      if (!callingSession || isSessionExpiredAt(callingSession, authNow)) {
        // Concurrent logout or expiration won before TX lock -> full ROLLBACK preserves old password/grants/compromised flag!
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã bị thu hồi.' }, 401);
      }

      if (openEcrRes.rows.length > 0) {
        await client.query(
          `UPDATE "email_change_requests"
              SET "status" = 'REVOKED',
                  "state_version" = "state_version" + 1,
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[])`,
          [openEcrRes.rows.map((r) => r.id), authNow]
        );
      }
      if (openVerifRes.rows.length > 0) {
        await client.query(
          `UPDATE "verifications"
              SET "status" = 'REVOKED',
                  "revocation_reason" = 'PASSWORD_CHANGED',
                  "revoked_at" = $2::timestamptz,
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[])`,
          [openVerifRes.rows.map((r) => r.id), authNow]
        );
      }
      if (openClaimRes.rows.length > 0) {
        await client.query(
          `UPDATE "claim_check_payloads"
              SET "status" = 'REVOKED',
                  "revoked_at" = $2::timestamptz,
                  "encrypted_payload" = NULL
            WHERE "claim_id" = ANY($1::uuid[])`,
          [openClaimRes.rows.map((r) => r.claim_id), authNow]
        );
      }
      if (openGrantRes.rows.length > 0) {
        await client.query(
          `UPDATE "password_recovery_reset_grants"
              SET "status" = 'REVOKED',
                  "revocation_reason" = 'PASSWORD_CHANGED',
                  "revoked_at" = $2::timestamptz,
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[])`,
          [openGrantRes.rows.map((r) => r.id), authNow]
        );
      }
      if (openChallengeRes.rows.length > 0) {
        await client.query(
          `UPDATE "two_factor_challenges"
              SET "status" = 'EXPIRED',
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[])`,
          [openChallengeRes.rows.map((r) => r.id), authNow]
        );
      }

      await client.query('DELETE FROM "sessions" WHERE "user_id" = $1', [preSnapshot.userId]);

      // Update already-locked Layer 2 & Layer 1 rows (clears password_compromised_at ONLY inside committed TX!)
      await client.query(
        `UPDATE "accounts"
            SET "password_hash" = $2,
                "password_compromised_at" = NULL,
                "updated_at" = $3::timestamptz
          WHERE "user_id" = $1
            AND "provider_id" = 'credential'
            AND "account_id" = $1::text`,
        [preSnapshot.userId, storedNewHash, authNow]
      );

      const nextEpoch = userRow.session_epoch + 1;
      await client.query(
        `UPDATE "users"
            SET "credential_version" = "credential_version" + 1,
                "session_epoch" = $2,
                "password_changed_at" = $3::timestamptz,
                "updated_at" = $3::timestamptz
          WHERE "id" = $1`,
        [preSnapshot.userId, nextEpoch, authNow]
      );

      // Layer 10: Emit USER_SESSIONS_REVOKED outbox + AUD-03 mandatory audit (throws & rolls back all if audit DB fails!)
      await emitRevocationEventsInTx(client, {
        txNow: authNow,
        events: [
          {
            kind: 'USER_SESSIONS_REVOKED',
            userId: preSnapshot.userId,
            reason: 'PASSWORD_CHANGED',
            revokedBeforeEpoch: nextEpoch,
          },
        ],
      });

      await writeMandatorySourceAuditEvent(client, {
        correlationId: `pwd-change-ok-${preSnapshot.sessionId}`,
        actorType: 'CUSTOMER',
        actorUserId: preSnapshot.userId,
        action: 'CUSTOMER_PASSWORD_CHANGED',
        targetUserId: preSnapshot.userId,
        targetType: 'USER',
        targetId: preSnapshot.userId,
        outcome: 'SUCCESS',
        reasonCode: preSnapshot.passwordCompromised
          ? 'COMPROMISED_PASSWORD_ROTATED_AND_REVOKED'
          : 'PASSWORD_CHANGED_AND_ALL_SESSIONS_REVOKED',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: authNow,
      });

      await client.query('COMMIT');

      const responsePayload = ChangeCustomerPasswordResponseSchema.parse({
        changed: true,
        currentSessionRevoked: true,
        redirectTo: '/auth/login',
      });
      ctx.logStep('password_change_ok', performance.now() - started, 'PASSWORD_CHANGED', 'ok');
      return jsonResponse(responsePayload, 200, undefined, buildExpiredAuthCookies(useSecureCookies));
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('password_change_error', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'error');
      return jsonResponse(
        {
          code: ProfileErrorCode.SERVICE_UNAVAILABLE,
          message: 'Không thể lưu thay đổi mật khẩu lúc này. Dữ liệu cũ vẫn được giữ nguyên.',
        },
        503
      );
    } finally {
      client.release();
    }
  };
}
