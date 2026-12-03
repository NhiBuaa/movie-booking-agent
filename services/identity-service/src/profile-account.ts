import {
  AccountStatusSchema,
  CustomerProfileViewSchema,
  ProfileConflictErrorResponseSchema,
  ProfileErrorCode,
  SessionModeSchema,
  UpdateCustomerProfileRequestSchema,
  UpdateCustomerProfileResponseSchema,
  normalizePhoneNumber,
  parseAndValidateCustomerDob,
  prepareProfileUpdateInput,
  type CustomerProfileView,
  type PendingEmailChangeView,
} from '@platform/contracts';
import type pg from 'pg';
import { recordDenialAuditWithSavepoint, writeMandatorySourceAuditEvent } from './audit-relay.ts';
import type { IdentityConfig } from './config.ts';
import { verifyCustomerPassword } from './password-hash.ts';
import type { SecurityRateLimiter } from './security-rate-limiter.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from './server.ts';
import { verifySignedSessionCookieToken } from './session-policy.ts';

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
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

export function maskEmailForView(rawEmail: string): string {
  const trimmed = rawEmail.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) {
    return '***';
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export interface ProfileQueryRow {
  session_id: string;
  session_mode: string;
  session_expires_at: Date | string;
  session_idle_expires_at: Date | string;
  session_absolute_expires_at: Date | string;
  email_change_projection_revision: string | number;
  user_id: string;
  user_name: string;
  user_email: string;
  email_verified: boolean;
  phone_number: string | null;
  date_of_birth: string | Date | null;
  gender: string | null;
  user_status: string;
  password_changed_at: Date | string | null;
  password_compromised_at: Date | string | null;
  user_version: number;
  observed_at: Date | string;
  ecr_id: string | null;
  ecr_state_version: number | null;
  ecr_current_email: string | null;
  ecr_new_email: string | null;
  ecr_status: string | null;
  ecr_old_verified_at: Date | string | null;
  ecr_new_verified_at: Date | string | null;
  ecr_expires_at: Date | string | null;
  ecr_created_at: Date | string | null;
}

export function mapProfileRowToView(row: ProfileQueryRow): CustomerProfileView | null {
  const observedMs = new Date(row.observed_at).getTime();
  if (
    row.user_status !== 'ACTIVE' &&
    row.user_status !== 'PENDING_CLOSURE'
  ) {
    return null;
  }
  if (
    observedMs >= new Date(row.session_expires_at).getTime() ||
    observedMs >= new Date(row.session_idle_expires_at).getTime() ||
    observedMs >= new Date(row.session_absolute_expires_at).getTime()
  ) {
    return null;
  }

  let pendingEmailChange: PendingEmailChangeView | null = null;
  if (row.ecr_id && row.ecr_current_email && row.ecr_new_email && row.ecr_expires_at && row.ecr_created_at) {
    const oldVerified = row.ecr_old_verified_at !== null;
    const newVerified = row.ecr_new_verified_at !== null;
    const resendMs = new Date(row.ecr_created_at).getTime() + 60_000;
    pendingEmailChange = {
      requestId: row.ecr_id,
      stateVersion: row.ecr_state_version ?? 1,
      maskedCurrentEmail: maskEmailForView(row.ecr_current_email),
      maskedNewEmail: maskEmailForView(row.ecr_new_email),
      status: 'PENDING_VERIFICATION',
      oldVerified,
      newVerified,
      readyToCommit: oldVerified && newVerified,
      expiresAt: toIso(row.ecr_expires_at),
      resendAvailableAt: new Date(resendMs).toISOString(),
      belongsToCurrentSession: true,
    };
  }

  const normalizedPhone = row.phone_number ? normalizePhoneNumber(row.phone_number) : null;
  const formattedDob =
    row.date_of_birth === null
      ? null
      : typeof row.date_of_birth === 'string'
        ? row.date_of_birth.slice(0, 10)
        : row.date_of_birth.toISOString().slice(0, 10);

  return CustomerProfileViewSchema.parse({
    userId: row.user_id,
    name: row.user_name,
    email: row.user_email,
    emailVerified: Boolean(row.email_verified),
    phoneNumber: normalizedPhone,
    dateOfBirth: formattedDob,
    gender: (row.gender as CustomerProfileView['gender']) ?? null,
    accountStatus: AccountStatusSchema.parse(row.user_status),
    passwordUpdatedAt: row.password_changed_at ? toIso(row.password_changed_at) : null,
    passwordCompromised: row.password_compromised_at !== null,
    version: row.user_version,
    emailChangeRevision: Number(row.email_change_projection_revision),
    observedAt: toIso(row.observed_at),
    session: {
      id: row.session_id,
      mode: SessionModeSchema.parse(row.session_mode),
      expiresAt: toIso(row.session_expires_at),
      absoluteExpiresAt: toIso(row.session_absolute_expires_at),
    },
    pendingEmailChange,
  });
}

const SINGLE_SQL_PROFILE_BY_TOKEN = `
SELECT
  s."id" AS "session_id",
  s."mode" AS "session_mode",
  s."expires_at" AS "session_expires_at",
  s."idle_expires_at" AS "session_idle_expires_at",
  s."absolute_expires_at" AS "session_absolute_expires_at",
  s."email_change_projection_revision",
  u."id" AS "user_id",
  u."name" AS "user_name",
  u."email" AS "user_email",
  u."email_verified",
  u."phone_number",
  u."date_of_birth"::text AS "date_of_birth",
  u."gender",
  u."status" AS "user_status",
  u."password_changed_at",
  a."password_compromised_at",
  u."version" AS "user_version",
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
INNER JOIN "users" u ON u."id" = s."user_id"
LEFT JOIN "accounts" a
  ON a."user_id" = u."id"
 AND a."provider_id" = 'credential'
 AND a."account_id" = u."id"::text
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

export async function readSingleSqlCustomerProfileByToken(
  queryable: { query: pg.Pool['query'] },
  token: string,
  now?: Date
): Promise<CustomerProfileView | null> {
  const obsExpr = now ? '$2::timestamptz' : 'clock_timestamp()';
  const sqlText = SINGLE_SQL_PROFILE_BY_TOKEN.replaceAll('{{OBS_EXPR}}', obsExpr);
  const res = await queryable.query<ProfileQueryRow>(sqlText, now ? [token, now] : [token]);
  const row = res.rows[0];
  if (!row) return null;
  return mapProfileRowToView(row);
}

export interface ProfileAccountDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  rateLimiter: SecurityRateLimiter;
  now?: () => Date;
}

export function createProfileAccountHandlers(deps: ProfileAccountDeps): {
  profileGet: IdentityRouteHandler;
  profilePatch: IdentityRouteHandler;
} {
  const { config, pool, rateLimiter, now } = deps;
  const useSecureCookies = config.baseUrl.startsWith('https://');
  const sanitizeProfile = (profile: CustomerProfileView): CustomerProfileView =>
    config.emailChangeWriterV2Enabled ? profile : { ...profile, pendingEmailChange: null };

  const profileGet: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      ctx.logStep('profile_get', performance.now() - started, ProfileErrorCode.UNAUTHENTICATED, 'rejected');
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập không hợp lệ.' }, 401);
    }

    try {
      const profile = await readSingleSqlCustomerProfileByToken(pool, token, now?.());
      if (!profile) {
        ctx.logStep('profile_get', performance.now() - started, ProfileErrorCode.UNAUTHENTICATED, 'rejected');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }
      ctx.logStep('profile_get', performance.now() - started, 'OK', 'ok');
      return jsonResponse(sanitizeProfile(profile), 200);
    } catch {
      ctx.logStep('profile_get', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể tải thông tin hồ sơ từ cơ sở dữ liệu.' },
        503
      );
    }
  };

  const profilePatch: IdentityRouteHandler = async (ctx: IdentityRouteContext) => {
    const started = performance.now();
    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );
    if (!token) {
      ctx.logStep('profile_patch', performance.now() - started, ProfileErrorCode.UNAUTHENTICATED, 'rejected');
      return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập không hợp lệ.' }, 401);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Dữ liệu JSON không hợp lệ.' }, 400);
    }

    const parsedWire = UpdateCustomerProfileRequestSchema.safeParse(rawJson);
    if (!parsedWire.success) {
      const firstPath = parsedWire.error.issues[0]?.path[0];
      if (firstPath === 'name') {
        return jsonResponse(
          { code: ProfileErrorCode.PROFILE_NAME_INVALID, message: 'Họ và tên không hợp lệ.', field: 'name' },
          400
        );
      }
      if (firstPath === 'phoneNumber') {
        return jsonResponse(
          {
            code: ProfileErrorCode.PROFILE_PHONE_INVALID,
            message: 'Số điện thoại không đúng định dạng Việt Nam.',
            field: 'phoneNumber',
          },
          400
        );
      }
      if (firstPath === 'dateOfBirth') {
        return jsonResponse(
          {
            code: ProfileErrorCode.PROFILE_DOB_INVALID,
            message: 'Ngày sinh không đúng định dạng YYYY-MM-DD.',
            field: 'dateOfBirth',
          },
          400
        );
      }
      return jsonResponse({ code: ProfileErrorCode.BAD_REQUEST, message: 'Dữ liệu cập nhật hồ sơ không hợp lệ.' }, 400);
    }

    const prepared = prepareProfileUpdateInput(parsedWire.data);
    if (!prepared.ok) {
      return jsonResponse(
        {
          code: prepared.code,
          message:
            prepared.code === 'PROFILE_NAME_INVALID'
              ? 'Họ và tên không được để trống.'
              : 'Số điện thoại không đúng định dạng Việt Nam.',
          field: prepared.field,
        },
        400
      );
    }

    const preRefNow = now ? now() : new Date();
    let validatedDob: string | null = null;
    if (prepared.data.dateOfBirth !== null) {
      const dobCheck = parseAndValidateCustomerDob(prepared.data.dateOfBirth, preRefNow);
      if (!dobCheck.ok) {
        return jsonResponse(
          {
            code: dobCheck.code,
            message:
              dobCheck.code === 'PROFILE_DOB_IN_FUTURE'
                ? 'Ngày sinh không được lớn hơn ngày hiện tại theo múi giờ Việt Nam.'
                : 'Ngày sinh không hợp lệ theo lịch dương.',
            field: 'dateOfBirth',
          },
          400
        );
      }
      validatedDob = dobCheck.isoDate;
    }

    const resolvedNow = now ? now() : undefined;
    const client = await pool.connect();

    try {
      // Unlocked pointer lookup so Layer locks strictly ascend (1 -> 2 -> 9 -> 10)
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
        phone_number: string | null;
        version: number;
        tx_now: Date;
      }>(
        `SELECT "id",
                "status",
                "phone_number",
                "version",
                ${resolvedNow ? '$2::timestamptz' : 'clock_timestamp()'} AS "tx_now"
           FROM "users"
          WHERE "id" = $1
          FOR UPDATE`,
        resolvedNow ? [ptr.user_id, resolvedNow] : [ptr.user_id]
      );
      const userRow = userRes.rows[0];
      if (!userRow) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không tồn tại.' }, 401);
      }

      if (userRow.status === 'PENDING_CLOSURE') {
        await client.query('ROLLBACK');
        ctx.logStep('profile_patch', performance.now() - started, ProfileErrorCode.ACCOUNT_READ_ONLY, 'rejected');
        return jsonResponse(
          {
            code: ProfileErrorCode.ACCOUNT_READ_ONLY,
            message: 'Tài khoản đang chờ đóng chỉ được phép xem hồ sơ.',
          },
          403
        );
      }
      if (userRow.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Tài khoản không hoạt động.' }, 401);
      }

      if (validatedDob !== null) {
        const dobAfterLock = parseAndValidateCustomerDob(validatedDob, userRow.tx_now);
        if (!dobAfterLock.ok) {
          await client.query('ROLLBACK');
          return jsonResponse(
            {
              code: dobAfterLock.code,
              message: 'Ngày sinh không hợp lệ theo thời điểm máy chủ.',
              field: 'dateOfBirth',
            },
            400
          );
        }
      }

      // Check version conflict before credential verify, still validating session first under Layer 9
      if (userRow.version !== prepared.data.expectedVersion) {
        const sessCheck = await client.query<{
          id: string;
          expires_at: Date;
          idle_expires_at: Date;
          absolute_expires_at: Date;
        }>(
          `SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at"
             FROM "sessions"
            WHERE "id" = $1 AND "user_id" = $2
            FOR SHARE`,
          [ptr.id, ptr.user_id]
        );
        const sRow = sessCheck.rows[0];
        if (
          !sRow ||
          userRow.tx_now >= sRow.expires_at ||
          userRow.tx_now >= sRow.idle_expires_at ||
          userRow.tx_now >= sRow.absolute_expires_at
        ) {
          await client.query('ROLLBACK');
          return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
        }
        const latestProfile = await readSingleSqlCustomerProfileByToken(client, token, userRow.tx_now);
        await client.query('ROLLBACK');
        if (!latestProfile) {
          return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
        }
        ctx.logStep('profile_patch', performance.now() - started, ProfileErrorCode.PROFILE_CONFLICT, 'rejected');
        return jsonResponse(
          ProfileConflictErrorResponseSchema.parse({
            success: false,
            error: {
              code: ProfileErrorCode.PROFILE_CONFLICT,
              message: 'Hồ sơ đã được cập nhật từ nơi khác. Vui lòng đối chiếu phiên bản mới nhất.',
              latestProfile: sanitizeProfile(latestProfile),
            },
            timestamp: userRow.tx_now.toISOString(),
          }),
          409
        );
      }

      const currentCanonicalPhone = userRow.phone_number ? normalizePhoneNumber(userRow.phone_number) : null;
      const targetCanonicalPhone = prepared.data.phoneNumber;
      const phoneNumberChanged = currentCanonicalPhone !== targetCanonicalPhone;

      // Layer 2: SP-05=A require currentPassword + Redis 5/15m reauth guard when phone changes
      if (phoneNumberChanged) {
        const accRes = await client.query<{ password_hash: string | null }>(
          `SELECT "password_hash"
             FROM "accounts"
            WHERE "user_id" = $1
              AND "provider_id" = 'credential'
              AND "account_id" = $1::text
            FOR SHARE`,
          [ptr.user_id]
        );
        const account = accRes.rows[0];
        if (!account?.password_hash) {
          await client.query('ROLLBACK');
          return jsonResponse(
            { code: ProfileErrorCode.FORBIDDEN, message: 'Tài khoản chưa có mật khẩu xác thực.' },
            403
          );
        }

        if (!prepared.data.currentPassword) {
          await client.query('ROLLBACK');
          return jsonResponse(
            {
              code: ProfileErrorCode.CURRENT_PASSWORD_REQUIRED,
              message: 'Vui lòng nhập mật khẩu hiện tại để thay đổi hoặc gỡ số điện thoại.',
              field: 'currentPassword',
            },
            400
          );
        }

        const preCheck = await rateLimiter.checkReauthAllowed(ptr.user_id, userRow.tx_now);
        if (!preCheck.allowed) {
          if (preCheck.status === 503) {
            await client.query('ROLLBACK');
            return jsonResponse(
              { code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Hệ thống kiểm tra giới hạn tạm gián đoạn.' },
              503
            );
          }
          await recordDenialAuditWithSavepoint(client, {
            correlationId: `profile-patch-${started}`,
            actorType: 'CUSTOMER',
            actorUserId: ptr.user_id,
            action: 'PROFILE_UPDATE_REAUTH',
            targetUserId: ptr.user_id,
            targetType: 'USER',
            targetId: ptr.user_id,
            reasonCode: ProfileErrorCode.REAUTH_RATE_LIMITED,
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: userRow.tx_now,
          });
          await client.query('COMMIT');
          ctx.logStep('profile_patch', performance.now() - started, ProfileErrorCode.REAUTH_RATE_LIMITED, 'rejected');
          return jsonResponse(
            {
              code: ProfileErrorCode.REAUTH_RATE_LIMITED,
              message: 'Bạn đã nhập sai mật khẩu xác thực lại quá nhiều lần. Vui lòng thử lại sau.',
              retryAfterSeconds: preCheck.retryAfterSeconds,
            },
            429,
            { 'Retry-After': String(preCheck.retryAfterSeconds) }
          );
        }

        const verified = await verifyCustomerPassword(account.password_hash, prepared.data.currentPassword);
        const postRecord = await rateLimiter.recordReauthResult(ptr.user_id, verified.verified, userRow.tx_now);
        if (!postRecord.allowed && postRecord.status === 503) {
          await client.query('ROLLBACK');
          return jsonResponse(
            { code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Hệ thống kiểm tra giới hạn tạm gián đoạn.' },
            503
          );
        }

        if (!verified.verified) {
          await recordDenialAuditWithSavepoint(client, {
            correlationId: `profile-patch-${started}`,
            actorType: 'CUSTOMER',
            actorUserId: ptr.user_id,
            action: 'PROFILE_UPDATE_REAUTH',
            targetUserId: ptr.user_id,
            targetType: 'USER',
            targetId: ptr.user_id,
            reasonCode: postRecord.allowed ? 'INVALID_CURRENT_PASSWORD' : 'REAUTH_RATE_LIMITED',
            hmacKey: config.emailQuotaHmacKey,
            occurredAt: userRow.tx_now,
          });
          await client.query('COMMIT');

          if (!postRecord.allowed) {
            return jsonResponse(
              {
                code: ProfileErrorCode.REAUTH_RATE_LIMITED,
                message: 'Bạn đã nhập sai mật khẩu xác thực lại quá nhiều lần. Vui lòng thử lại sau.',
                retryAfterSeconds: postRecord.retryAfterSeconds,
              },
              429,
              { 'Retry-After': String(postRecord.retryAfterSeconds) }
            );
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
      }

      // Layer 9: Verify session still exists and not expired under FOR SHARE (blocks concurrent logout race HIGH-3)
      const sessRes = await client.query<{
        id: string;
        expires_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
      }>(
        `SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at"
           FROM "sessions"
          WHERE "id" = $1 AND "user_id" = $2
          FOR SHARE`,
        [ptr.id, ptr.user_id]
      );
      const sessRow = sessRes.rows[0];
      if (
        !sessRow ||
        userRow.tx_now >= sessRow.expires_at ||
        userRow.tx_now >= sessRow.idle_expires_at ||
        userRow.tx_now >= sessRow.absolute_expires_at
      ) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã bị thu hồi.' }, 401);
      }

      await client.query('SAVEPOINT sp_profile_phone');
      try {
        await client.query(
          `UPDATE "users"
              SET "name" = $2,
                  "phone_number" = $3,
                  "date_of_birth" = $4::date,
                  "gender" = $5,
                  "version" = "version" + 1,
                  "updated_at" = $6::timestamptz
            WHERE "id" = $1`,
          [
            ptr.user_id,
            prepared.data.name,
            targetCanonicalPhone,
            validatedDob,
            prepared.data.gender,
            userRow.tx_now,
          ]
        );
        await client.query('RELEASE SAVEPOINT sp_profile_phone');
      } catch (err) {
        const pgErr = err as { code?: string };
        await client.query('ROLLBACK TO SAVEPOINT sp_profile_phone');
        await client.query('RELEASE SAVEPOINT sp_profile_phone');
        if (pgErr.code === '23505') {
          await client.query('ROLLBACK');
          return jsonResponse(
            {
              code: ProfileErrorCode.PROFILE_PHONE_UNAVAILABLE,
              message: 'Số điện thoại này không khả dụng để gắn cho tài khoản.',
              field: 'phoneNumber',
            },
            409
          );
        }
        throw err;
      }

      // Layer 10: Mandatory source audit event (AUD-03: throws & rolls back whole TX on error -> 503)
      await writeMandatorySourceAuditEvent(client, {
        correlationId: `profile-patch-${Date.now()}`,
        actorType: 'CUSTOMER',
        actorUserId: ptr.user_id,
        action: 'CUSTOMER_PROFILE_UPDATED',
        targetUserId: ptr.user_id,
        targetType: 'USER',
        targetId: ptr.user_id,
        outcome: 'SUCCESS',
        reasonCode: phoneNumberChanged ? 'PROFILE_AND_PHONE_UPDATED' : 'PROFILE_UPDATED',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: userRow.tx_now,
      });

      const updatedProfile = await readSingleSqlCustomerProfileByToken(client, token, userRow.tx_now);
      if (!updatedProfile) {
        await client.query('ROLLBACK');
        return jsonResponse({ code: ProfileErrorCode.UNAUTHENTICATED, message: 'Phiên đăng nhập đã hết hạn.' }, 401);
      }

      await client.query('COMMIT');
      ctx.logStep('profile_patch', performance.now() - started, 'OK', 'ok');
      return jsonResponse(
        UpdateCustomerProfileResponseSchema.parse({
          profile: sanitizeProfile(updatedProfile),
          phoneNumberChanged,
        }),
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('profile_patch', performance.now() - started, ProfileErrorCode.SERVICE_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Không thể lưu cập nhật hồ sơ lúc này.' },
        503
      );
    } finally {
      client.release();
    }
  };

  return { profileGet, profilePatch };
}
