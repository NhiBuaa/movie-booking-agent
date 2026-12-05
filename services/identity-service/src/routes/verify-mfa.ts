import crypto from 'node:crypto';
import {
  AccountStatusSchema,
  AuthErrorCode,
  AuthSnapshotSchema,
  MFA_RECOVERY_COOKIE_NAME,
  MFA_SESSION_RECOVERY_TTL_SECONDS,
  SessionModeSchema,
  VerifyMfaRequestSchema,
} from '@platform/contracts';
import type pg from 'pg';
import { recordDenialAuditWithSavepoint, writeMandatorySourceAuditEvent } from '../audit-relay.ts';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRouteContext, IdentityRouteHandler } from '../server.ts';
import {
  buildSessionSetCookieHeaders,
  computeSessionDeadlines,
  isUsableAccountStatus,
} from '../session-policy.ts';
import { isSessionExpiredAt, sampleAuthoritativeNow } from '../utils/db-clock.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

function jsonResponse(body: unknown, status: number, setCookies: string[] = []): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  for (const cookieHeader of setCookies) {
    headers.append('set-cookie', cookieHeader);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function extractNamedCookie(cookieHeader: string | null | undefined, targetName: string): string | null {
  if (!cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key !== targetName) continue;
    let val = pair.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  }
  return null;
}

export function hashMfaRecoveryProof(rawProof: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`mfa-recovery-proof:${rawProof}`).digest('hex');
}

export function computeMfaClientBinding(req: Request, secret: string): string {
  const clientOrigin = req.headers.get('x-client-origin') ?? '';
  const origin = req.headers.get('origin') ?? '';
  const ua = req.headers.get('user-agent') ?? '';
  return crypto
    .createHmac('sha256', secret)
    .update(`mfa-client-binding:${clientOrigin}|${origin}|${ua}`)
    .digest('hex');
}

export function buildMfaRecoverySetCookieHeader(rawProof: string, maxAgeSeconds = 300): string {
  return `${MFA_RECOVERY_COOKIE_NAME}=${encodeURIComponent(rawProof)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function buildExpiredMfaRecoveryCookieHeader(): string {
  return `${MFA_RECOVERY_COOKIE_NAME}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
}

