import crypto from 'node:crypto';
import {
  CancelEmailChangeRequestSchema,
  CancelEmailChangeResponseSchema,
  CommitEmailChangeRequestSchema,
  CommitEmailChangeResponseSchema,
  EMAIL_CHANGE_MAX_DISTINCT_OTP_GENERATION_ATTEMPTS,
  EMAIL_CHANGE_MAX_NEW_INTENTS_PER_RECIPIENT_WINDOW,
  EMAIL_CHANGE_MAX_REQUESTS_PER_USER_WINDOW,
  EMAIL_CHANGE_OTP_TTL_MINUTES,
  EMAIL_CHANGE_REQUEST_WINDOW_MINUTES,
  EMAIL_CHANGE_RESEND_COOLDOWN_SECONDS,
  GetCurrentEmailChangeResponseSchema,
  InitiateEmailChangeRequestSchema,
  InitiateEmailChangeResponseSchema,
  OutboxNotificationClaimCheckV2NoticeEventSchema,
  OutboxNotificationClaimCheckV2OtpEventSchema,
  ProfileErrorCode,
  VerifyEmailChangeOtpRequestSchema,
  VerifyEmailChangeOtpResponseSchema,
  normalizeEmail,
  type PendingEmailChangeView,
} from '@platform/contracts';
import type pg from 'pg';
import { recordDenialAuditWithSavepoint, writeMandatorySourceAuditEvent } from './audit-relay.ts';
import { sealClaimCheckPayload } from './claim-check-internal.ts';
import type { IdentityConfig } from './config.ts';
import { verifyCustomerPassword } from './password-hash.ts';
import { maskEmailForView } from './profile-account.ts';
import { emitRevocationEventsInTx } from './routes/revocations-internal.ts';
import type { SecurityRateLimiter } from './security-rate-limiter.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from './server.ts';
import { isUsableAccountStatus, verifySignedSessionCookieToken } from './session-policy.ts';
import { isSessionExpiredAt, sampleAuthoritativeNow } from './utils/db-clock.ts';
import { generateUUIDv7 } from './utils/uuid.ts';

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function hmacEmailQuotaKey(hmacSecret: string, normalizedEmail: string): string {
  return crypto.createHmac('sha256', hmacSecret).update(`ec-recipient:${normalizeEmail(normalizedEmail)}`).digest('hex');
}

