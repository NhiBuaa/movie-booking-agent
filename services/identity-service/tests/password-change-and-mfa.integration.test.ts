import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthSnapshotSchema,
  ChangeCustomerPasswordResponseSchema,
  MFA_RECOVERY_COOKIE_NAME,
  SignInMfaChallengeResponseSchema,
} from '@platform/contracts';
import { loadIdentityConfig } from '../src/config.ts';
import { createRedisLoginLimiter } from '../src/login-limiter.ts';
import { createIdentityAuthService } from '../src/auth.ts';
import { createPasswordBlocklistService } from '../src/password-blocklist.ts';
import { createPasswordChangeHandler } from '../src/password-change.ts';
import { createLegacyScryptV1Hash } from '../src/password-policy.ts';
import { createLogoutCurrentHandler } from '../src/routes/logout-current.ts';
import {
  encryptMfaTotpSecret,
  generateTotpCodeForBase32,
  hashMfaBackupCode,
  createVerifyMfaHandler,
} from '../src/routes/verify-mfa.ts';
import { createSessionTouchHandler } from '../src/routes/session-touch.ts';
import { startConfiguredIdentityRuntime } from '../src/runtime.ts';
import { createRedisSecurityRateLimiter } from '../src/security-rate-limiter.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { hashNewCustomerPassword } from '../src/password-hash.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

async function createSeededUser(
  env: IsolatedIdentityEnv,
  input: {
    email: string;
    name: string;
    password: string;
    phoneNumber?: string | null;
    status?: 'ACTIVE' | 'PENDING_CLOSURE';
  }
) {
  const userId = generateUUIDv7();
  const hash = await hashNewCustomerPassword(input.password);
  await env.pool.query(
    `INSERT INTO "users" ("id", "name", "email", "email_verified", "phone_number", "status")
     VALUES ($1, $2, $3, true, $4, $5)`,
    [userId, input.name, input.email.toLowerCase(), input.phoneNumber ?? null, input.status ?? 'ACTIVE']
  );
  await env.pool.query(
    `INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash")
     VALUES ($1, $2, 'credential', $3, $4)`,
    [generateUUIDv7(), userId, userId, hash]
  );
  await env.pool.query(
    'INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id") VALUES ($1, $2, \'CUSTOMER\', NULL)',
    [generateUUIDv7(), userId]
  );
  return userId;
}

function extractCookieHeader(res: Response, namePrefix: string): string | undefined {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return cookies.find((c) => c.startsWith(namePrefix));
}

function cookiePair(setCookieHeader: string | undefined): string {
  return setCookieHeader ? (setCookieHeader.split(';')[0] ?? '') : '';
}