export function hashMfaBackupCode(rawCode: string, hmacSecret: string): string {
  const normalized = rawCode.trim().replace(/[\s-]+/g, '').toUpperCase();
  return crypto.createHmac('sha256', hmacSecret).update(`mfa-backup:${normalized}`).digest('hex');
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(input: string): Buffer | null {
  const cleaned = input.trim().toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function encryptMfaTotpSecret(base32Secret: string, encryptionKeySource: string): string {
  const key = crypto.createHash('sha256').update(`mfa-totp:${encryptionKeySource}`).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(base32Secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `aes256gcm:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptTotpBase32Secret(storedSecret: string, encryptionKeySource: string): string | null {
  if (storedSecret.startsWith('base32:')) {
    return storedSecret.slice('base32:'.length);
  }
  if (storedSecret.startsWith('aes256gcm:')) {
    const parts = storedSecret.split(':');
    if (parts.length !== 4) return null;
    try {
      const key = crypto.createHash('sha256').update(`mfa-totp:${encryptionKeySource}`).digest();
      const iv = Buffer.from(parts[1]!, 'hex');
      const tag = Buffer.from(parts[2]!, 'hex');
      const cipherText = Buffer.from(parts[3]!, 'hex');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
  return storedSecret;
}

export function generateTotpCodeForBase32(base32Secret: string, timestampMs: number, stepSeconds = 30): string {
  const secretBuf = decodeBase32(base32Secret);
  if (!secretBuf) {
    throw new Error('Invalid Base32 TOTP secret');
  }
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function verifyTotpSecretCode(storedSecret: string, candidateCode: string, now: Date, secretKey: string): boolean {
  const trimmedCode = candidateCode.trim();
  if (!/^\d{6}$/.test(trimmedCode)) return false;
  const base32 = decryptTotpBase32Secret(storedSecret, secretKey);
  if (!base32) return false;
  const baseMs = now.getTime();
  for (const offsetSteps of [-1, 0, 1]) {
    try {
      const expected = generateTotpCodeForBase32(base32, baseMs + offsetSteps * 30_000);
      if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(trimmedCode))) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
  } catch {
    return false;
  }
}

export interface VerifyMfaHandlerDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
}

/**
 * POST /api/auth/verify-mfa (R1 / T023):
 * - Separates VERIFY vs RECOVER_SESSION (<= 90s keeping exact original session.id and zero backup code reuse).
 * - Strict lock order: (1) users FOR SHARE -> (2) accounts FOR SHARE -> (8) two_factors FOR SHARE ->
 *   two_factor_challenges FOR UPDATE -> two_factor_backup_codes FOR UPDATE -> (9) sessions -> (10) audit.
 * - Zero Set-Cookie headers on any error; clears __Host-auth.mfa_recovery on 200.
 */
export function createVerifyMfaHandler(deps: VerifyMfaHandlerDeps): IdentityRouteHandler {
  const { config, pool, now } = deps;
  const useSecureCookies = config.baseUrl.startsWith('https://');

  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('verify_mfa_parse', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: AuthErrorCode.BAD_REQUEST, message: 'Malformed JSON body.' }, 400);
    }

    const parsedReq = VerifyMfaRequestSchema.safeParse(rawJson);
    if (!parsedReq.success) {
      ctx.logStep('verify_mfa_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: AuthErrorCode.BAD_REQUEST, message: 'Invalid MFA verification payload.' }, 400);
    }

    const rawProof = extractNamedCookie(ctx.request.headers.get('cookie'), MFA_RECOVERY_COOKIE_NAME);
    if (!rawProof) {
      ctx.logStep('verify_mfa_no_cookie', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Phiên xác thực hai lớp đã hết hạn hoặc thiếu bằng chứng.' },
        401
      );
    }

    const providedProofHmac = hashMfaRecoveryProof(rawProof, config.betterAuthSecret);
    const providedBindingHmac = computeMfaClientBinding(ctx.request, config.betterAuthSecret);
    const client = await pool.connect();

    try {
      const ptrRes = await client.query<{ id: string; user_id: string }>(
        'SELECT "id", "user_id" FROM "two_factor_challenges" WHERE "id" = $1 LIMIT 1',
        [parsedReq.data.challengeId]
      );
      const ptr = ptrRes.rows[0];
      if (!ptr) {
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Thử thách xác thực hai lớp không tồn tại hoặc đã hết hạn.' },
          401
        );
      }

      await client.query('BEGIN');

      // Layer 1: users FOR SHARE
      const userRes = await client.query<{
        id: string;
        name: string;
        email: string;
        email_verified: boolean;
        status: string;
        credential_version: number;
        session_epoch: number;
      }>(
        `SELECT "id",
                "name",
                "email",
                "email_verified",
                "status",
                "credential_version",
                "session_epoch"
           FROM "users"
          WHERE "id" = $1
          FOR SHARE`,
        [ptr.user_id]
      );
      const userRow = userRes.rows[0];
      if (!userRow) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Thử thách xác thực hai lớp không hợp lệ.' },
          401
        );
      }

      // Layer 2: accounts FOR SHARE
      const accRes = await client.query<{
        password_hash: string | null;
        password_compromised_at: Date | null;
      }>(
        `SELECT "password_hash", "password_compromised_at"
           FROM "accounts"
          WHERE "user_id" = $1
            AND "provider_id" = 'credential'
            AND "account_id" = $1::text
          FOR SHARE`,
        [ptr.user_id]
      );
      const accRow = accRes.rows[0];

      // Layer 8a: two_factors FOR SHARE
      const tfRes = await client.query<{
        id: string;
        secret_encrypted: string;
        verified: boolean;
      }>(
        'SELECT "id", "secret_encrypted", "verified" FROM "two_factors" WHERE "user_id" = $1 FOR SHARE',
        [ptr.user_id]
      );
      const tfRow = tfRes.rows[0];

      // Layer 8b: two_factor_challenges FOR UPDATE
      const chRes = await client.query<{
        id: string;
        status: string;
        mfa_recovery_proof_hmac: string;
        recovery_client_binding_hmac: string;
        session_mode: string;
        snapshot_credential_version: number;
        snapshot_session_epoch: number;
        snapshot_password_hash: string;
        failed_attempts: number;
        max_attempts: number;
        session_id: string | null;
        recovery_expires_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT "id",
                "status",
                "mfa_recovery_proof_hmac",
                "recovery_client_binding_hmac",
                "session_mode",
                "snapshot_credential_version",
                "snapshot_session_epoch",
                "snapshot_password_hash",
                "failed_attempts",
                "max_attempts",
                "session_id",
                "recovery_expires_at",
                "expires_at"
           FROM "two_factor_challenges"
          WHERE "id" = $1 AND "user_id" = $2
          FOR UPDATE`,
        [ptr.id, ptr.user_id]
      );
      const ch = chRes.rows[0];

      if (
        !ch ||
        !accRow?.password_hash ||
        accRow.password_compromised_at !== null ||
        !isUsableAccountStatus(userRow.status) ||
        !tfRow?.verified ||
        !constantTimeHexEqual(providedProofHmac, ch.mfa_recovery_proof_hmac) ||
        !constantTimeHexEqual(providedBindingHmac, ch.recovery_client_binding_hmac) ||
        userRow.credential_version !== ch.snapshot_credential_version ||
        userRow.session_epoch !== ch.snapshot_session_epoch ||
        accRow.password_hash !== ch.snapshot_password_hash
      ) {
        await client.query('ROLLBACK');
        ctx.logStep('verify_mfa_invalid_context', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Thử thách xác thực hai lớp không còn hiệu lực.' },
          401
        );
      }

      if (parsedReq.data.action === 'RECOVER_SESSION') {
        if (ch.status !== 'SESSION_CREATED' || !ch.session_id || !ch.recovery_expires_at) {
          await client.query('ROLLBACK');
          ctx.logStep('verify_mfa_recover_expired', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
          return jsonResponse(
            {
              code: AuthErrorCode.INVALID_CREDENTIALS,
              message: 'Thời hạn khôi phục phiên MFA đã hết hoặc chưa được tạo. Vui lòng đăng nhập lại.',
            },
            401
          );
        }

        // Layer 9: sessions FOR SHARE, then sample authoritative post-lock time before evaluating recovery & session deadlines
        const sessRes = await client.query<{
          id: string;
          token: string;
          mode: string;
          expires_at: Date;
          idle_expires_at: Date;
          absolute_expires_at: Date;
        }>(
          `SELECT "id",
                  "token",
                  "mode",
                  "expires_at",
                  "idle_expires_at",
                  "absolute_expires_at"
             FROM "sessions"
            WHERE "id" = $1 AND "user_id" = $2
            FOR SHARE`,
          [ch.session_id, ptr.user_id]
        );
        const postNow = await sampleAuthoritativeNow(client, now);
        const sess = sessRes.rows[0];
        if (!sess || postNow > ch.recovery_expires_at || isSessionExpiredAt(sess, postNow)) {
          await client.query('ROLLBACK');
          ctx.logStep('verify_mfa_recover_missing_session', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
          return jsonResponse(
            { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Phiên đăng nhập vừa tạo không còn hiệu lực.' },
            401
          );
        }

        await writeMandatorySourceAuditEvent(client, {
          correlationId: `verify-mfa-recover-${ch.id}`,
          actorType: 'CUSTOMER',
          actorUserId: ptr.user_id,
          action: 'CUSTOMER_MFA_SESSION_RECOVERED',
          targetUserId: ptr.user_id,
          targetType: 'SESSION',
          targetId: sess.id,
          outcome: 'SUCCESS',
          reasonCode: 'MFA_SESSION_RECOVERED',
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: postNow,
        });

        await client.query('COMMIT');
        const mode = SessionModeSchema.parse(sess.mode);
        const setCookies = [
          ...buildSessionSetCookieHeaders({
            rawToken: sess.token,
            secret: config.betterAuthSecret,
            useSecureCookies,
            mode,
            absoluteExpiresAt: sess.absolute_expires_at,
            now: postNow,
          }),
          buildExpiredMfaRecoveryCookieHeader(),
        ];

        const snapshot = AuthSnapshotSchema.parse({
          user: {
            id: userRow.id,
            email: userRow.email,
            name: userRow.name,
            emailVerified: Boolean(userRow.email_verified),
            accountStatus: AccountStatusSchema.parse(userRow.status),
          },
          session: {
            id: sess.id,
            mode,
            expiresAt: sess.expires_at.toISOString(),
            absoluteExpiresAt: sess.absolute_expires_at.toISOString(),
          },
        });
        ctx.logStep('verify_mfa_recovered', performance.now() - started, 'SESSION_RECOVERED', 'ok');
        return jsonResponse(snapshot, 200, setCookies);
      }

      // action === 'VERIFY'
      if (ch.status !== 'PENDING' || ch.failed_attempts >= ch.max_attempts) {
        await client.query('ROLLBACK');
        ctx.logStep('verify_mfa_challenge_closed', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          {
            code: AuthErrorCode.INVALID_CREDENTIALS,
            message:
              ch.status === 'SESSION_CREATED'
                ? 'Phiên MFA đã được tạo trước đó; vui lòng dùng khôi phục phiên hoặc đăng nhập lại.'
                : 'Thử thách xác thực hai lớp đã hết hạn hoặc bị khóa.',
          },
          401
        );
      }

      // Sample authoritative verification time AFTER Layer 8b challenge lock (PR-30-R05)
      let verifyNow = await sampleAuthoritativeNow(client, now);
      if (verifyNow >= ch.expires_at) {
        await client.query('ROLLBACK');
        ctx.logStep('verify_mfa_challenge_expired', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          {
            code: AuthErrorCode.INVALID_CREDENTIALS,
            message: 'Thử thách xác thực hai lớp đã hết hạn hoặc bị khóa.',
          },
          401
        );
      }

      let codeVerified = false;
      let consumedCodeId: string | null = null;

      if (parsedReq.data.method === 'TOTP') {
        codeVerified = verifyTotpSecretCode(tfRow.secret_encrypted, parsedReq.data.code, verifyNow, config.betterAuthSecret);
      } else {
        const codeHmac = hashMfaBackupCode(parsedReq.data.code, config.rateLimitHmacSecret);
        // Layer 8c: serialize across concurrent challenges via FOR UPDATE on unused backup code row
        const backupRes = await client.query<{ id: string }>(
          `SELECT "id"
             FROM "two_factor_backup_codes"
            WHERE "user_id" = $1
              AND "code_hmac" = $2
              AND "used" = false
              AND "is_active" = true
            LIMIT 1
            FOR UPDATE`,
          [ptr.user_id, codeHmac]
        );
        // Resample authoritative time AFTER Layer 8c backup-code lock and revalidate challenge expiry BEFORE consumption!
        verifyNow = await sampleAuthoritativeNow(client, now);
        if (verifyNow >= ch.expires_at) {
          await client.query('ROLLBACK');
          ctx.logStep(
            'verify_mfa_challenge_expired_after_backup_lock',
            performance.now() - started,
            AuthErrorCode.INVALID_CREDENTIALS,
            'rejected'
          );
          return jsonResponse(
            {
              code: AuthErrorCode.INVALID_CREDENTIALS,
              message: 'Thử thách xác thực hai lớp đã hết hạn hoặc bị khóa.',
            },
            401
          );
        }
        const backupRow = backupRes.rows[0];
        if (backupRow) {
          await client.query(
            `UPDATE "two_factor_backup_codes"
                SET "used" = true,
                    "used_at" = $2::timestamptz
              WHERE "id" = $1`,
            [backupRow.id, verifyNow]
          );
          consumedCodeId = backupRow.id;
          codeVerified = true;
        }
      }

      if (!codeVerified) {
        const nextAttempts = ch.failed_attempts + 1;
        const nextStatus = nextAttempts >= ch.max_attempts ? 'FAILED' : 'PENDING';
        await client.query(
          `UPDATE "two_factor_challenges"
              SET "failed_attempts" = $2,
                  "status" = $3,
                  "updated_at" = $4::timestamptz
            WHERE "id" = $1`,
          [ch.id, nextAttempts, nextStatus, verifyNow]
        );
        await recordDenialAuditWithSavepoint(client, {
          correlationId: `verify-mfa-deny-${ch.id}`,
          actorType: 'CUSTOMER',
          actorUserId: ptr.user_id,
          action: 'CUSTOMER_MFA_VERIFIED',
          targetUserId: ptr.user_id,
          targetType: 'USER',
          targetId: ptr.user_id,
          reasonCode: nextStatus === 'FAILED' ? 'MFA_CHALLENGE_LOCKED' : 'INVALID_MFA_CODE',
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: verifyNow,
        });
        await client.query('COMMIT');
        ctx.logStep('verify_mfa_bad_code', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Mã xác thực hai lớp không chính xác.' },
          401
        );
      }

      const mode = SessionModeSchema.parse(ch.session_mode);
      const deadlines = computeSessionDeadlines(mode, verifyNow);
      const sessionId = generateUUIDv7(verifyNow.getTime());
      const sessionToken = crypto.randomBytes(32).toString('base64url');
      // Bound recovery strictly by original challenge expiry AND 90s cap (`LEAST(ch.expires_at, clock_timestamp() + 90s)`)
      const recoveryExpiresAt = new Date(
        Math.min(
          ch.expires_at.getTime(),
          deadlines.expiresAt.getTime(),
          verifyNow.getTime() + MFA_SESSION_RECOVERY_TTL_SECONDS * 1000
        )
      );

      // Layer 9: insert authoritative session row
      await client.query(
        `INSERT INTO "sessions" (
           "id", "user_id", "token", "mode", "expires_at", "idle_expires_at", "absolute_expires_at",
           "last_activity_at", "ip_address", "user_agent", "email_change_projection_revision",
           "created_at", "updated_at"
         )
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9, $10, 0, $8::timestamptz, $8::timestamptz)`,
        [
          sessionId,
          ptr.user_id,
          sessionToken,
          mode,
          deadlines.expiresAt,
          deadlines.idleExpiresAt,
          deadlines.absoluteExpiresAt,
          verifyNow,
          ctx.clientIp,
          ctx.request.headers.get('user-agent') ?? null,
        ]
      );

      await client.query(
        `UPDATE "two_factor_challenges"
            SET "status" = 'SESSION_CREATED',
                "session_id" = $2,
                "consumed_code_id" = $3,
                "session_created_at" = $4::timestamptz,
                "recovery_expires_at" = $5::timestamptz,
                "updated_at" = $4::timestamptz
          WHERE "id" = $1`,
        [ch.id, sessionId, consumedCodeId, verifyNow, recoveryExpiresAt]
      );

      // Post-check invariants using fresh authoritative time after writes (revalidates challenge expiry as well)
      const postRes = await client.query<{
        status: string;
        credential_version: number;
        session_epoch: number;
        password_compromised_at: Date | null;
      }>(
        `SELECT u."status",
                u."credential_version",
                u."session_epoch",
                a."password_compromised_at"
           FROM "users" u
           JOIN "accounts" a ON a."user_id" = u."id" AND a."provider_id" = 'credential' AND a."account_id" = u."id"::text
          WHERE u."id" = $1`,
        [ptr.user_id]
      );
      const postNow = await sampleAuthoritativeNow(client, now);
      const post = postRes.rows[0];
      if (
        !post ||
        post.password_compromised_at !== null ||
        !isUsableAccountStatus(post.status) ||
        post.credential_version !== ch.snapshot_credential_version ||
        post.session_epoch !== ch.snapshot_session_epoch ||
        postNow >= ch.expires_at ||
        postNow >= deadlines.expiresAt
      ) {
        await client.query('ROLLBACK');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: 'Trạng thái tài khoản vừa thay đổi; vui lòng đăng nhập lại.' },
          401
        );
      }

      // Layer 10: Mandatory source audit event
      await writeMandatorySourceAuditEvent(client, {
        correlationId: `verify-mfa-${ch.id}`,
        actorType: 'CUSTOMER',
        actorUserId: ptr.user_id,
        action: 'CUSTOMER_MFA_VERIFIED',
        targetUserId: ptr.user_id,
        targetType: 'SESSION',
        targetId: sessionId,
        outcome: 'SUCCESS',
        reasonCode: consumedCodeId ? 'BACKUP_CODE_VERIFIED' : 'TOTP_VERIFIED',
        hmacKey: config.emailQuotaHmacKey,
        occurredAt: postNow,
      });

      await client.query('COMMIT');

      const setCookies = [
        ...buildSessionSetCookieHeaders({
          rawToken: sessionToken,
          secret: config.betterAuthSecret,
          useSecureCookies,
          mode,
          absoluteExpiresAt: deadlines.absoluteExpiresAt,
          now: postNow,
        }),
        buildExpiredMfaRecoveryCookieHeader(),
      ];

      const snapshot = AuthSnapshotSchema.parse({
        user: {
          id: userRow.id,
          email: userRow.email,
          name: userRow.name,
          emailVerified: Boolean(userRow.email_verified),
          accountStatus: AccountStatusSchema.parse(userRow.status),
        },
        session: {
          id: sessionId,
          mode,
          expiresAt: deadlines.expiresAt.toISOString(),
          absoluteExpiresAt: deadlines.absoluteExpiresAt.toISOString(),
        },
      });

      ctx.logStep('verify_mfa_ok', performance.now() - started, 'SESSION_CREATED', 'ok');
      return jsonResponse(snapshot, 200, setCookies);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('verify_mfa_error', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Không thể xác thực hai lớp lúc này.' },
        503
      );
    } finally {
      client.release();
    }
  };
}