function hmacEmailOtp(hmacSecret: string, otpCode: string): string {
  return crypto.createHmac('sha256', hmacSecret).update(`ec-otp:${otpCode}`).digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function generateSixDigitOtp(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function buildPendingEmailChangeView(row: {
  id: string;
  state_version: number;
  current_email: string;
  new_email: string;
  status: string;
  old_verified_at: Date | null;
  new_verified_at: Date | null;
  expires_at: Date;
  created_at: Date;
}): PendingEmailChangeView {
  const oldVerified = row.old_verified_at !== null;
  const newVerified = row.new_verified_at !== null;
  return {
    requestId: row.id,
    stateVersion: row.state_version,
    maskedCurrentEmail: maskEmailForView(row.current_email),
    maskedNewEmail: maskEmailForView(row.new_email),
    status: row.status as PendingEmailChangeView['status'],
    oldVerified,
    newVerified,
    readyToCommit: oldVerified && newVerified && row.status === 'PENDING_VERIFICATION',
    expiresAt: toIso(row.expires_at),
    resendAvailableAt: new Date(row.created_at.getTime() + EMAIL_CHANGE_RESEND_COOLDOWN_SECONDS * 1000).toISOString(),
    belongsToCurrentSession: true,
  };
}

export interface EmailChangeHandlerDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  rateLimiter: SecurityRateLimiter;
  now?: () => Date;
  otpGenerator?: () => string;
}

/**
 * 5 Customer Email Change Endpoints (T029 / SP-01..03=A / H2 / H3 / H4-A / N5 / C1 / M3 / BR-33 / R4a / R4b):
 * - GET  /api/v1/identity/profile/email-change/current
 * - POST /api/v1/identity/profile/email-change/initiate
 * - POST /api/v1/identity/profile/email-change/verify-otp
 * - POST /api/v1/identity/profile/email-change/cancel
 * - POST /api/v1/identity/profile/email-change/commit
 */
export function createEmailChangeHandlers(deps: EmailChangeHandlerDeps): {
  current: IdentityRouteHandler;
  initiate: IdentityRouteHandler;
  verifyOtp: IdentityRouteHandler;
  cancel: IdentityRouteHandler;
  commit: IdentityRouteHandler;
} {
  const { config, pool, rateLimiter, now } = deps;
  const otpGenerator = deps.otpGenerator ?? generateSixDigitOtp;
  const useSecureCookies = config.baseUrl.startsWith('https://');
  const buildWriterDisabledResponse = () =>
    jsonResponse(
      {
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Tính năng đổi địa chỉ email hiện tạm khóa do dịch vụ gửi thông báo xác thực chưa hoàn tất nâng cấp.',
      },
      503
    );

  const SINGLE_SQL_CURRENT = `
    SELECT s."id" AS "session_id",
           s."expires_at" AS "session_expires_at",
           s."idle_expires_at" AS "session_idle_expires_at",
           s."absolute_expires_at" AS "session_absolute_expires_at",
           s."email_change_projection_revision",
           u."id" AS "user_id",
           u."status" AS "user_status",
           {{OBS_EXPR}} AS "observed_at",
           ecr."id" AS "ecr_id",
           ecr."state_version" AS "ecr_state_version",
           ecr."current_email" AS "ecr_current_email",
           ecr."new_email" AS "ecr_new_email",
           ecr."status" AS "ecr_status",
           ecr."old_verified_at" AS "ecr_old_verified_at",
           ecr."new_verified_at" AS "ecr_new_verified_at",
           ecr."expires_at" AS "ecr_expires_at",
           ecr."created_at" AS "ecr_created_at"
      FROM "sessions" s
      JOIN "users" u ON u."id" = s."user_id"
      LEFT JOIN "email_change_requests" ecr
        ON ecr."user_id" = u."id"
       AND ecr."created_by_session_id" = s."id"
       AND ecr."status" = 'PENDING_VERIFICATION'
       AND ecr."initiated_status_epoch" = u."status_epoch"
       AND ecr."initiated_credential_version" = u."credential_version"
       AND ecr."expires_at" > {{OBS_EXPR}}
     WHERE s."token" = $1
     LIMIT 1
  `;

  async function readCurrentProjectionInSingleSql(
    q: { query: pg.Pool['query'] },
    token: string,
    overrideNow?: Date
  ) {
    const sql = SINGLE_SQL_CURRENT.replaceAll('{{OBS_EXPR}}', overrideNow ? '$2::timestamptz' : 'clock_timestamp()');
    const res = await q.query<{
      session_id: string;
      session_expires_at: Date;
      session_idle_expires_at: Date;
      session_absolute_expires_at: Date;
      email_change_projection_revision: string | number;
      user_id: string;
      user_status: string;
      observed_at: Date;
      ecr_id: string | null;
      ecr_state_version: number | null;
      ecr_current_email: string | null;
      ecr_new_email: string | null;
      ecr_status: string | null;
      ecr_old_verified_at: Date | null;
      ecr_new_verified_at: Date | null;
      ecr_expires_at: Date | null;
      ecr_created_at: Date | null;
    }>(sql, overrideNow ? [token, overrideNow] : [token]);
    const row = res.rows[0];
    if (!row) return null;
    const obsMs = row.observed_at.getTime();
    if (
      !isUsableAccountStatus(row.user_status) ||
      obsMs >= row.session_expires_at.getTime() ||
      obsMs >= row.session_idle_expires_at.getTime() ||
      obsMs >= row.session_absolute_expires_at.getTime()
    ) {
      return null;
    }

    const pendingRequest =
      row.ecr_id && row.ecr_current_email && row.ecr_new_email && row.ecr_expires_at && row.ecr_created_at
        ? buildPendingEmailChangeView({
            id: row.ecr_id,
            state_version: row.ecr_state_version ?? 1,
            current_email: row.ecr_current_email,
            new_email: row.ecr_new_email,
            status: 'PENDING_VERIFICATION',
            old_verified_at: row.ecr_old_verified_at,
            new_verified_at: row.ecr_new_verified_at,
            expires_at: row.ecr_expires_at,
            created_at: row.ecr_created_at,
          })
        : null;

    return GetCurrentEmailChangeResponseSchema.parse({
      userId: row.user_id,
      sessionId: row.session_id,
      emailChangeRevision: Number(row.email_change_projection_revision),
      observedAt: toIso(row.observed_at),
      pendingRequest,
    });
  }

  const current: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Chưa đăng nhập.' }, 401);
    }
    if (!config.emailChangeWriterV2Enabled) {
      ctx.logStep('email_change_current', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'rejected');
      return buildWriterDisabledResponse();
    }
    try {
      const projection = await readCurrentProjectionInSingleSql(pool, token, now ? now() : undefined);
      if (!projection) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập không còn hiệu lực.' }, 401);
      }
      ctx.logStep('email_change_current', performance.now() - started, 'OK', 'ok');
      return jsonResponse(projection, 200);
    } catch {
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Lỗi đọc trạng thái đổi email.' }, 503);
    }
  };

  const initiate: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'JSON không hợp lệ.' }, 400);
    }
    const parsed = InitiateEmailChangeRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Vui lòng nhập email mới và mật khẩu hiện tại.' }, 400);
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Chưa đăng nhập.' }, 401);
    }
    if (!config.emailChangeWriterV2Enabled) {
      ctx.logStep('email_change_initiate', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'rejected');
      return buildWriterDisabledResponse();
    }

    const edgeCheckNow = await sampleAuthoritativeNow(pool, now);

    // Edge IP rate throttle first
    const edgeCheck = await rateLimiter.consumeEdgeEmailChangeThrottle(ctx.clientIp, edgeCheckNow);
    if (!edgeCheck.allowed) {
      if (edgeCheck.status === 503) {
        return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Dịch vụ giới hạn tạm gián đoạn.' }, 503);
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED,
          message: 'Quá nhiều yêu cầu từ địa chỉ mạng hiện tại. Vui lòng thử lại sau.',
          retryAfterSeconds: edgeCheck.retryAfterSeconds,
        },
        429,
        { 'Retry-After': String(edgeCheck.retryAfterSeconds) }
      );
    }

    // Lightweight snapshot for Argon2 re-auth check BEFORE locking Layer 1..10
    let preInfo: {
      sessionId: string;
      userId: string;
      userStatus: string;
      currentEmail: string;
      passwordHash: string;
    };
    try {
      const preRes = await pool.query<{
        session_id: string;
        user_id: string;
        user_status: string;
        email: string;
        password_hash: string | null;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
        tx_now: Date;
      }>(
        `SELECT s."id" AS "session_id",
                s."user_id",
                u."status" AS "user_status",
                u."email",
                a."password_hash",
                s."expires_at",
                s."idle_expires_at",
                s."absolute_expires_at",
                clock_timestamp() AS "tx_now"
           FROM "sessions" s
           JOIN "users" u ON u."id" = s."user_id"
           LEFT JOIN "accounts" a ON a."user_id" = u."id" AND a."provider_id" = 'credential' AND a."account_id" = u."id"::text
          WHERE s."token" = $1
          LIMIT 1`,
        [token]
      );
      const r = preRes.rows[0];
      const preNow = r ? (now ? now() : r.tx_now) : new Date();
      if (!r || isSessionExpiredAt(r, preNow)) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }
      if (r.user_status === 'PENDING_CLOSURE') {
        return jsonResponse({ code: ProfileErrorCode.ACCOUNT_READ_ONLY, message: 'Tài khoản chờ đóng chỉ được xem.' }, 403);
      }
      if (r.user_status !== 'ACTIVE' || !r.password_hash) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không khả dụng.' }, 401);
      }
      preInfo = {
        sessionId: r.session_id,
        userId: r.user_id,
        userStatus: r.user_status,
        currentEmail: normalizeEmail(r.email),
        passwordHash: r.password_hash,
      };
    } catch {
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể kết nối Identity.' }, 503);
    }

    const normalizedNewEmail = normalizeEmail(parsed.data.newEmail);
    if (normalizedNewEmail === preInfo.currentEmail) {
      return jsonResponse(
        {
          code: ProfileErrorCode.EMAIL_CHANGE_SAME_AS_CURRENT,
          message: 'Email mới trùng với email hiện tại.',
          field: 'newEmail',
        },
        400
      );
    }

    // Shared 5/15m re-auth password verification outside DB locks
    const preReauthNow = await sampleAuthoritativeNow(pool, now);
    const preReauth = await rateLimiter.checkReauthAllowed(preInfo.userId, preReauthNow);
    if (!preReauth.allowed) {
      if (preReauth.status === 503) {
        return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Lỗi bộ đếm giới hạn.' }, 503);
      }
      return jsonResponse(
        {
          code: ProfileErrorCode.REAUTH_RATE_LIMITED,
          message: 'Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.',
          retryAfterSeconds: preReauth.retryAfterSeconds,
        },
        429,
        { 'Retry-After': String(preReauth.retryAfterSeconds) }
      );
    }

    const pwVerify = await verifyCustomerPassword(preInfo.passwordHash, parsed.data.currentPassword);
    const postReauthNow = await sampleAuthoritativeNow(pool, now);
    const postReauth = await rateLimiter.recordReauthResult(preInfo.userId, pwVerify.verified, postReauthNow);
    if (!postReauth.allowed && postReauth.status === 503) {
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Lỗi ghi nhận bộ đếm giới hạn.' }, 503);
    }
    if (!pwVerify.verified) {
      return jsonResponse(
        { code: ProfileErrorCode.INVALID_CURRENT_PASSWORD, message: 'Mật khẩu hiện tại không đúng.', field: 'currentPassword' },
        401
      );
    }

    // Generate distinct dual OTP pair BEFORE/OUTSIDE long lock wait (H3: up to 8 attempts)
    const otpOld = otpGenerator();
    let otpNew = '';
    for (let attempt = 0; attempt < EMAIL_CHANGE_MAX_DISTINCT_OTP_GENERATION_ATTEMPTS; attempt++) {
      const candidate = otpGenerator();
      if (candidate !== otpOld) {
        otpNew = candidate;
        break;
      }
    }
    if (!otpNew || otpNew === otpOld) {
      ctx.logStep('email_change_initiate_h3', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'error');
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể khởi tạo cặp mã OTP bảo mật.' }, 503);
    }

    const oldEmailHmac = hmacEmailQuotaKey(config.emailQuotaHmacKey, preInfo.currentEmail);
    const newEmailHmac = hmacEmailQuotaKey(config.emailQuotaHmacKey, normalizedNewEmail);
    const sortedRecipientHmacs = oldEmailHmac < newEmailHmac ? [oldEmailHmac, newEmailHmac] : [newEmailHmac, oldEmailHmac];

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Layer 1: users FOR UPDATE
      const userRes = await client.query<{
        id: string;
        email: string;
        status: string;
        email_version: number;
        credential_version: number;
        status_epoch: number;
      }>(
        `SELECT "id",
                "email",
                "status",
                "email_version",
                "credential_version",
                "status_epoch"
           FROM "users"
          WHERE "id" = $1
          FOR UPDATE`,
        [preInfo.userId]
      );
      const userRow = userRes.rows[0];
      if (!userRow || userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: userRow?.status === 'PENDING_CLOSURE' ? ProfileErrorCode.ACCOUNT_READ_ONLY : ProfileErrorCode.UNAUTHENTICATED,
            message: 'Tài khoản không khả dụng.',
          },
          userRow?.status === 'PENDING_CLOSURE' ? 403 : 401
        );
      }

      const canonicalCurrentEmail = normalizeEmail(userRow.email);
      if (normalizedNewEmail === canonicalCurrentEmail) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_SAME_AS_CURRENT, message: 'Email mới trùng email hiện tại.', field: 'newEmail' },
          400
        );
      }

      // Layer 2: accounts FOR SHARE (ensure password did not rotate mid-flight)
      const accRes = await client.query<{ password_hash: string | null }>(
        `SELECT "password_hash"
           FROM "accounts"
          WHERE "user_id" = $1 AND "provider_id" = 'credential' AND "account_id" = $1::text
          FOR SHARE`,
        [userRow.id]
      );
      if (accRes.rows[0]?.password_hash !== preInfo.passwordHash) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên xác thực đã thay đổi.' }, 401);
      }

      // Layer 3: sorted email_change_recipient_locks FOR UPDATE (H4-A serialized across accounts without deadlocks!)
      const lockInsertNow = await sampleAuthoritativeNow(client, now);
      await client.query(
        `INSERT INTO "email_change_recipient_locks" ("recipient_email_hmac", "updated_at")
         VALUES ($1, $3::timestamptz), ($2, $3::timestamptz)
         ON CONFLICT ("recipient_email_hmac") DO NOTHING`,
        [sortedRecipientHmacs[0], sortedRecipientHmacs[1], lockInsertNow]
      );
      await client.query(
        `SELECT "recipient_email_hmac"
           FROM "email_change_recipient_locks"
          WHERE "recipient_email_hmac" = ANY($1::char(64)[])
          ORDER BY "recipient_email_hmac" ASC
          FOR UPDATE`,
        [sortedRecipientHmacs]
      );

      // Layer 4: lock open requests BEFORE cooldown/quota/session checks
      const openReqRes = await client.query<{
        id: string;
        old_otp_verification_id: string;
        new_otp_verification_id: string;
        old_claim_check_id: string;
        new_claim_check_id: string;
        created_at: Date;
      }>(
        `SELECT "id", "old_otp_verification_id", "new_otp_verification_id", "old_claim_check_id", "new_claim_check_id", "created_at"
           FROM "email_change_requests"
          WHERE "user_id" = $1 AND "status" = 'PENDING_VERIFICATION'
          ORDER BY "id" ASC
          FOR UPDATE`,
        [userRow.id]
      );

      const oldReqIds = openReqRes.rows.map((r) => r.id);
      const oldVerifIds = openReqRes.rows.flatMap((r) => [r.old_otp_verification_id, r.new_otp_verification_id]).sort();
      const oldClaimIds = openReqRes.rows.flatMap((r) => [r.old_claim_check_id, r.new_claim_check_id]).sort();

      // Layer 5 & 6: lock pending OTPs & active claim checks in strict ascending order before Layer 9 sessions
      if (oldVerifIds.length > 0) {
        await client.query(
          `SELECT "id" FROM "verifications" WHERE "id" = ANY($1::uuid[]) AND "status" = 'PENDING' ORDER BY "id" ASC FOR UPDATE`,
          [oldVerifIds]
        );
      }
      if (oldClaimIds.length > 0) {
        await client.query(
          `SELECT "claim_id" FROM "claim_check_payloads" WHERE "claim_id" = ANY($1::uuid[]) AND "status" = 'ACTIVE' ORDER BY "claim_id" ASC FOR UPDATE`,
          [oldClaimIds]
        );
      }

      // Layer 9: Verify calling session active under ordered lock across all user sessions -> sample authoritative post-lock time!
      const sessRows = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
        email_change_projection_revision: string | number;
      }>(
        `SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at", "email_change_projection_revision"
           FROM "sessions"
          WHERE "user_id" = $1
          ORDER BY "id" ASC
          FOR UPDATE`,
        [userRow.id]
      );
      const txNow = await sampleAuthoritativeNow(client, now);
      const callingSess = sessRows.rows.find((s) => s.id === preInfo.sessionId);
      if (!callingSess || isSessionExpiredAt(callingSess, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      const windowStart = new Date(txNow.getTime() - EMAIL_CHANGE_REQUEST_WINDOW_MINUTES * 60_000);

      // Check 60s resend cooldown before quota/mutations
      const latestOpen = openReqRes.rows[openReqRes.rows.length - 1];
      if (latestOpen) {
        const elapsedMs = txNow.getTime() - latestOpen.created_at.getTime();
        if (elapsedMs < EMAIL_CHANGE_RESEND_COOLDOWN_SECONDS * 1000) {
          const retryAfter = Math.max(1, Math.ceil((EMAIL_CHANGE_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000));
          await recordDenialAuditWithSavepoint(client, {
            correlationId: `ec-init-cd-${preInfo.sessionId}`,
            actorType: 'CUSTOMER',
            actorUserId: userRow.id,
            action: 'EMAIL_CHANGE_INITIATE',
            targetUserId: userRow.id,
            targetType: 'EMAIL_CHANGE_REQUEST',
            targetId: latestOpen.id,
            reasonCode: ProfileErrorCode.EMAIL_CHANGE_COOLDOWN,
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: txNow,
          });
          await client.query('COMMIT');
          return jsonResponse(
            {
              code: ProfileErrorCode.EMAIL_CHANGE_COOLDOWN,
              message: `Vui lòng chờ ${retryAfter} giây trước khi gửi yêu cầu đổi email mới.`,
              retryAfterSeconds: retryAfter,
            },
            429,
            { 'Retry-After': String(retryAfter) }
          );
        }
      }

      // N5 user quota (3 requests / 15m / user, survives supersede & cancel)
      const userQuotaRes = await client.query<{ cnt: string | number; oldest: Date | null }>(
        `SELECT COUNT(*)::int AS "cnt", MIN("issued_at") AS "oldest"
           FROM "email_change_user_quota_ledger"
          WHERE "user_id" = $1 AND "issued_at" > $2::timestamptz`,
        [userRow.id, windowStart]
      );
      const userQuotaCount = Number(userQuotaRes.rows[0]?.cnt ?? 0);

      // H4-A / SP-02 (3A) recipient quota (<= 3 intents / 15m per normalized recipient across both accounts & sides)
      const recipQuotaRes = await client.query<{ recipient_email_hmac: string; cnt: string | number; oldest: Date | null }>(
        `SELECT "recipient_email_hmac", COUNT(*)::int AS "cnt", MIN("issued_at") AS "oldest"
           FROM "email_change_recipient_intent_ledger"
          WHERE "recipient_email_hmac" = ANY($1::char(64)[])
            AND "issued_at" > $2::timestamptz
          GROUP BY "recipient_email_hmac"`,
        [sortedRecipientHmacs, windowStart]
      );
      const recipQuotaExceeded = recipQuotaRes.rows.find(
        (r) => Number(r.cnt) >= EMAIL_CHANGE_MAX_NEW_INTENTS_PER_RECIPIENT_WINDOW
      );

      // Neutral quota denial (NEVER write ledgers on rejected initiate, zero OLD slot leak!)
      if (userQuotaCount >= EMAIL_CHANGE_MAX_REQUESTS_PER_USER_WINDOW || recipQuotaExceeded) {
        const oldestTs = recipQuotaExceeded?.oldest ?? userQuotaRes.rows[0]?.oldest ?? txNow;
        const retryAfter = Math.max(
          1,
          Math.ceil((oldestTs.getTime() + EMAIL_CHANGE_REQUEST_WINDOW_MINUTES * 60_000 - txNow.getTime()) / 1000)
        );
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-init-quota-${preInfo.sessionId}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_INITIATE',
          targetUserId: userRow.id,
          targetType: 'USER',
          targetId: userRow.id,
          reasonCode: ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: txNow,
        });
        await client.query('COMMIT');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED,
            message: 'Bạn đã đạt giới hạn gửi yêu cầu đổi email tạm thời. Vui lòng thử lại sau.',
            retryAfterSeconds: retryAfter,
          },
          429,
          { 'Retry-After': String(retryAfter) }
        );
      }

      // Layer 4, 5 & 6: Supersede any prior open email change requests + pending OTPs + active claim checks (already locked!)
      if (oldReqIds.length > 0) {
        await client.query(
          `UPDATE "email_change_requests"
              SET "status" = 'SUPERSEDED',
                  "state_version" = "state_version" + 1,
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[])`,
          [oldReqIds, txNow]
        );
        await client.query(
          `UPDATE "verifications"
              SET "status" = 'SUPERSEDED',
                  "revocation_reason" = 'SUPERSEDED_BY_NEW_INITIATE',
                  "revoked_at" = $2::timestamptz,
                  "updated_at" = $2::timestamptz
            WHERE "id" = ANY($1::uuid[]) AND "status" = 'PENDING'`,
          [oldVerifIds, txNow]
        );
        await client.query(
          `UPDATE "claim_check_payloads"
              SET "status" = 'REVOKED',
                  "revoked_at" = $2::timestamptz,
                  "encrypted_payload" = NULL
            WHERE "claim_id" = ANY($1::uuid[]) AND "status" = 'ACTIVE'`,
          [oldClaimIds, txNow]
        );
      }

      const requestId = generateUUIDv7(txNow.getTime());
      const oldVerifId = generateUUIDv7(txNow.getTime());
      const newVerifId = generateUUIDv7(txNow.getTime());
      const oldClaimId = generateUUIDv7(txNow.getTime());
      const newClaimId = generateUUIDv7(txNow.getTime());
      const otpExpiresAt = new Date(txNow.getTime() + EMAIL_CHANGE_OTP_TTL_MINUTES * 60_000);

      // Layer 5: Create 2 verification records (OLD + NEW) BEFORE referencing in ecr
      await client.query(
        `INSERT INTO "verifications" (
           "id", "identifier", "value", "user_id", "purpose", "target_email", "target_email_version",
           "otp_hmac_key_id", "otp_hmac", "attempt_count", "max_attempts", "status",
           "issued_at", "issued_credential_version", "expires_at", "created_at", "updated_at"
         )
         VALUES
           ($1, $3, 'CLAIM_CHECK', $5, 'EMAIL_CHANGE_OLD', $6, $8, 'v1', $9, 0, 5, 'PENDING', $11::timestamptz, $12, $13::timestamptz, $11::timestamptz, $11::timestamptz),
           ($2, $4, 'CLAIM_CHECK', $5, 'EMAIL_CHANGE_NEW', $7, $8, 'v1', $10, 0, 5, 'PENDING', $11::timestamptz, $12, $13::timestamptz, $11::timestamptz, $11::timestamptz)`,
        [
          oldVerifId,
          newVerifId,
          `ec-old:${requestId}`,
          `ec-new:${requestId}`,
          userRow.id,
          canonicalCurrentEmail,
          normalizedNewEmail,
          userRow.email_version,
          hmacEmailOtp(config.emailQuotaHmacKey, otpOld),
          hmacEmailOtp(config.emailQuotaHmacKey, otpNew),
          txNow,
          userRow.credential_version,
          otpExpiresAt,
        ]
      );

      // Layer 6: Seal Claim Check payloads (OTP ciphertext NEVER touches outbox/audit/logs)
      const emailChangeEncryptionKey = config.emailChangeClaimCheckEncryptionKey;
      if (!emailChangeEncryptionKey) {
        await client.query('ROLLBACK');
        return buildWriterDisabledResponse();
      }
      const oldCiphertext = sealClaimCheckPayload({
        encryptionKeySecret: emailChangeEncryptionKey,
        claimId: oldClaimId,
        purpose: 'EMAIL_CHANGE_OLD',
        payload: {
          requestId,
          toEmail: canonicalCurrentEmail,
          otp: otpOld,
          expiresAt: otpExpiresAt.toISOString(),
        },
      });
      const newCiphertext = sealClaimCheckPayload({
        encryptionKeySecret: emailChangeEncryptionKey,
        claimId: newClaimId,
        purpose: 'EMAIL_CHANGE_NEW',
        payload: {
          requestId,
          toEmail: normalizedNewEmail,
          otp: otpNew,
          expiresAt: otpExpiresAt.toISOString(),
        },
      });

      await client.query(
        `INSERT INTO "claim_check_payloads" (
           "claim_id", "reference_id", "user_id", "purpose", "status", "encrypted_payload", "expires_at", "created_at"
         )
         VALUES
           ($1, $3, $4, 'EMAIL_CHANGE_OLD', 'ACTIVE', $5, $7::timestamptz, $8::timestamptz),
           ($2, $3, $4, 'EMAIL_CHANGE_NEW', 'ACTIVE', $6, $7::timestamptz, $8::timestamptz)`,
        [
          oldClaimId,
          newClaimId,
          requestId,
          userRow.id,
          oldCiphertext,
          newCiphertext,
          otpExpiresAt,
          txNow,
        ]
      );

      // Layer 4: Insert email_change_requests (SP-03=A created_by_session_id = session A)
      await client.query(
        `INSERT INTO "email_change_requests" (
           "id", "user_id", "created_by_session_id", "initiated_email_version", "initiated_credential_version",
           "initiated_status_epoch", "current_email", "new_email", "status",
           "old_otp_verification_id", "new_otp_verification_id", "old_claim_check_id", "new_claim_check_id",
           "state_version", "expires_at", "created_at", "updated_at"
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_VERIFICATION', $9, $10, $11, $12, 1, $13::timestamptz, $14::timestamptz, $14::timestamptz)`,
        [
          requestId,
          userRow.id,
          preInfo.sessionId,
          userRow.email_version,
          userRow.credential_version,
          userRow.status_epoch,
          canonicalCurrentEmail,
          normalizedNewEmail,
          oldVerifId,
          newVerifId,
          oldClaimId,
          newClaimId,
          otpExpiresAt,
          txNow,
        ]
      );

      // Bump projection_revision across ALL sessions of this user (R4b)
      const revUpd = await client.query<{ id: string; email_change_projection_revision: string | number }>(
        `UPDATE "sessions"
            SET "email_change_projection_revision" = "email_change_projection_revision" + 1
          WHERE "user_id" = $1
          RETURNING "id", "email_change_projection_revision"`,
        [userRow.id]
      );
      const nextRev = Number(
        revUpd.rows.find((s) => s.id === preInfo.sessionId)?.email_change_projection_revision ??
          Number(callingSess.email_change_projection_revision) + 1
      );

      // Layer 10: Durable quota ledgers (N5 24h retention) + outbox events + AUD-03 audit
      const ledgerRetention = new Date(txNow.getTime() + 24 * 60 * 60 * 1000);
      await client.query(
        `INSERT INTO "email_change_user_quota_ledger" ("id", "user_id", "request_id", "issued_at", "retention_expires_at")
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz)`,
        [generateUUIDv7(txNow.getTime()), userRow.id, requestId, txNow, ledgerRetention]
      );
      await client.query(
        `INSERT INTO "email_change_recipient_intent_ledger" (
           "id", "recipient_email_hmac", "intent_key", "source_request_id", "side", "issued_at", "retention_expires_at"
         )
         VALUES
           ($1, $3, $4, $7, 'OLD', $8::timestamptz, $9::timestamptz),
           ($2, $5, $6, $7, 'NEW', $8::timestamptz, $9::timestamptz)`,
        [
          generateUUIDv7(txNow.getTime()),
          generateUUIDv7(txNow.getTime()),
          oldEmailHmac,
          generateUUIDv7(txNow.getTime()),
          newEmailHmac,
          generateUUIDv7(txNow.getTime()),
          requestId,
          txNow,
          ledgerRetention,
        ]
      );

      const oldOutboxEv = OutboxNotificationClaimCheckV2OtpEventSchema.parse({
        schemaVersion: 2,
        eventId: generateUUIDv7(txNow.getTime()),
        claimId: oldClaimId,
        requestId,
        purpose: 'EMAIL_CHANGE_OLD',
        emailVersion: userRow.email_version,
        issuedAt: toIso(txNow),
        expiresAt: toIso(otpExpiresAt),
      });
      const newOutboxEv = OutboxNotificationClaimCheckV2OtpEventSchema.parse({
        schemaVersion: 2,
        eventId: generateUUIDv7(txNow.getTime()),
        claimId: newClaimId,
        requestId,
        purpose: 'EMAIL_CHANGE_NEW',
        emailVersion: userRow.email_version,
        issuedAt: toIso(txNow),
        expiresAt: toIso(otpExpiresAt),
      });

      await client.query(
        `INSERT INTO "outbox_events" ("id", "aggregate_type", "aggregate_id", "event_type", "payload", "status", "created_at")
         VALUES
           ($1, 'notification', $5, 'EMAIL_CHANGE_OTP_DISPATCH', $3::jsonb, 'PENDING', $6::timestamptz),
           ($2, 'notification', $5, 'EMAIL_CHANGE_OTP_DISPATCH', $4::jsonb, 'PENDING', $6::timestamptz)`,
        [
          oldOutboxEv.eventId,
          newOutboxEv.eventId,
          JSON.stringify(oldOutboxEv),
          JSON.stringify(newOutboxEv),
          userRow.id,
          txNow,
        ]
      );

      await writeMandatorySourceAuditEvent(client, {
        correlationId: `ec-initiate-${requestId}`,
        actorType: 'CUSTOMER',
        actorUserId: userRow.id,
        action: 'CUSTOMER_EMAIL_CHANGE_INITIATED',
        targetUserId: userRow.id,
        targetType: 'EMAIL_CHANGE_REQUEST',
        targetId: requestId,
        outcome: 'SUCCESS',
        reasonCode: 'DUAL_OTP_ISSUED',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: txNow,
      });

      await client.query('COMMIT');

      const pendingView = buildPendingEmailChangeView({
        id: requestId,
        state_version: 1,
        current_email: canonicalCurrentEmail,
        new_email: normalizedNewEmail,
        status: 'PENDING_VERIFICATION',
        old_verified_at: null,
        new_verified_at: null,
        expires_at: otpExpiresAt,
        created_at: txNow,
      });

      ctx.logStep('email_change_initiate', performance.now() - started, 'INITIATED', 'ok');
      return jsonResponse(
        InitiateEmailChangeResponseSchema.parse({
          userId: userRow.id,
          sessionId: preInfo.sessionId,
          emailChangeRevision: nextRev,
          observedAt: toIso(txNow),
          request: pendingView,
          message:
            'Nếu email mới hợp lệ, mã xác nhận 6 chữ số đã được phát hành tới cả hộp thư hiện tại và hộp thư mới.',
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể khởi tạo đổi email lúc này.' }, 503);
    } finally {
      client.release();
    }
  };

  const verifyOtp: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'JSON không hợp lệ.' }, 400);
    }
    const parsed = VerifyEmailChangeOtpRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Mã OTP phải gồm đúng 6 chữ số.' }, 400);
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Chưa đăng nhập.' }, 401);
    }
    if (!config.emailChangeWriterV2Enabled) {
      ctx.logStep('email_change_verify_otp', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'rejected');
      return buildWriterDisabledResponse();
    }

    const client = await pool.connect();

    try {
      const ptrRes = await client.query<{ id: string; user_id: string }>(
        'SELECT "id", "user_id" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const ptr = ptrRes.rows[0];
      if (!ptr) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      await client.query('BEGIN');

      // Layer 1: users FOR UPDATE
      const userRes = await client.query<{
        id: string;
        status: string;
        status_epoch: number;
        credential_version: number;
      }>(
        `SELECT "id", "status", "status_epoch", "credential_version"
           FROM "users" WHERE "id" = $1 FOR UPDATE`,
        [ptr.user_id]
      );
      const userRow = userRes.rows[0];
      if (!userRow || userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: userRow?.status === 'PENDING_CLOSURE' ? ProfileErrorCode.ACCOUNT_READ_ONLY : ProfileErrorCode.UNAUTHENTICATED,
            message: 'Tài khoản không được phép xác nhận OTP.',
          },
          userRow?.status === 'PENDING_CLOSURE' ? 403 : 401
        );
      }

      // Layer 4: email_change_requests FOR UPDATE
      const ecrRes = await client.query<{
        id: string;
        user_id: string;
        created_by_session_id: string;
        initiated_status_epoch: number;
        initiated_credential_version: number;
        current_email: string;
        new_email: string;
        status: string;
        old_otp_verification_id: string;
        new_otp_verification_id: string;
        old_claim_check_id: string;
        new_claim_check_id: string;
        old_verified_at: Date | null;
        new_verified_at: Date | null;
        state_version: number;
        expires_at: Date;
        created_at: Date;
      }>(
        'SELECT * FROM "email_change_requests" WHERE "id" = $1 AND "user_id" = $2 FOR UPDATE',
        [parsed.data.requestId, userRow.id]
      );
      const ecr = ecrRes.rows[0];
      if (!ecr) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_NOT_FOUND, message: 'Không tìm thấy yêu cầu đổi email.' },
          404
        );
      }

      // Layer 5 & 6: lock BOTH OLD and NEW verifications + claim_check_payloads in strict ascending order before Layer 9 sessions
      const targetVerifId = parsed.data.side === 'OLD' ? ecr.old_otp_verification_id : ecr.new_otp_verification_id;
      const targetClaimId = parsed.data.side === 'OLD' ? ecr.old_claim_check_id : ecr.new_claim_check_id;
      const verifIdsSorted = [ecr.old_otp_verification_id, ecr.new_otp_verification_id].sort();
      const claimIdsSorted = [ecr.old_claim_check_id, ecr.new_claim_check_id].sort();

      const verifRes = await client.query<{
        id: string;
        otp_hmac: string;
        attempt_count: number;
        max_attempts: number;
        status: string;
        expires_at: Date;
      }>('SELECT * FROM "verifications" WHERE "id" = ANY($1::uuid[]) ORDER BY "id" ASC FOR UPDATE', [verifIdsSorted]);
      const verif = verifRes.rows.find((v) => v.id === targetVerifId);

      await client.query(
        'SELECT "claim_id" FROM "claim_check_payloads" WHERE "claim_id" = ANY($1::uuid[]) ORDER BY "claim_id" ASC FOR UPDATE',
        [claimIdsSorted]
      );

      // Layer 9: Lock calling session (ordered) and verify active with authoritative post-lock time
      const sessList = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
        email_change_projection_revision: string | number;
      }>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at", "email_change_projection_revision" FROM "sessions" WHERE "user_id" = $1 ORDER BY "id" ASC FOR UPDATE',
        [userRow.id]
      );
      const postLockNow = await sampleAuthoritativeNow(client, now);
      const callingSess = sessList.rows.find((s) => s.id === ptr.id);
      if (!callingSess || isSessionExpiredAt(callingSess, postLockNow)) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      // SP-03 = A: strict logical session ownership
      if (ecr.created_by_session_id !== ptr.id) {
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-otp-sess-${ecr.id}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_VERIFY_OTP',
          targetUserId: userRow.id,
          targetType: 'EMAIL_CHANGE_REQUEST',
          targetId: ecr.id,
          reasonCode: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: postLockNow,
        });
        await client.query('COMMIT');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH,
            message: 'Yêu cầu đổi email chỉ có thể hoàn tất trên đúng phiên đăng nhập đã khởi tạo.',
          },
          403
        );
      }

      if (ecr.status === 'SUPERSEDED' || ecr.status === 'CANCELLED' || ecr.status === 'REVOKED' || ecr.status === 'COMPLETED') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_SUPERSEDED,
            message: 'Yêu cầu đổi email này đã bị thay thế, hủy hoặc hoàn tất trước đó.',
          },
          409
        );
      }

      // Redis 15/60m account OTP fail budget check (potentially blocking external call) -> resample & revalidate deadlines right after!
      const budgetPre = await rateLimiter.checkOtpFailBudgetAllowed(userRow.id, postLockNow);
      const txNow = await sampleAuthoritativeNow(client, now);

      // Always revalidate session AFTER external Redis interaction before emitting any audit or mutation
      if (isSessionExpiredAt(callingSess, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      if (!budgetPre.allowed) {
        if (budgetPre.status === 503) {
          await client.query('ROLLBACK');
          return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Dịch vụ kiểm tra giới hạn OTP gián đoạn.' }, 503);
        }
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-otp-budget-${parsed.data.requestId}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_VERIFY_OTP',
          targetUserId: userRow.id,
          targetType: 'EMAIL_CHANGE_REQUEST',
          targetId: parsed.data.requestId,
          reasonCode: ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: txNow,
        });
        await client.query('COMMIT');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED,
            message: 'Bạn đã nhập sai OTP quá nhiều lần trong 60 phút. Vui lòng thử lại sau.',
            retryAfterSeconds: budgetPre.retryAfterSeconds,
          },
          429,
          { 'Retry-After': String(budgetPre.retryAfterSeconds) }
        );
      }

      if (
        ecr.status === 'EXPIRED' ||
        txNow >= ecr.expires_at ||
        ecr.initiated_status_epoch !== userRow.status_epoch ||
        ecr.initiated_credential_version !== userRow.credential_version
      ) {
        if (ecr.status === 'PENDING_VERIFICATION') {
          await client.query(
            `UPDATE "email_change_requests" SET "status" = 'EXPIRED', "state_version" = "state_version" + 1, "updated_at" = $2::timestamptz WHERE "id" = $1`,
            [ecr.id, txNow]
          );
          await client.query(
            `UPDATE "verifications" SET "status" = 'EXPIRED', "updated_at" = $2::timestamptz WHERE "id" = ANY($1::uuid[]) AND "status" = 'PENDING'`,
            [verifIdsSorted, txNow]
          );
          await client.query(
            `UPDATE "claim_check_payloads" SET "status" = 'EXPIRED', "encrypted_payload" = NULL WHERE "claim_id" = ANY($1::uuid[]) AND "status" = 'ACTIVE'`,
            [claimIdsSorted]
          );
          await client.query(
            'UPDATE "sessions" SET "email_change_projection_revision" = "email_change_projection_revision" + 1 WHERE "user_id" = $1',
            [userRow.id]
          );
        }
        await client.query('COMMIT');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_EXPIRED, message: 'Mã OTP đổi email đã hết hạn 15 phút.' },
          410
        );
      }

      const sideAlreadyVerified =
        (parsed.data.side === 'OLD' && ecr.old_verified_at !== null) ||
        (parsed.data.side === 'NEW' && ecr.new_verified_at !== null);

      const providedOtpHmac = hmacEmailOtp(config.emailQuotaHmacKey, parsed.data.otpCode);
      const otpMatch = Boolean(verif && constantTimeHexEqual(providedOtpHmac, verif.otp_hmac));

      if (sideAlreadyVerified) {
        if (!otpMatch) {
          await client.query('ROLLBACK');
          return jsonResponse(
            { code: ProfileErrorCode.EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED, message: 'Mã OTP không đúng.' },
            400
          );
        }
        const curRev = Number(callingSess.email_change_projection_revision);
        await client.query('COMMIT');
        return jsonResponse(
          VerifyEmailChangeOtpResponseSchema.parse({
            userId: userRow.id,
            sessionId: ptr.id,
            requestId: ecr.id,
            emailChangeRevision: curRev,
            observedAt: toIso(txNow),
            verifiedSide: parsed.data.side,
            idempotentSideReplay: true,
            request: buildPendingEmailChangeView(ecr),
          }),
          200
        );
      }

      if (!verif || verif.status !== 'PENDING') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED,
            message: 'Mã OTP của phía này đã bị khóa do vượt số lần thử sai tối đa.',
          },
          429
        );
      }

      if (txNow >= verif.expires_at) {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED,
            message: 'Mã OTP đổi email đã hết hạn 15 phút.',
          },
          400
        );
      }

      if (!otpMatch) {
        const nextAttempt = verif.attempt_count + 1;
        const exhausted = nextAttempt >= verif.max_attempts;
        const nextStatus = exhausted ? 'REVOKED' : 'PENDING';
        await client.query(
          `UPDATE "verifications"
              SET "attempt_count" = $2,
                  "status" = $3::text,
                  "revocation_reason" = CASE WHEN $3::text = 'REVOKED' THEN 'OTP_ATTEMPTS_EXCEEDED' ELSE NULL END,
                  "revoked_at" = CASE WHEN $3::text = 'REVOKED' THEN $4::timestamptz ELSE NULL::timestamptz END,
                  "updated_at" = $4::timestamptz
            WHERE "id" = $1`,
          [verif.id, nextAttempt, nextStatus, txNow]
        );
        if (exhausted) {
          await client.query(
            `UPDATE "claim_check_payloads" SET "status" = 'REVOKED', "revoked_at" = $2::timestamptz, "encrypted_payload" = NULL WHERE "claim_id" = $1`,
            [targetClaimId, txNow]
          );
        }

        const budgetPost = await rateLimiter.recordOtpFailure(userRow.id, txNow);
        if (!budgetPost.allowed && budgetPost.status === 503) {
          await client.query('ROLLBACK');
          return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Lỗi dịch vụ giới hạn OTP.' }, 503);
        }

        const failAuditNow = await sampleAuthoritativeNow(client, now);
        const errCode =
          !budgetPost.allowed && budgetPost.status === 429
            ? ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED
            : exhausted
              ? ProfileErrorCode.EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED
              : ProfileErrorCode.EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED;

        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-otp-fail-${ecr.id}-${parsed.data.side}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_VERIFY_OTP',
          targetUserId: userRow.id,
          targetType: 'VERIFICATION_OTP',
          targetId: verif.id,
          reasonCode: errCode,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: failAuditNow,
        });
        await client.query('COMMIT');

        if (errCode === ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED && !budgetPost.allowed && budgetPost.status === 429) {
          return jsonResponse(
            {
              code: errCode,
              message: 'Vượt ngưỡng 15 lần sai OTP trong 60 phút. Vui lòng thử lại sau.',
              retryAfterSeconds: budgetPost.retryAfterSeconds,
            },
            429,
            { 'Retry-After': String(budgetPost.retryAfterSeconds) }
          );
        }
        return jsonResponse(
          {
            code: errCode,
            message: exhausted ? 'Bạn đã nhập sai OTP 5 lần cho hộp thư này.' : 'Mã OTP không chính xác.',
            field: 'otpCode',
          },
          exhausted ? 429 : 400
        );
      }

      // Valid OTP -> consume verification, revoke claim check ciphertext, advance state_version + projection_revision
      await client.query(
        `UPDATE "verifications" SET "status" = 'CONSUMED', "consumed_at" = $2::timestamptz, "updated_at" = $2::timestamptz WHERE "id" = $1`,
        [verif.id, txNow]
      );
      await client.query(
        `UPDATE "claim_check_payloads" SET "status" = 'REVOKED', "revoked_at" = $2::timestamptz, "encrypted_payload" = NULL WHERE "claim_id" = $1 AND "status" = 'ACTIVE'`,
        [targetClaimId, txNow]
      );

      const updatedEcrRes = await client.query<{
        id: string;
        state_version: number;
        current_email: string;
        new_email: string;
        status: string;
        old_verified_at: Date | null;
        new_verified_at: Date | null;
        expires_at: Date;
        created_at: Date;
      }>(
        parsed.data.side === 'OLD'
          ? `UPDATE "email_change_requests"
                SET "old_verified_at" = $2::timestamptz,
                    "state_version" = "state_version" + 1,
                    "updated_at" = $2::timestamptz
              WHERE "id" = $1
              RETURNING "id", "state_version", "current_email", "new_email", "status", "old_verified_at", "new_verified_at", "expires_at", "created_at"`
          : `UPDATE "email_change_requests"
                SET "new_verified_at" = $2::timestamptz,
                    "state_version" = "state_version" + 1,
                    "updated_at" = $2::timestamptz
              WHERE "id" = $1
              RETURNING "id", "state_version", "current_email", "new_email", "status", "old_verified_at", "new_verified_at", "expires_at", "created_at"`,
        [ecr.id, txNow]
      );
      const updatedEcr = updatedEcrRes.rows[0]!;

      const sessRevRes = await client.query<{ id: string; email_change_projection_revision: string | number }>(
        `UPDATE "sessions"
            SET "email_change_projection_revision" = "email_change_projection_revision" + 1
          WHERE "user_id" = $1
          RETURNING "id", "email_change_projection_revision"`,
        [userRow.id]
      );
      const nextRev = Number(
        sessRevRes.rows.find((s) => s.id === ptr.id)?.email_change_projection_revision ??
          Number(callingSess.email_change_projection_revision) + 1
      );

      await writeMandatorySourceAuditEvent(client, {
        correlationId: `ec-otp-ok-${ecr.id}-${parsed.data.side}`,
        actorType: 'CUSTOMER',
        actorUserId: userRow.id,
        action: 'CUSTOMER_EMAIL_CHANGE_OTP_VERIFIED',
        targetUserId: userRow.id,
        targetType: 'EMAIL_CHANGE_REQUEST',
        targetId: ecr.id,
        outcome: 'SUCCESS',
        reasonCode: parsed.data.side === 'OLD' ? 'OLD_OTP_VERIFIED' : 'NEW_OTP_VERIFIED',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: txNow,
      });

      await client.query('COMMIT');
      ctx.logStep('email_change_verify_otp', performance.now() - started, 'VERIFIED', 'ok');
      return jsonResponse(
        VerifyEmailChangeOtpResponseSchema.parse({
          userId: userRow.id,
          sessionId: ptr.id,
          requestId: updatedEcr.id,
          emailChangeRevision: nextRev,
          observedAt: toIso(txNow),
          verifiedSide: parsed.data.side,
          idempotentSideReplay: false,
          request: buildPendingEmailChangeView(updatedEcr),
        }),
        200
      );
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const pgCode = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'ERR_UNKNOWN';
      ctx.logStep('email_change_verify_otp', performance.now() - started, pgCode, 'error');
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể xác minh mã OTP lúc này.' }, 503);
    } finally {
      client.release();
    }
  };

  const cancel: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'JSON không hợp lệ.' }, 400);
    }
    const parsed = CancelEmailChangeRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Thiếu requestId để hủy.' }, 400);
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Chưa đăng nhập.' }, 401);
    }
    if (!config.emailChangeWriterV2Enabled) {
      ctx.logStep('email_change_cancel', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'rejected');
      return buildWriterDisabledResponse();
    }

    const client = await pool.connect();

    try {
      const ptrRes = await client.query<{ id: string; user_id: string }>(
        'SELECT "id", "user_id" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const ptr = ptrRes.rows[0];
      if (!ptr) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập hết hạn.' }, 401);
      }

      await client.query('BEGIN');

      const userRes = await client.query<{ id: string; status: string }>(
        'SELECT "id", "status" FROM "users" WHERE "id" = $1 FOR UPDATE',
        [ptr.user_id]
      );
      const userRow = userRes.rows[0];
      if (!userRow || userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: userRow?.status === 'PENDING_CLOSURE' ? ProfileErrorCode.ACCOUNT_READ_ONLY : ProfileErrorCode.UNAUTHENTICATED,
            message: 'Tài khoản không khả dụng.',
          },
          userRow?.status === 'PENDING_CLOSURE' ? 403 : 401
        );
      }

      const ecrRes = await client.query<{
        id: string;
        created_by_session_id: string;
        status: string;
        old_otp_verification_id: string;
        new_otp_verification_id: string;
        old_claim_check_id: string;
        new_claim_check_id: string;
      }>(
        `SELECT "id", "created_by_session_id", "status",
                "old_otp_verification_id", "new_otp_verification_id",
                "old_claim_check_id", "new_claim_check_id"
           FROM "email_change_requests"
          WHERE "id" = $1 AND "user_id" = $2
          FOR UPDATE`,
        [parsed.data.requestId, userRow.id]
      );
      const ecr = ecrRes.rows[0];
      if (!ecr) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_NOT_FOUND, message: 'Không tìm thấy yêu cầu đổi email.' },
          404
        );
      }

      // Layer 5 & 6 before Layer 9 sessions lock
      if (ecr.status === 'PENDING_VERIFICATION') {
        await client.query(
          'SELECT "id" FROM "verifications" WHERE "id" = ANY($1::uuid[]) AND "status" = \'PENDING\' ORDER BY "id" ASC FOR UPDATE',
          [[ecr.old_otp_verification_id, ecr.new_otp_verification_id].sort()]
        );
        await client.query(
          'SELECT "claim_id" FROM "claim_check_payloads" WHERE "claim_id" = ANY($1::uuid[]) AND "status" = \'ACTIVE\' ORDER BY "claim_id" ASC FOR UPDATE',
          [[ecr.old_claim_check_id, ecr.new_claim_check_id].sort()]
        );
      }

      const sessList = await client.query<{ id: string; expires_at: Date; idle_expires_at: Date; absolute_expires_at: Date }>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at" FROM "sessions" WHERE "user_id" = $1 ORDER BY "id" ASC FOR UPDATE',
        [userRow.id]
      );
      const txNow = await sampleAuthoritativeNow(client, now);
      const callingSess = sessList.rows.find((s) => s.id === ptr.id);
      if (!callingSess || isSessionExpiredAt(callingSess, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      if (ecr.created_by_session_id !== ptr.id) {
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-cancel-sess-${ecr.id}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_CANCEL',
          targetUserId: userRow.id,
          targetType: 'EMAIL_CHANGE_REQUEST',
          targetId: ecr.id,
          reasonCode: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: txNow,
        });
        await client.query('COMMIT');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH, message: 'Chỉ phiên khởi tạo mới được phép hủy yêu cầu.' },
          403
        );
      }

      if (ecr.status === 'PENDING_VERIFICATION') {
        await client.query(
          `UPDATE "verifications"
              SET "status" = 'REVOKED', "revocation_reason" = 'USER_CANCELLED', "revoked_at" = $2::timestamptz, "updated_at" = $2::timestamptz
            WHERE "id" IN ($1, $3) AND "status" = 'PENDING'`,
          [ecr.old_otp_verification_id, txNow, ecr.new_otp_verification_id]
        );
        await client.query(
          `UPDATE "claim_check_payloads"
              SET "status" = 'REVOKED', "revoked_at" = $2::timestamptz, "encrypted_payload" = NULL
            WHERE "claim_id" IN ($1, $3) AND "status" = 'ACTIVE'`,
          [ecr.old_claim_check_id, txNow, ecr.new_claim_check_id]
        );
        await client.query(
          `UPDATE "email_change_requests"
              SET "status" = 'CANCELLED', "state_version" = "state_version" + 1, "updated_at" = $2::timestamptz
            WHERE "id" = $1`,
          [ecr.id, txNow]
        );
      }

      const revUpd = await client.query<{ id: string; email_change_projection_revision: string | number }>(
        `UPDATE "sessions"
            SET "email_change_projection_revision" = "email_change_projection_revision" + 1
          WHERE "user_id" = $1
          RETURNING "id", "email_change_projection_revision"`,
        [userRow.id]
      );
      const nextRev = Number(revUpd.rows.find((s) => s.id === ptr.id)?.email_change_projection_revision ?? 1);

      await writeMandatorySourceAuditEvent(client, {
        correlationId: `ec-cancel-${ecr.id}`,
        actorType: 'CUSTOMER',
        actorUserId: userRow.id,
        action: 'CUSTOMER_EMAIL_CHANGE_CANCELLED',
        targetUserId: userRow.id,
        targetType: 'EMAIL_CHANGE_REQUEST',
        targetId: ecr.id,
        outcome: 'SUCCESS',
        reasonCode: 'CANCELLED_BY_OWNER',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: txNow,
      });

      await client.query('COMMIT');
      ctx.logStep('email_change_cancel', performance.now() - started, 'CANCELLED', 'ok');
      return jsonResponse(
        CancelEmailChangeResponseSchema.parse({
          userId: userRow.id,
          sessionId: ptr.id,
          requestId: ecr.id,
          cancelled: true,
          status: 'CANCELLED',
          emailChangeRevision: nextRev,
          observedAt: toIso(txNow),
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể hủy yêu cầu đổi email lúc này.' }, 503);
    } finally {
      client.release();
    }
  };

  const commit: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'JSON không hợp lệ.' }, 400);
    }
    const parsed = CommitEmailChangeRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Thiếu requestId để chốt đổi email.' }, 400);
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Chưa đăng nhập.' }, 401);
    }
    if (!config.emailChangeWriterV2Enabled) {
      ctx.logStep('email_change_commit', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'rejected');
      return buildWriterDisabledResponse();
    }

    const client = await pool.connect();

    try {
      const ptrRes = await client.query<{ id: string; user_id: string }>(
        'SELECT "id", "user_id" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const ptr = ptrRes.rows[0];
      if (!ptr) {
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      await client.query('BEGIN');

      // Layer 1: users FOR UPDATE
      const userRes = await client.query<{
        id: string;
        name: string;
        email: string;
        status: string;
        email_version: number;
        status_epoch: number;
        credential_version: number;
      }>(
        `SELECT "id", "name", "email", "status", "email_version", "status_epoch", "credential_version"
           FROM "users" WHERE "id" = $1 FOR UPDATE`,
        [ptr.user_id]
      );
      const userRow = userRes.rows[0];
      if (!userRow || userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: userRow?.status === 'PENDING_CLOSURE' ? ProfileErrorCode.ACCOUNT_READ_ONLY : ProfileErrorCode.UNAUTHENTICATED,
            message: 'Tài khoản không khả dụng.',
          },
          userRow?.status === 'PENDING_CLOSURE' ? 403 : 401
        );
      }

      // Layer 4: email_change_requests FOR UPDATE
      const ecrRes = await client.query<{
        id: string;
        created_by_session_id: string;
        initiated_status_epoch: number;
        initiated_credential_version: number;
        current_email: string;
        new_email: string;
        status: string;
        old_otp_verification_id: string;
        new_otp_verification_id: string;
        old_claim_check_id: string;
        new_claim_check_id: string;
        old_verified_at: Date | null;
        new_verified_at: Date | null;
        expires_at: Date;
      }>(
        'SELECT * FROM "email_change_requests" WHERE "id" = $1 AND "user_id" = $2 FOR UPDATE',
        [parsed.data.requestId, userRow.id]
      );
      const ecr = ecrRes.rows[0];
      if (!ecr) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_NOT_FOUND, message: 'Không tìm thấy yêu cầu đổi email.' },
          404
        );
      }

      // Layer 5 -> 6 -> 7: Acquire ALL mutable business row locks in strict ascending order BEFORE Layer 9 sessions & time sampling
      await client.query(
        `SELECT "id"
           FROM "verifications"
          WHERE "user_id" = $1
            AND (
              "id" = ANY($2::uuid[])
              OR ("purpose" IN ('EMAIL_VERIFICATION', 'PASSWORD_RESET') AND "status" = 'PENDING')
            )
          ORDER BY "id" ASC
          FOR UPDATE`,
        [userRow.id, [ecr.old_otp_verification_id, ecr.new_otp_verification_id].sort()]
      );
      await client.query(
        `SELECT "claim_id"
           FROM "claim_check_payloads"
          WHERE "claim_id" = ANY($1::uuid[])
          ORDER BY "claim_id" ASC
          FOR UPDATE`,
        [[ecr.old_claim_check_id, ecr.new_claim_check_id].sort()]
      );
      await client.query(
        `SELECT "id"
           FROM "password_recovery_reset_grants"
          WHERE "user_id" = $1
            AND "status" = 'ACTIVE'
          ORDER BY "id" ASC
          FOR UPDATE`,
        [userRow.id]
      );

      // Layer 9: Lock all user sessions ORDER BY id ASC AFTER Layers 5..7, then sample authoritative post-lock time
      const sessList = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
        email_change_projection_revision: string | number;
      }>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at", "email_change_projection_revision" FROM "sessions" WHERE "user_id" = $1 ORDER BY "id" ASC FOR UPDATE',
        [userRow.id]
      );
      const txNow = await sampleAuthoritativeNow(client, now);
      const callingSess = sessList.rows.find((s) => s.id === ptr.id);
      if (!callingSess || isSessionExpiredAt(callingSess, txNow)) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      if (ecr.created_by_session_id !== ptr.id) {
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `ec-commit-sess-${ecr.id}`,
          actorType: 'CUSTOMER',
          actorUserId: userRow.id,
          action: 'EMAIL_CHANGE_COMMIT',
          targetUserId: userRow.id,
          targetType: 'EMAIL_CHANGE_REQUEST',
          targetId: ecr.id,
          reasonCode: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH,
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: txNow,
        });
        await client.query('COMMIT');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH, message: 'Chỉ phiên khởi tạo mới được phép chốt đổi email.' },
          403
        );
      }

      // Idempotent replay on already COMPLETED request in session A
      if (ecr.status === 'COMPLETED') {
        const curRev = Number(callingSess.email_change_projection_revision);
        await client.query('COMMIT');
        return jsonResponse(
          CommitEmailChangeResponseSchema.parse({
            userId: userRow.id,
            sessionId: ptr.id,
            requestId: ecr.id,
            completed: true,
            newEmail: ecr.new_email,
            emailVerified: true,
            currentSessionPreserved: true,
            otherSessionsRevoked: true,
            idempotentReplay: true,
            emailChangeRevision: curRev,
            observedAt: toIso(txNow),
          }),
          200
        );
      }

      if (ecr.status === 'SUPERSEDED' || ecr.status === 'CANCELLED' || ecr.status === 'REVOKED') {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_SUPERSEDED, message: 'Yêu cầu đổi email đã bị hủy hoặc thay thế.' },
          409
        );
      }

      if (
        ecr.status === 'EXPIRED' ||
        txNow >= ecr.expires_at ||
        ecr.initiated_status_epoch !== userRow.status_epoch ||
        ecr.initiated_credential_version !== userRow.credential_version
      ) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: ProfileErrorCode.EMAIL_CHANGE_REQUEST_EXPIRED, message: 'Yêu cầu đổi email đã hết hạn.' },
          410
        );
      }

      if (ecr.old_verified_at === null || ecr.new_verified_at === null) {
        await client.query('ROLLBACK');
        return jsonResponse(
          {
            code: ProfileErrorCode.EMAIL_CHANGE_NOT_READY,
            message: 'Cần hoàn tất xác nhận mã OTP tại cả hộp thư cũ và hộp thư mới trước khi chốt.',
          },
          409
        );
      }

      // M3: Guard target email UNIQUE constraint inside SAVEPOINT so 23505 cleanly closes ecr=CANCELLED and commits denial audit!
      await client.query('SAVEPOINT sp_email_commit');
      let updatedEmailVersion = userRow.email_version + 1;
      try {
        const uUpd = await client.query<{ email_version: number }>(
          `UPDATE "users"
              SET "email" = $2,
                  "email_verified" = true,
                  "email_verified_at" = $3::timestamptz,
                  "version" = "version" + 1,
                  "updated_at" = $3::timestamptz
            WHERE "id" = $1
            RETURNING "email_version"`,
          [userRow.id, ecr.new_email, txNow]
        );
        updatedEmailVersion = uUpd.rows[0]?.email_version ?? updatedEmailVersion;
        await client.query('RELEASE SAVEPOINT sp_email_commit');
      } catch (err) {
        const pgErr = err as { code?: string };
        await client.query('ROLLBACK TO SAVEPOINT sp_email_commit');
        await client.query('RELEASE SAVEPOINT sp_email_commit');
        if (pgErr.code === '23505') {
          await client.query(
            `UPDATE "email_change_requests"
                SET "status" = 'CANCELLED', "state_version" = "state_version" + 1, "updated_at" = $2::timestamptz
              WHERE "id" = $1`,
            [ecr.id, txNow]
          );
          await client.query(
            `UPDATE "verifications"
                SET "status" = 'REVOKED', "revocation_reason" = 'TARGET_EMAIL_CONFLICT', "revoked_at" = $2::timestamptz, "updated_at" = $2::timestamptz
              WHERE "id" IN ($1, $3) AND "status" = 'PENDING'`,
            [ecr.old_otp_verification_id, txNow, ecr.new_otp_verification_id]
          );
          await client.query(
            `UPDATE "claim_check_payloads"
                SET "status" = 'REVOKED', "revoked_at" = $2::timestamptz, "encrypted_payload" = NULL
              WHERE "claim_id" IN ($1, $3) AND "status" = 'ACTIVE'`,
            [ecr.old_claim_check_id, txNow, ecr.new_claim_check_id]
          );
          await client.query(
            'UPDATE "sessions" SET "email_change_projection_revision" = "email_change_projection_revision" + 1 WHERE "user_id" = $1',
            [userRow.id]
          );
          await recordDenialAuditWithSavepoint(client, {
            correlationId: `ec-commit-23505-${ecr.id}`,
            actorType: 'CUSTOMER',
            actorUserId: userRow.id,
            action: 'EMAIL_CHANGE_COMMIT',
            targetUserId: userRow.id,
            targetType: 'EMAIL_CHANGE_REQUEST',
            targetId: ecr.id,
            reasonCode: ProfileErrorCode.EMAIL_CHANGE_TARGET_CONFLICT,
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: txNow,
          });
          await client.query('COMMIT');
          return jsonResponse(
            {
              code: ProfileErrorCode.EMAIL_CHANGE_TARGET_CONFLICT,
              message: 'Địa chỉ email mới hiện không còn khả dụng. Yêu cầu đã được đóng để bảo vệ tài khoản.',
            },
            409
          );
        }
        throw err;
      }

      // H1: Revoke stale pending A-02 EMAIL_VERIFICATION and A-05 PASSWORD_RESET OTPs/grants linked to the old email
      await client.query(
        `UPDATE "verifications"
            SET "status" = 'REVOKED',
                "revocation_reason" = 'EMAIL_CHANGED',
                "revoked_at" = $2::timestamptz,
                "updated_at" = $2::timestamptz
          WHERE "user_id" = $1
            AND "purpose" IN ('EMAIL_VERIFICATION', 'PASSWORD_RESET')
            AND "status" = 'PENDING'
            AND ("target_email_version" IS NULL OR "target_email_version" < $3 OR LOWER(COALESCE("target_email", '')) = $4)`,
        [userRow.id, txNow, updatedEmailVersion, normalizeEmail(ecr.current_email)]
      );
      await client.query(
        `UPDATE "password_recovery_reset_grants"
            SET "status" = 'REVOKED',
                "revocation_reason" = 'EMAIL_CHANGED',
                "revoked_at" = $2::timestamptz,
                "updated_at" = $2::timestamptz
          WHERE "user_id" = $1 AND "status" = 'ACTIVE'`,
        [userRow.id, txNow]
      );
      await client.query(
        `UPDATE "claim_check_payloads"
            SET "status" = 'REVOKED', "revoked_at" = $2::timestamptz, "encrypted_payload" = NULL
          WHERE "claim_id" IN ($1, $3) AND "status" = 'ACTIVE'`,
        [ecr.old_claim_check_id, txNow, ecr.new_claim_check_id]
      );

      // BR-33: Confirmation notice Claim Check payload + outbox event (distinct from OTP quota ledger!)
      const noticeClaimId = generateUUIDv7(txNow.getTime());
      const noticeExpiresAt = new Date(txNow.getTime() + 24 * 60 * 60 * 1000);
      const emailChangeNoticeKey = config.emailChangeClaimCheckEncryptionKey;
      if (!emailChangeNoticeKey) {
        await client.query('ROLLBACK');
        return buildWriterDisabledResponse();
      }
      const noticeCiphertext = sealClaimCheckPayload({
        encryptionKeySecret: emailChangeNoticeKey,
        claimId: noticeClaimId,
        purpose: 'EMAIL_CHANGE_CONFIRMED_NOTICE',
        payload: {
          requestId: ecr.id,
          toEmail: ecr.current_email,
          userName: userRow.name,
          completedAt: toIso(txNow),
          expiresAt: toIso(noticeExpiresAt),
        },
      });
      await client.query(
        `INSERT INTO "claim_check_payloads" (
           "claim_id", "reference_id", "user_id", "purpose", "status", "encrypted_payload", "expires_at", "created_at"
         )
         VALUES ($1, $2, $3, 'EMAIL_CHANGE_CONFIRMED_NOTICE', 'ACTIVE', $4, $5::timestamptz, $6::timestamptz)`,
        [noticeClaimId, ecr.id, userRow.id, noticeCiphertext, noticeExpiresAt, txNow]
      );

      const noticeOutbox = OutboxNotificationClaimCheckV2NoticeEventSchema.parse({
        schemaVersion: 2,
        eventId: generateUUIDv7(txNow.getTime()),
        claimId: noticeClaimId,
        requestId: ecr.id,
        purpose: 'EMAIL_CHANGE_CONFIRMED_NOTICE',
        emailVersion: updatedEmailVersion,
        issuedAt: toIso(txNow),
        expiresAt: toIso(noticeExpiresAt),
      });
      await client.query(
        `INSERT INTO "outbox_events" ("id", "aggregate_type", "aggregate_id", "event_type", "payload", "status", "created_at")
         VALUES ($1, 'notification', $2, 'EMAIL_CHANGE_NOTICE_DISPATCH', $3::jsonb, 'PENDING', $4::timestamptz)`,
        [noticeOutbox.eventId, userRow.id, JSON.stringify(noticeOutbox), txNow]
      );

      // Mark request COMPLETED
      await client.query(
        `UPDATE "email_change_requests"
            SET "status" = 'COMPLETED',
                "notice_claim_check_id" = $2,
                "completed_at" = $3::timestamptz,
                "state_version" = "state_version" + 1,
                "updated_at" = $3::timestamptz
          WHERE "id" = $1`,
        [ecr.id, noticeClaimId, txNow]
      );

      // C1: Preserve Session A, revoke ONLY other sessions of same user_id!
      const revokedOtherRes = await client.query<{ id: string; absolute_expires_at: Date }>(
        `DELETE FROM "sessions"
          WHERE "user_id" = $1 AND "id" <> $2
          RETURNING "id", "absolute_expires_at"`,
        [userRow.id, ptr.id]
      );

      const sessARevRes = await client.query<{ email_change_projection_revision: string | number }>(
        `UPDATE "sessions"
            SET "email_change_projection_revision" = "email_change_projection_revision" + 1
          WHERE "id" = $1
          RETURNING "email_change_projection_revision"`,
        [ptr.id]
      );
      const nextRev = Number(sessARevRes.rows[0]?.email_change_projection_revision ?? 1);

      // Layer 10: Emit SESSION_SID_REVOKED for every other revoked session + mandatory source audit
      if (revokedOtherRes.rows.length > 0) {
        await emitRevocationEventsInTx(client, {
          txNow,
          events: revokedOtherRes.rows.map((r) => ({
            kind: 'SESSION_SID_REVOKED' as const,
            userId: userRow.id,
            sessionId: r.id,
            reason: 'EMAIL_CHANGE' as const,
            retainUntil: r.absolute_expires_at,
          })),
        });
      }

      await writeMandatorySourceAuditEvent(client, {
        correlationId: `ec-commit-${ecr.id}`,
        actorType: 'CUSTOMER',
        actorUserId: userRow.id,
        action: 'CUSTOMER_EMAIL_CHANGE_COMMITTED',
        targetUserId: userRow.id,
        targetType: 'EMAIL_CHANGE_REQUEST',
        targetId: ecr.id,
        outcome: 'SUCCESS',
        reasonCode: 'EMAIL_CHANGED_PRESERVED_SESSION_A',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: txNow,
      });

      await client.query('COMMIT');
      ctx.logStep('email_change_commit', performance.now() - started, 'COMMITTED', 'ok');
      return jsonResponse(
        CommitEmailChangeResponseSchema.parse({
          userId: userRow.id,
          sessionId: ptr.id,
          requestId: ecr.id,
          completed: true,
          newEmail: ecr.new_email,
          emailVerified: true,
          currentSessionPreserved: true,
          otherSessionsRevoked: revokedOtherRes.rows.length > 0,
          idempotentReplay: false,
          emailChangeRevision: nextRev,
          observedAt: toIso(txNow),
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResponse({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể chốt đổi email lúc này.' }, 503);
    } finally {
      client.release();
    }
  };

  return { current, initiate, verifyOtp, cancel, commit };
}