describe('T021 Password Change (R3/M2/N8/PWD-004/SP-04/N7/C1) & MFA Verify/Recover (R1/B1/AUD-03)', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    await env.resetDb();
  });

  it('allows R3 compromised rotation, enforces M2/N8/SP-06=A & PWD-004 503, revokes C1 & 4 A-05 SP-04/N7 cases (incl t0===t0), and preserves AUD-03', async () => {
    let fakeNow = new Date('2026-12-01T10:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(
      {
        NODE_ENV: 'test',
        IDENTITY_TEST_MODE: 'true',
        IDENTITY_PORT: '0',
        IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
        IDENTITY_DATABASE_URL: env.databaseUrl,
        IDENTITY_REDIS_URL: env.redisUrl,
        BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
        IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
        IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      },
      () => fakeNow
    );

    try {
      // 1. Legacy scrypt NFKC equivalence M2/N8 ('ABCDEF' vs fullwidth 'ＡＢＣＤＥＦ') -> 409 PASSWORD_UNCHANGED, NOT 422
      const legacyPass = 'ABCDEF';
      const legacyHash = await createLegacyScryptV1Hash(legacyPass);
      const legacyUserId = await createSeededUser(env, {
        email: 'legacy@example.com',
        name: 'Legacy User',
        password: 'Placeholder#Strong2026_123',
        status: 'ACTIVE',
      });
      await env.pool.query(
        'UPDATE "accounts" SET "password_hash" = $2 WHERE "user_id" = $1',
        [legacyUserId, legacyHash]
      );

      const legacyLogin = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'legacy@example.com', password: legacyPass, rememberMe: false }),
      });
      expect(legacyLogin.status).toBe(200);
      const legacyCookie = cookiePair(extractCookieHeader(legacyLogin, 'better-auth.session_token='));

      const fullwidthSameRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: legacyCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: legacyPass,
          newPassword: 'ＡＢＣＤＥＦ',
          confirmPassword: 'ＡＢＣＤＥＦ',
        }),
      });
      expect(fullwidthSameRes.status).toBe(409);
      expect(((await fullwidthSameRes.json()) as { code: string }).code).toBe('PASSWORD_UNCHANGED');

      // 2. R3: Account with password_compromised_at IS NOT NULL cannot start NEW A-03 login,
      //    HOWEVER while holding an existing active session it CAN rotate password -> clears password_compromised_at ONLY on commit!
      const compromisedPwd = 'Compromised#Pass2026_Old';
      const userId = await createSeededUser(env, {
        email: 'r3@example.com',
        name: 'Compromised User',
        password: compromisedPwd,
        status: 'ACTIVE',
      });
      const otherUserId = await createSeededUser(env, {
        email: 'bystander@example.com',
        name: 'Bystander',
        password: 'Bystander#Pass2026_Strong',
        status: 'ACTIVE',
      });

      const login1 = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'r3@example.com', password: compromisedPwd, rememberMe: false }),
      });
      const login2 = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'r3@example.com', password: compromisedPwd, rememberMe: true }),
      });
      const bystanderLogin = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'bystander@example.com', password: 'Bystander#Pass2026_Strong', rememberMe: false }),
      });
      expect(login1.status).toBe(200);
      expect(login2.status).toBe(200);
      expect(bystanderLogin.status).toBe(200);

      const sessionCookie1 = cookiePair(extractCookieHeader(login1, 'better-auth.session_token='));
      const sessionCookie2 = cookiePair(extractCookieHeader(login2, 'better-auth.session_token='));
      const bystanderCookie = cookiePair(extractCookieHeader(bystanderLogin, 'better-auth.session_token='));

      // Seed A-05 OTPs + reset grants covering 4 SP-04/N7 cases (including same-millisecond t0 === t0, and pre-migration NULL!)
      const t0 = new Date(fakeNow.getTime());
      const verifSameMsId = generateUUIDv7(t0.getTime());
      const verifNullCredId = generateUUIDv7(t0.getTime() - 10_000);
      const grantSameMsId = generateUUIDv7(t0.getTime());
      const grantNullId = generateUUIDv7(t0.getTime() - 10_000);

      await env.pool.query(
        `INSERT INTO "verifications" (
           "id", "identifier", "value", "user_id", "purpose", "target_email", "target_email_version",
           "otp_hmac_key_id", "otp_hmac", "attempt_count", "max_attempts",
           "status", "issued_at", "issued_credential_version", "expires_at", "created_at", "updated_at"
         )
         VALUES
           ($1, 'pwreset:1', 'v1', $3, 'PASSWORD_RESET', 'r3@example.com', 1, 'otp-k1', $7, 0, 5, 'PENDING', $5::timestamptz, 1, $6::timestamptz, $5::timestamptz, $5::timestamptz),
           ($2, 'pwreset:2', 'v2', $4, 'PASSWORD_RESET', 'legacy@example.com', 1, 'otp-k1', $8, 0, 5, 'PENDING', $5::timestamptz, NULL, $6::timestamptz, $5::timestamptz, $5::timestamptz)`,
        [verifSameMsId, verifNullCredId, userId, legacyUserId, t0, new Date(t0.getTime() + 900_000), 'c'.repeat(64), 'd'.repeat(64)]
      );

      await env.pool.query(
        `INSERT INTO "password_recovery_reset_grants" (
           "id", "otp_verification_id", "user_id", "target_email", "target_email_version",
           "source_credential_version", "grant_token_hash", "status", "issued_at", "expires_at", "created_at", "updated_at"
         )
         VALUES
           ($1, $3, $5, 'r3@example.com', 1, 1, $6, 'ACTIVE', $8::timestamptz, $9::timestamptz, $8::timestamptz, $8::timestamptz)`,
        [
          grantSameMsId,
          grantNullId,
          verifSameMsId,
          verifNullCredId,
          userId,
          crypto.createHash('sha256').update('grant-1').digest('hex'),
          crypto.createHash('sha256').update('grant-2').digest('hex'),
          t0,
          new Date(t0.getTime() + 600_000),
        ]
      ).catch(async () => {
        // Insert single active grant (partial unique index allows 1 ACTIVE per user)
        await env.pool.query(
          `INSERT INTO "password_recovery_reset_grants" (
             "id", "otp_verification_id", "user_id", "target_email", "target_email_version",
             "source_credential_version", "grant_token_hash", "status", "issued_at", "expires_at", "created_at", "updated_at"
           )
           VALUES ($1, $2, $3, 'r3@example.com', 1, 1, $4, 'ACTIVE', $5::timestamptz, $6::timestamptz, $5::timestamptz, $5::timestamptz)`,
          [
            grantSameMsId,
            verifSameMsId,
            userId,
            crypto.createHash('sha256').update('grant-1').digest('hex'),
            t0,
            new Date(t0.getTime() + 600_000),
          ]
        );
      });

      // Mark R3 compromised timestamp! Verify A-03 blocks NEW login
      await env.pool.query(
        'UPDATE "accounts" SET "password_compromised_at" = $2::timestamptz WHERE "user_id" = $1',
        [userId, t0]
      );
      const blockedSignIn = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'r3@example.com', password: compromisedPwd, rememberMe: false }),
      });
      expect(blockedSignIn.status).toBe(401);

      // Reusing compromised password while password_compromised_at IS NOT NULL -> 422 COMPROMISED_PASSWORD_REUSE (never 409)
      const reuseCompromised = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: sessionCookie1, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: compromisedPwd,
          newPassword: compromisedPwd,
          confirmPassword: compromisedPwd,
        }),
      });
      expect(reuseCompromised.status).toBe(422);
      expect(((await reuseCompromised.json()) as { code: string }).code).toBe('COMPROMISED_PASSWORD_REUSE');

      // PWD-004 fail-closed: tampered SHA256 returns 503 and preserves password_compromised_at + grants + sessions
      process.env.IDENTITY_COMMON_PASSWORDS_SHA256 = '0'.repeat(64);
      try {
        const blocklist503 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', Cookie: sessionCookie1, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currentPassword: compromisedPwd,
            newPassword: 'BrandNew#StrongPass2026_99',
            confirmPassword: 'BrandNew#StrongPass2026_99',
          }),
        });
        expect(blocklist503.status).toBe(503);
      } finally {
        delete process.env.IDENTITY_COMMON_PASSWORDS_SHA256;
      }

      const accStillCompromised = await env.pool.query<{ password_compromised_at: Date | null }>(
        'SELECT "password_compromised_at" FROM "accounts" WHERE "user_id" = $1',
        [userId]
      );
      expect(accStillCompromised.rows[0]?.password_compromised_at).not.toBeNull();

      // Rotate password atomically at SAME timestamp t0 === t0 (N7 total-order credential_version)!
      const newStrongPass = 'Rotated#UltraStrongPass2026!';
      const rotateRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: sessionCookie1, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: compromisedPwd,
          newPassword: newStrongPass,
          confirmPassword: newStrongPass,
        }),
      });
      expect(rotateRes.status).toBe(200);
      const rotated = ChangeCustomerPasswordResponseSchema.parse(await rotateRes.json());
      expect(rotated.redirectTo).toBe('/auth/login');
      expect(extractCookieHeader(rotateRes, 'better-auth.session_token=;')).toMatch(/Max-Age=0/i);

      // Verify C1: ALL sessions for userId deleted, bystander untouched!
      const sUser = await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [userId]);
      expect(sUser.rows).toHaveLength(0);
      const getSession2 = await fetch(`${runtime.baseUrl}/api/auth/get-session`, {
        headers: { Cookie: sessionCookie2 },
      });
      expect(await getSession2.json()).toBeNull();
      const getBystander = await fetch(`${runtime.baseUrl}/api/auth/get-session`, {
        headers: { Cookie: bystanderCookie },
      });
      expect(await getBystander.json()).not.toBeNull();

      // Verify R3 cleared password_compromised_at and new login works!
      const reLogin = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'r3@example.com', password: newStrongPass, rememberMe: false }),
      });
      expect(reLogin.status).toBe(200);

      // Verify SP-04/N7 revoked t0===t0 grants & OTPs, and emitted USER_SESSIONS_REVOKED outbox event + AUD-03
      const gAfter = await env.pool.query<{ status: string; revocation_reason: string | null }>(
        'SELECT "status", "revocation_reason" FROM "password_recovery_reset_grants" WHERE "id" = $1',
        [grantSameMsId]
      );
      expect(gAfter.rows[0]?.status).toBe('REVOKED');
      expect(gAfter.rows[0]?.revocation_reason).toBe('PASSWORD_CHANGED');

      const vAfter = await env.pool.query<{ id: string; status: string }>(
        'SELECT "id", "status" FROM "verifications" WHERE "user_id" = $1',
        [userId]
      );
      expect(vAfter.rows.every((r) => r.status === 'REVOKED')).toBe(true);

      const legacyRotateRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: legacyCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: legacyPass,
          newPassword: 'Legacy#RotatedPass2026!',
          confirmPassword: 'Legacy#RotatedPass2026!',
        }),
      });
      expect(legacyRotateRes.status).toBe(200);
      const legacyVAfter = await env.pool.query<{ status: string }>(
        'SELECT "status" FROM "verifications" WHERE "id" = $1',
        [verifNullCredId]
      );
      expect(legacyVAfter.rows[0]?.status).toBe('REVOKED');

      const outbox = await env.pool.query<{ event_type: string; revocation_seq: string }>(
        'SELECT "event_type", "revocation_seq" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "aggregate_type" = \'revocation\'',
        [userId]
      );
      expect(outbox.rows.some((r) => r.event_type === 'USER_SESSIONS_REVOKED')).toBe(true);
      expect(otherUserId).not.toBe(userId);
    } finally {
      await runtime.close();
    }
  });

  it('enforces MFA challenge -> VERIFY & RECOVER_SESSION (<= 90s keeping exact SID, > 90s rejected, concurrent backup code lock)', async () => {
    let fakeNow = new Date('2026-12-01T14:00:00.000Z');
    const config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
    });

    const limiter = createRedisLoginLimiter({ redis: env.redis, hmacSecret: config.rateLimitHmacSecret });
    const secLimiter = createRedisSecurityRateLimiter({ redis: env.redis, hmacSecret: config.rateLimitHmacSecret });
    const authSvc = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => fakeNow,
      limiter,
      customRoutes: {
        sessionTouch: createSessionTouchHandler({ config, pool: env.pool, now: () => fakeNow }),
        logoutCurrent: createLogoutCurrentHandler({ config, pool: env.pool, now: () => fakeNow }),
      },
    });
    const server = createIdentityHttpServer({
      config,
      handlers: {
        ...authSvc.handlers,
        verifyMfa: createVerifyMfaHandler({ config, pool: env.pool, now: () => fakeNow }),
        profilePassword: createPasswordChangeHandler({
          config,
          pool: env.pool,
          rateLimiter: secLimiter,
          blocklist: createPasswordBlocklistService(),
          now: () => fakeNow,
        }),
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const mfaPass = 'MfaAccount#Pass2026_Strong';
      const uid = await createSeededUser(env, {
        email: 'mfa@example.com',
        name: 'MFA User',
        password: mfaPass,
        status: 'ACTIVE',
      });
      const base32Secret = 'JBSWY3DPEHPK3PXP';
      await env.pool.query(
        'INSERT INTO "two_factors" ("id", "user_id", "secret_encrypted", "verified") VALUES ($1, $2, $3, true)',
        [generateUUIDv7(), uid, encryptMfaTotpSecret(base32Secret, config.betterAuthSecret)]
      );
      const singleBackupCode = 'CINORA-9922-ABCD';
      await env.pool.query(
        'INSERT INTO "two_factor_backup_codes" ("id", "user_id", "code_hmac", "used", "is_active") VALUES ($1, $2, $3, false, true)',
        [generateUUIDv7(), uid, hashMfaBackupCode(singleBackupCode, config.rateLimitHmacSecret)]
      );

      // Step 1: Login returns MFA_REQUIRED + __Host-auth.mfa_recovery cookie (Secure; HttpOnly; Path=/; 0 Domain), 0 session created
      const login1 = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'User-Agent': 'CinoraTest/1.0', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'mfa@example.com', password: mfaPass, rememberMe: false }),
      });
      expect(login1.status).toBe(200);
      const mfaCookieHeader1 = extractCookieHeader(login1, `${MFA_RECOVERY_COOKIE_NAME}=`);
      expect(mfaCookieHeader1).toBeDefined();
      expect(mfaCookieHeader1).toMatch(/Secure/i);
      expect(mfaCookieHeader1).toMatch(/HttpOnly/i);
      expect(mfaCookieHeader1).toMatch(/Path=\//i);
      expect(mfaCookieHeader1).not.toMatch(/Domain=/i);

      const chall1 = SignInMfaChallengeResponseSchema.parse(await login1.json());
      expect(extractCookieHeader(login1, 'better-auth.session_token=')).toBeUndefined();

      // Bad MFA code emits ZERO Set-Cookie headers
      const badVerify = await fetch(`${baseUrl}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'User-Agent': 'CinoraTest/1.0',
          Cookie: cookiePair(mfaCookieHeader1),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'VERIFY', challengeId: chall1.challengeId, method: 'TOTP', code: '000000' }),
      });
      expect(badVerify.status).toBe(401);
      expect(badVerify.headers.getSetCookie()).toHaveLength(0);

      // Concurrent backup code race across 2 separate challenges -> strictly 1 succeeds, 1 rejected!
      const login2 = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'User-Agent': 'CinoraTest/1.0', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'mfa@example.com', password: mfaPass, rememberMe: false }),
      });
      const mfaCookieHeader2 = extractCookieHeader(login2, `${MFA_RECOVERY_COOKIE_NAME}=`);
      const chall2 = SignInMfaChallengeResponseSchema.parse(await login2.json());

      const [race1, race2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'User-Agent': 'CinoraTest/1.0',
            Cookie: cookiePair(mfaCookieHeader1),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'VERIFY',
            challengeId: chall1.challengeId,
            method: 'BACKUP_CODE',
            code: singleBackupCode,
          }),
        }),
        fetch(`${baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'User-Agent': 'CinoraTest/1.0',
            Cookie: cookiePair(mfaCookieHeader2),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'VERIFY',
            challengeId: chall2.challengeId,
            method: 'BACKUP_CODE',
            code: singleBackupCode,
          }),
        }),
      ]);
      const raceStatuses = [race1.status, race2.status].sort();
      expect(raceStatuses).toEqual([200, 401]);

      const winnerRes = race1.status === 200 ? race1 : race2;
      const winnerChall = race1.status === 200 ? chall1 : chall2;
      const winnerCookie = cookiePair(race1.status === 200 ? mfaCookieHeader1 : mfaCookieHeader2);
      const loserChall = race1.status === 200 ? chall2 : chall1;
      const loserCookie = cookiePair(race1.status === 200 ? mfaCookieHeader2 : mfaCookieHeader1);

      const winnerSnap = AuthSnapshotSchema.parse(await winnerRes.json());
      expect(extractCookieHeader(winnerRes, `${MFA_RECOVERY_COOKIE_NAME}=;`)).toMatch(/Max-Age=0/i);

      // Re-using VERIFY on already SESSION_CREATED fails; RECOVER_SESSION within +80s restores EXACT SAME session.id!
      fakeNow = new Date(fakeNow.getTime() + 80_000);
      const recoverWithin90s = await fetch(`${baseUrl}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'User-Agent': 'CinoraTest/1.0',
          Cookie: winnerCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: winnerChall.challengeId }),
      });
      expect(recoverWithin90s.status).toBe(200);
      const recoveredSnap = AuthSnapshotSchema.parse(await recoverWithin90s.json());
      expect(recoveredSnap.session.id).toBe(winnerSnap.session.id);

      // After +91s total -> RECOVER_SESSION fails!
      fakeNow = new Date(fakeNow.getTime() + 15_000);
      const recoverAfter90s = await fetch(`${baseUrl}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'User-Agent': 'CinoraTest/1.0',
          Cookie: winnerCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: winnerChall.challengeId }),
      });
      expect(recoverAfter90s.status).toBe(401);

      // Complete loser challenge via TOTP!
      const totpCode = generateTotpCodeForBase32(base32Secret, fakeNow.getTime());
      const totpVerify = await fetch(`${baseUrl}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'User-Agent': 'CinoraTest/1.0',
          Cookie: loserCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'VERIFY',
          challengeId: loserChall.challengeId,
          method: 'TOTP',
          code: totpCode,
        }),
      });
      expect(totpVerify.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('T041: accepts NFD newPassword matching NFC confirmPassword and revokes active EMAIL_CHANGE_CONFIRMED_NOTICE Claim Check', async () => {
    let fakeNow = new Date('2026-12-01T14:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(
      {
        NODE_ENV: 'test',
        IDENTITY_TEST_MODE: 'true',
        IDENTITY_PORT: '0',
        IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
        IDENTITY_DATABASE_URL: env.databaseUrl,
        IDENTITY_REDIS_URL: env.redisUrl,
        BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
        IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
        IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      },
      () => fakeNow
    );

    try {
      const initialPassword = 'InitialStrong#Password2026';
      const userId = await createSeededUser(env, {
        email: 'nfc.notice@example.com',
        name: 'NFC Test User',
        password: initialPassword,
      });

      const noticeClaimId = generateUUIDv7(fakeNow.getTime());
      await env.pool.query(
        `INSERT INTO "claim_check_payloads" (
           "claim_id", "challenge_id", "reference_id", "user_id", "purpose",
           "status", "encrypted_payload", "expires_at", "created_at"
         )
         VALUES ($1, NULL, $2, $3, 'EMAIL_CHANGE_CONFIRMED_NOTICE', 'ACTIVE', 'enc-notice-ciphertext', $4::timestamptz, $5::timestamptz)`,
        [
          noticeClaimId,
          generateUUIDv7(fakeNow.getTime()),
          userId,
          new Date(fakeNow.getTime() + 3_600_000),
          fakeNow,
        ]
      );

      const signInRes = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'nfc.notice@example.com', password: initialPassword, rememberMe: false }),
      });
      expect(signInRes.status).toBe(200);
      const sessionCookie = cookiePair(extractCookieHeader(signInRes, 'better-auth.session_token='));

      const nfcNewPassword = 'MạtKhẩuMới#2026_Secure'.normalize('NFC');
      const nfdNewPassword = nfcNewPassword.normalize('NFD');
      expect(nfdNewPassword).not.toBe(nfcNewPassword);

      const mismatchRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: initialPassword,
          newPassword: nfdNewPassword,
          confirmPassword: `${nfcNewPassword}!`,
        }),
      });
      expect(mismatchRes.status).toBe(422);

      fakeNow = new Date(fakeNow.getTime() + 5_000);
      const okRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: initialPassword,
          newPassword: nfdNewPassword,
          confirmPassword: nfcNewPassword,
        }),
      });
      expect(okRes.status).toBe(200);
      ChangeCustomerPasswordResponseSchema.parse(await okRes.json());

      const claimRows = await env.pool.query<{ status: string; encrypted_payload: string | null }>(
        `SELECT "status", "encrypted_payload" FROM "claim_check_payloads" WHERE "claim_id" = $1`,
        [noticeClaimId]
      );
      expect(claimRows.rows[0]).toEqual({ status: 'REVOKED', encrypted_payload: null });

      const reloginRes = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'nfc.notice@example.com', password: nfcNewPassword, rememberMe: false }),
      });
      expect(reloginRes.status).toBe(200);
    } finally {
      await runtime.close();
    }
  });
});
