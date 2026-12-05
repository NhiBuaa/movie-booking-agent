import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  AuthSnapshotSchema,
  ChangeCustomerPasswordResponseSchema,
  CommitEmailChangeResponseSchema,
  InitiateEmailChangeResponseSchema,
  MFA_RECOVERY_COOKIE_NAME,
  ProfileErrorCode,
  SignInMfaChallengeResponseSchema,
  UpdateCustomerProfileResponseSchema,
  VerifyEmailChangeOtpResponseSchema,
} from '@platform/contracts';
import { unsealClaimCheckPayload } from '../src/claim-check-internal.ts';
import { hashNewCustomerPassword } from '../src/password-hash.ts';
import {
  encryptMfaTotpSecret,
  generateTotpCodeForBase32,
  hashMfaBackupCode,
} from '../src/routes/verify-mfa.ts';
import {
  STANDARD_ABSOLUTE_MS,
  STANDARD_IDLE_MS,
} from '../src/session-policy.ts';
import { isSessionExpiredAt } from '../src/utils/db-clock.ts';
import { startConfiguredIdentityRuntime } from '../src/runtime.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

const WEB_ORIGIN = 'http://127.0.0.1:3000';
const A04_CLAIM_ENC_KEY = 'test-only-a04-email-change-enc-key-32c';

function buildRuntimeEnv(env: IsolatedIdentityEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_PORT: '0',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_DATABASE_URL: env.databaseUrl,
    IDENTITY_REDIS_URL: env.redisUrl,
    BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
    IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'test-email-quota-hmac-key-minimum-32b',
    IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: A04_CLAIM_ENC_KEY,
    IDENTITY_TRUSTED_WEB_ORIGINS: WEB_ORIGIN,
    ...extra,
  };
}

function extractCookieHeader(res: Response, namePrefix: string): string | undefined {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return cookies.find((c) => c.startsWith(namePrefix));
}

function cookiePair(setCookieHeader: string | undefined): string {
  return setCookieHeader ? (setCookieHeader.split(';')[0] ?? '') : '';
}

async function seedCustomerUser(
  env: IsolatedIdentityEnv,
  input: {
    email: string;
    name: string;
    password: string;
    status?: 'ACTIVE' | 'PENDING_CLOSURE';
  }
): Promise<string> {
  const userId = generateUUIDv7();
  const hash = await hashNewCustomerPassword(input.password);
  await env.pool.query(
    `INSERT INTO "users" ("id", "name", "email", "email_verified", "status")
     VALUES ($1, $2, $3, true, $4)`,
    [userId, input.name, input.email.toLowerCase(), input.status ?? 'ACTIVE']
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

async function loginAndGetSession(baseUrl: string, email: string, password: string) {
  const res = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
    method: 'POST',
    headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: email, password, rememberMe: false }),
  });
  expect(res.status).toBe(200);
  const cookieHeader = extractCookieHeader(res, 'better-auth.session_token=');
  const snapshot = AuthSnapshotSchema.parse(await res.json());
  return {
    cookie: cookiePair(cookieHeader),
    sessionId: snapshot.session.id,
    expiresAt: new Date(snapshot.session.expiresAt),
    absoluteExpiresAt: new Date(snapshot.session.absoluteExpiresAt),
  };
}

/**
 * Holds a real PostgreSQL row lock in an independent transaction so the request under test
 * acquires its initial `users` lock while valid, then deterministically blocks on a later lock.
 */
async function startRowLockBlocker(
  pool: pg.Pool,
  sql: string,
  params: unknown[]
): Promise<{
  blockerPid: number;
  waitUntilBlockedAfterUsersLock: (timeoutMs?: number) => Promise<void>;
  release: () => Promise<void>;
}> {
  const client = await pool.connect();
  let released = false;
  try {
    const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS "pid"');
    const blockerPid = pidRes.rows[0]!.pid;
    await client.query('BEGIN');
    await client.query(sql, params);

    return {
      blockerPid,
      async waitUntilBlockedAfterUsersLock(timeoutMs = 8000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const checkRes = await pool.query<{ pid: number }>(
            `SELECT a."pid"
               FROM "pg_stat_activity" a
              WHERE $1 = ANY(pg_blocking_pids(a."pid"))
                AND EXISTS (
                  SELECT 1
                    FROM "pg_locks" lu
                    JOIN "pg_class" cu ON cu."oid" = lu."relation"
                   WHERE lu."pid" = a."pid"
                     AND cu."relname" = 'users'
                     AND lu."granted" = true
                )
              LIMIT 1`,
            [blockerPid]
          );
          if (checkRes.rows.length > 0) {
            return;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for blocked backend after users lock (blockerPid=${blockerPid})`);
      },
      async release(): Promise<void> {
        if (released) return;
        released = true;
        try {
          await client.query('ROLLBACK').catch(() => undefined);
        } finally {
          client.release();
        }
      },
    };
  } catch (err) {
    if (!released) {
      released = true;
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    throw err;
  }
}

describe('isSessionExpiredAt unit deadline independence', () => {
  it('evaluates expires_at, idle_expires_at, and absolute_expires_at independently at -1ms, exact, and +1ms', () => {
    const farFuture = new Date('2026-12-10T00:00:00.000Z');
    const boundary = new Date('2026-12-02T12:00:00.000Z');
    for (const field of ['expires_at', 'idle_expires_at', 'absolute_expires_at'] as const) {
      const row = {
        expires_at: farFuture,
        idle_expires_at: farFuture,
        absolute_expires_at: farFuture,
        [field]: boundary,
      };
      expect(isSessionExpiredAt(row, new Date(boundary.getTime() - 1))).toBe(false);
      expect(isSessionExpiredAt(row, boundary)).toBe(true);
      expect(isSessionExpiredAt(row, new Date(boundary.getTime() + 1))).toBe(true);
    }
  });
});

describe('PR-30-R04 & PR-30-R05: Post-lock authoritative timestamps & exact expiration boundaries', () => {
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

  it('PR-30-R04 password-change: enforces exact boundaries, idle/absolute deadlines & zero-mutation rollback across Layer 9 lock waits', async () => {
    const clock = createTestClock('2026-12-02T10:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), clock.now);
    const oldPass = 'CurrentStrong#Pass2026_1';
    const newPass = 'UpdatedStrong#Pass2026_2';

    try {
      const seedUserAndArtifacts = async (email: string) => {
        clock.setNow('2026-12-02T10:00:00.000Z');
        const userId = await seedCustomerUser(env, { email, name: 'Pwd Boundary', password: oldPass });
        const login = await loginAndGetSession(runtime.baseUrl, email, oldPass);
        const expiresAt = new Date(clock.nowMs() + 60_000);
        const idleAt = new Date(clock.nowMs() + 60_000);
        const absAt = new Date(clock.nowMs() + 120_000);
        await env.pool.query(
          `UPDATE "sessions"
              SET "expires_at" = $2::timestamptz,
                  "idle_expires_at" = $3::timestamptz,
                  "absolute_expires_at" = $4::timestamptz
            WHERE "id" = $1`,
          [login.sessionId, expiresAt, idleAt, absAt]
        );
        const otpId = generateUUIDv7(clock.nowMs());
        const grantId = generateUUIDv7(clock.nowMs());
        await env.pool.query(
          `INSERT INTO "verifications" (
             "id", "identifier", "value", "user_id", "purpose", "target_email",
             "target_email_version", "otp_hmac_key_id", "otp_hmac", "status", "expires_at"
           )
           VALUES ($1, $2, 'OTP', $3, 'PASSWORD_RESET', $4, 1, 'k1', repeat('a', 64), 'PENDING', $5::timestamptz)`,
          [otpId, `pr:${otpId}`, userId, email, absAt]
        );
        await env.pool.query(
          `INSERT INTO "password_recovery_reset_grants" (
             "id", "otp_verification_id", "user_id", "target_email", "target_email_version",
             "source_credential_version", "grant_token_hash", "status", "expires_at"
           )
           VALUES ($1, $2, $3, $4, 1, 1, $5, 'ACTIVE', $6::timestamptz)`,
          [grantId, otpId, userId, email, generateUUIDv7().replace(/-/g, '').padEnd(64, 'b'), absAt]
        );
        return { userId, login, expiresAt, idleAt, absAt, otpId, grantId };
      };

      const runBoundaryCase = async (
        email: string,
        targetOffsetMs: number,
        mode: 'expires' | 'idle' | 'absolute' = 'expires'
      ) => {
        const ctx = await seedUserAndArtifacts(email);
        if (mode === 'idle') {
          await env.pool.query(
            `UPDATE "sessions"
                SET "expires_at" = $2::timestamptz,
                    "idle_expires_at" = $3::timestamptz,
                    "absolute_expires_at" = $4::timestamptz
              WHERE "id" = $1`,
            [ctx.login.sessionId, new Date(clock.nowMs() + 300_000), new Date(clock.nowMs() + 30_000), new Date(clock.nowMs() + 600_000)]
          );
        } else if (mode === 'absolute') {
          await env.pool.query(
            `UPDATE "sessions"
                SET "expires_at" = $2::timestamptz,
                    "idle_expires_at" = $2::timestamptz,
                    "absolute_expires_at" = $2::timestamptz
              WHERE "id" = $1`,
            [ctx.login.sessionId, new Date(clock.nowMs() + 30_000)]
          );
          // Even if the session is touched just before absolute expiry, absolute_expires_at caps extension strictly
          clock.setNow(clock.nowMs() + 25_000);
          const touchRes = await fetch(`${runtime.baseUrl}/api/auth/session/touch`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: ctx.login.cookie, 'Content-Type': 'application/json' },
            body: '{}',
          });
          expect(touchRes.status).toBe(200);
          clock.setNow('2026-12-02T10:00:00.000Z');
        }

        const blocker = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE',
          [ctx.login.sessionId]
        );
        try {
          const pwdPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/password`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: ctx.login.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              currentPassword: oldPass,
              newPassword: newPass,
              confirmPassword: newPass,
            }),
          });
          await blocker.waitUntilBlockedAfterUsersLock();
          clock.setNow(new Date('2026-12-02T10:00:00.000Z').getTime() + targetOffsetMs);
          await blocker.release();
          const res = await pwdPromise;
          return { res, ...ctx };
        } finally {
          await blocker.release();
        }
      };

      // 1. Exact expiration (`expiresAt`) and `expiresAt + 1ms` MUST reject 401 with ZERO mutations/revocations
      for (const [label, offset] of [
        ['exact@example.com', 60_000],
        ['plus1@example.com', 60_001],
        ['idle@example.com', 30_000],
        ['abs@example.com', 30_000],
      ] as const) {
        const mode = label.startsWith('idle') ? 'idle' : label.startsWith('abs') ? 'absolute' : 'expires';
        const outcome = await runBoundaryCase(label, offset, mode);
        expect(outcome.res.status).toBe(401);
        expect(((await outcome.res.json()) as { code: string }).code).toBe(ProfileErrorCode.UNAUTHENTICATED);

        const state = await env.pool.query<{
          credential_version: number;
          session_epoch: number;
          password_changed_at: Date | null;
        }>('SELECT "credential_version", "session_epoch", "password_changed_at" FROM "users" WHERE "id" = $1', [
          outcome.userId,
        ]);
        expect(state.rows[0]).toEqual({ credential_version: 1, session_epoch: 1, password_changed_at: null });

        const grant = await env.pool.query<{ status: string }>(
          'SELECT "status" FROM "password_recovery_reset_grants" WHERE "id" = $1',
          [outcome.grantId]
        );
        expect(grant.rows[0]?.status).toBe('ACTIVE');

        const verif = await env.pool.query<{ status: string }>(
          'SELECT "status" FROM "verifications" WHERE "id" = $1',
          [outcome.otpId]
        );
        expect(verif.rows[0]?.status).toBe('PENDING');

        const revOutbox = await env.pool.query(
          'SELECT "id" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "aggregate_type" = \'revocation\'',
          [outcome.userId]
        );
        expect(revOutbox.rows).toHaveLength(0);

        // Old password MUST still sign in when clock is valid
        clock.setNow('2026-12-02T10:00:05.000Z');
        const stillLogin = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: label, password: oldPass, rememberMe: false }),
        });
        expect(stillLogin.status).toBe(200);
      }

      // 2. `expiresAt - 1ms` MUST win before expiration cleanly and atomically revoke all artifacts
      const winOutcome = await runBoundaryCase('minus1@example.com', 59_999, 'expires');
      expect(winOutcome.res.status).toBe(200);
      ChangeCustomerPasswordResponseSchema.parse(await winOutcome.res.json());
      const winUser = await env.pool.query<{ credential_version: number; session_epoch: number }>(
        'SELECT "credential_version", "session_epoch" FROM "users" WHERE "id" = $1',
        [winOutcome.userId]
      );
      expect(winUser.rows[0]).toEqual({ credential_version: 2, session_epoch: 2 });
      const winGrant = await env.pool.query<{ status: string }>(
        'SELECT "status" FROM "password_recovery_reset_grants" WHERE "id" = $1',
        [winOutcome.grantId]
      );
      expect(winGrant.rows[0]?.status).toBe('REVOKED');
    } finally {
      await runtime.close();
    }
  });

  it('PR-30-R04 profile-update & real clock_timestamp(): rejects expired session after Layer 9 contention without mutation', async () => {
    const clock = createTestClock('2026-12-02T11:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), clock.now);
    const password = 'ProfileStrong#Pass2026';

    try {
      const userId = await seedCustomerUser(env, { email: 'prof.r04@example.com', name: 'Initial Name', password });
      const login = await loginAndGetSession(runtime.baseUrl, 'prof.r04@example.com', password);
      const deadline = new Date(clock.nowMs() + 20_000);
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $3::timestamptz WHERE "id" = $1',
        [login.sessionId, deadline, new Date(clock.nowMs() + 120_000)]
      );

      // Name-only PATCH expires at exact boundary while waiting on Layer 9 sessions FOR SHARE -> 401 zero mutation
      const blocker1 = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const patchPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
          method: 'PATCH',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Should Not Persist',
            phoneNumber: null,
            dateOfBirth: null,
            gender: null,
            expectedVersion: 1,
          }),
        });
        await blocker1.waitUntilBlockedAfterUsersLock();
        clock.setNow(deadline);
        await blocker1.release();
        const res1 = await patchPromise;
        expect(res1.status).toBe(401);
      } finally {
        await blocker1.release();
      }

      // Phone-change PATCH (runs Argon2 + Redis rate-limiter BEFORE Layer 9 lock) expires at Layer 9 lock -> 401 zero mutation
      clock.setNow('2026-12-02T11:00:05.000Z');
      const blocker2 = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const phonePatchPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
          method: 'PATCH',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Should Not Persist Phone',
            phoneNumber: '0912345678',
            dateOfBirth: null,
            gender: null,
            expectedVersion: 1,
            currentPassword: password,
          }),
        });
        await blocker2.waitUntilBlockedAfterUsersLock();
        clock.setNow(deadline.getTime() + 1);
        await blocker2.release();
        const res2 = await phonePatchPromise;
        expect(res2.status).toBe(401);
      } finally {
        await blocker2.release();
      }

      // Stale expectedVersion conflict branch MUST also return 401 (never leak latestProfile) when session expired at Layer 9
      clock.setNow('2026-12-02T11:00:05.000Z');
      const blocker3 = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const stalePromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
          method: 'PATCH',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Stale Version',
            phoneNumber: null,
            dateOfBirth: null,
            gender: null,
            expectedVersion: 99,
          }),
        });
        await blocker3.waitUntilBlockedAfterUsersLock();
        clock.setNow(deadline);
        await blocker3.release();
        const res3 = await stalePromise;
        expect(res3.status).toBe(401);
      } finally {
        await blocker3.release();
      }

      // Valid `expiresAt - 1ms` succeeds
      clock.setNow('2026-12-02T11:00:05.000Z');
      const blockerOk = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const okPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
          method: 'PATCH',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Valid Minus 1ms',
            phoneNumber: null,
            dateOfBirth: null,
            gender: 'OTHER',
            expectedVersion: 1,
          }),
        });
        await blockerOk.waitUntilBlockedAfterUsersLock();
        clock.setNow(deadline.getTime() - 1);
        await blockerOk.release();
        const okRes = await okPromise;
        expect(okRes.status).toBe(200);
        expect(UpdateCustomerProfileResponseSchema.parse(await okRes.json()).profile.name).toBe('Valid Minus 1ms');
      } finally {
        await blockerOk.release();
      }

      const dbUser = await env.pool.query<{ name: string; version: number }>(
        'SELECT "name", "version" FROM "users" WHERE "id" = $1',
        [userId]
      );
      expect(dbUser.rows[0]).toEqual({ name: 'Valid Minus 1ms', version: 2 });
    } finally {
      await runtime.close();
    }

    // Real PostgreSQL clock_timestamp() path (no injected `now`) with real wall-clock lock wait exceeding session TTL
    const realRuntime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env));
    try {
      const uidReal = await seedCustomerUser(env, { email: 'realclock@example.com', name: 'Real Clock', password });
      const loginReal = await loginAndGetSession(realRuntime.baseUrl, 'realclock@example.com', password);
      await env.pool.query(
        `UPDATE "sessions"
            SET "expires_at" = clock_timestamp() + interval '250 milliseconds',
                "idle_expires_at" = clock_timestamp() + interval '250 milliseconds',
                "absolute_expires_at" = clock_timestamp() + interval '1 hour'
          WHERE "id" = $1`,
        [loginReal.sessionId]
      );
      const realBlocker = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        loginReal.sessionId,
      ]);
      try {
        const reqPromise = fetch(`${realRuntime.baseUrl}/api/v1/identity/profile`, {
          method: 'PATCH',
          headers: { Origin: WEB_ORIGIN, Cookie: loginReal.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Blocked Real Clock',
            phoneNumber: null,
            dateOfBirth: null,
            gender: null,
            expectedVersion: 1,
          }),
        });
        await realBlocker.waitUntilBlockedAfterUsersLock();
        await new Promise((r) => setTimeout(r, 380));
        await realBlocker.release();
        const res = await reqPromise;
        expect(res.status).toBe(401);
        const u = await env.pool.query<{ name: string; version: number }>(
          'SELECT "name", "version" FROM "users" WHERE "id" = $1',
          [uidReal]
        );
        expect(u.rows[0]).toEqual({ name: 'Real Clock', version: 1 });
      } finally {
        await realBlocker.release();
      }
    } finally {
      await realRuntime.close();
    }
  });

  it('PR-30-R04 email-change (isolated v2 activation): rejects post-lock session & request expiry across initiate, verify-otp, cancel, and commit', async () => {
    const clock = createTestClock('2026-12-02T12:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(
      buildRuntimeEnv(env, { IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true' }),
      clock.now
    );
    const password = 'EmailChange#Pass2026';

    try {
      const userId = await seedCustomerUser(env, { email: 'ec.r04@example.com', name: 'EC Boundary', password });
      const login = await loginAndGetSession(runtime.baseUrl, 'ec.r04@example.com', password);
      const sessExp = new Date(clock.nowMs() + 45_000);
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $3::timestamptz WHERE "id" = $1',
        [login.sessionId, sessExp, new Date(clock.nowMs() + 600_000)]
      );

      // 1. initiate blocked on Layer 9 sessions while clock crosses session expiry -> 401 & ZERO requests created
      const bInit = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const initPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentPassword: password, newEmail: 'ec.new@example.com' }),
        });
        await bInit.waitUntilBlockedAfterUsersLock();
        clock.setNow(sessExp);
        await bInit.release();
        expect((await initPromise).status).toBe(401);
        const ecrNone = await env.pool.query('SELECT "id" FROM "email_change_requests" WHERE "user_id" = $1', [userId]);
        expect(ecrNone.rows).toHaveLength(0);
      } finally {
        await bInit.release();
      }

      // Now run real initiate cleanly before expiry
      clock.setNow('2026-12-02T12:00:10.000Z');
      const initOk = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'ec.new@example.com' }),
      });
      expect(initOk.status).toBe(200);
      const initBody = InitiateEmailChangeResponseSchema.parse(await initOk.json());
      const reqId = initBody.request.requestId;

      const claims = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "status" = \'ACTIVE\'',
        [reqId]
      );
      const oldClaim = claims.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!;
      const newClaim = claims.rows.find((c) => c.purpose === 'EMAIL_CHANGE_NEW')!;
      const oldOtp = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: oldClaim.claim_id,
        purpose: 'EMAIL_CHANGE_OLD',
        ciphertext: oldClaim.encrypted_payload,
      })!.otp;
      const newOtp = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: newClaim.claim_id,
        purpose: 'EMAIL_CHANGE_NEW',
        ciphertext: newClaim.encrypted_payload,
      })!.otp;

      // 2. verify-otp blocked on Layer 9 sessions while clock crosses session expiry -> 401 & OTP still PENDING
      const bVerif = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const verifPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId, side: 'OLD', otpCode: oldOtp }),
        });
        await bVerif.waitUntilBlockedAfterUsersLock();
        clock.setNow(sessExp);
        await bVerif.release();
        expect((await verifPromise).status).toBe(401);
      } finally {
        await bVerif.release();
      }

      // 3. cancel blocked on Layer 9 sessions while clock crosses session expiry -> 401 & request still PENDING_VERIFICATION
      clock.setNow('2026-12-02T12:00:20.000Z');
      const bCancel = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const cancelPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/cancel`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId }),
        });
        await bCancel.waitUntilBlockedAfterUsersLock();
        clock.setNow(sessExp.getTime() + 1);
        await bCancel.release();
        expect((await cancelPromise).status).toBe(401);
        const ecrStillOpen = await env.pool.query<{ status: string }>(
          'SELECT "status" FROM "email_change_requests" WHERE "id" = $1',
          [reqId]
        );
        expect(ecrStillOpen.rows[0]?.status).toBe('PENDING_VERIFICATION');
      } finally {
        await bCancel.release();
      }

      // Verify both OTPs while session is valid, then test commit race with session expiry AND commit success before expiry
      clock.setNow('2026-12-02T12:00:25.000Z');
      VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqId, side: 'OLD', otpCode: oldOtp }),
          })
        ).json()
      );
      VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqId, side: 'NEW', otpCode: newOtp }),
          })
        ).json()
      );

      // 4. commit blocked on Layer 9 sessions while clock crosses session expiry -> 401, email untouched
      const bCommit = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const commitPromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId }),
        });
        await bCommit.waitUntilBlockedAfterUsersLock();
        clock.setNow(sessExp);
        await bCommit.release();
        expect((await commitPromise).status).toBe(401);
        const uStillOld = await env.pool.query<{ email: string }>('SELECT "email" FROM "users" WHERE "id" = $1', [userId]);
        expect(uStillOld.rows[0]?.email).toBe('ec.r04@example.com');
      } finally {
        await bCommit.release();
      }

      // Commit succeeds before expiry
      clock.setNow(sessExp.getTime() - 1);
      const commitOk = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqId }),
      });
      expect(commitOk.status).toBe(200);
      expect(CommitEmailChangeResponseSchema.parse(await commitOk.json()).newEmail).toBe('ec.new@example.com');

      // 5. ecr.expires_at expiring during Layer 9 lock contention rejects verify-otp and commit with 410 even while session is valid
      clock.setNow('2026-12-02T12:10:00.000Z');
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $2::timestamptz WHERE "id" = $1',
        [login.sessionId, new Date(clock.nowMs() + 3_600_000)]
      );
      const init2Res = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'ec.newer@example.com' }),
      });
      expect(init2Res.status).toBe(200);
      const init2 = InitiateEmailChangeResponseSchema.parse(await init2Res.json());
      const req2Id = init2.request.requestId;
      const req2ExpMs = new Date(init2.request.expiresAt).getTime();
      const claim2Old = (
        await env.pool.query<{ claim_id: string; encrypted_payload: string }>(
          'SELECT "claim_id", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "purpose" = \'EMAIL_CHANGE_OLD\'',
          [req2Id]
        )
      ).rows[0]!;
      const otp2Old = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: claim2Old.claim_id,
        purpose: 'EMAIL_CHANGE_OLD',
        ciphertext: claim2Old.encrypted_payload,
      })!.otp;
      const bEcrExp = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE', [
        login.sessionId,
      ]);
      try {
        const vLatePromise = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: req2Id, side: 'OLD', otpCode: otp2Old }),
        });
        await bEcrExp.waitUntilBlockedAfterUsersLock();
        clock.setNow(req2ExpMs);
        await bEcrExp.release();
        expect((await vLatePromise).status).toBe(410);
      } finally {
        await bEcrExp.release();
      }
    } finally {
      await runtime.close();
    }
  });

  it('PR-30-R04 email-change commit: enforces Layer 5/6/7 locks before sessions/txNow, atomic H1/C1/BR-33 commit, and M3 23505 conflict', async () => {
    const { CommitEmailChangeResponseSchema } = await import('@platform/contracts');
    const clock = createTestClock('2026-12-02T13:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(
      buildRuntimeEnv(env, { IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true' }),
      clock.now
    );
    const password = 'CommitLock#Pass2026';

    try {
      const userId = await seedCustomerUser(env, { email: 'ec.layers@example.com', name: 'EC Layers', password });
      const loginA = await loginAndGetSession(runtime.baseUrl, 'ec.layers@example.com', password);
      const sessExp = new Date(clock.nowMs() + 120_000);
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $3::timestamptz WHERE "id" = $1',
        [loginA.sessionId, sessExp, new Date(clock.nowMs() + 600_000)]
      );

      // Seed Layer 5 pending EMAIL_VERIFICATION + PASSWORD_RESET rows and Layer 7 ACTIVE password_recovery_reset_grants row
      const staleEvVerifId = generateUUIDv7();
      const stalePrVerifId = generateUUIDv7();
      const resetGrantId = generateUUIDv7();
      const farFuture = new Date('2026-12-03T13:00:00.000Z');
      await env.pool.query(
        `INSERT INTO "verifications" ("id", "identifier", "value", "purpose", "user_id", "target_email", "target_email_version", "status", "expires_at")
         VALUES ($1, $2, 'ev-code', 'EMAIL_VERIFICATION', $3, $4, 1, 'PENDING', $5::timestamptz)`,
        [staleEvVerifId, `ev:${userId}`, userId, 'ec.layers@example.com', farFuture]
      );
      await env.pool.query(
        `INSERT INTO "verifications" ("id", "identifier", "value", "purpose", "user_id", "target_email", "target_email_version", "otp_hmac_key_id", "otp_hmac", "attempt_count", "max_attempts", "status", "issued_at", "expires_at")
         VALUES ($1, $2, 'pr-code', 'PASSWORD_RESET', $3, $4, 1, 'k1', $5, 0, 5, 'PENDING', $6::timestamptz, $7::timestamptz)`,
        [stalePrVerifId, `pr:${userId}`, userId, 'ec.layers@example.com', 'a'.repeat(64), clock.now(), farFuture]
      );
      await env.pool.query(
        `INSERT INTO "password_recovery_reset_grants" ("id", "otp_verification_id", "user_id", "target_email", "target_email_version", "grant_token_hash", "status", "expires_at")
         VALUES ($1, $2, $3, $4, 1, $5, 'ACTIVE', $6::timestamptz)`,
        [resetGrantId, stalePrVerifId, userId, 'ec.layers@example.com', 'b'.repeat(64), farFuture]
      );

      const initRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'ec.layers.new@example.com' }),
      });
      expect(initRes.status).toBe(200);
      const initBody = InitiateEmailChangeResponseSchema.parse(await initRes.json());
      const reqId = initBody.request.requestId;
      const ecrExpiresAt = new Date(initBody.request.expiresAt);

      const claims = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "status" = \'ACTIVE\'',
        [reqId]
      );
      const oldClaim = claims.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!;
      const newClaim = claims.rows.find((c) => c.purpose === 'EMAIL_CHANGE_NEW')!;
      const oldOtp = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: oldClaim.claim_id,
        purpose: 'EMAIL_CHANGE_OLD',
        ciphertext: oldClaim.encrypted_payload,
      })!.otp;
      const newOtp = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: newClaim.claim_id,
        purpose: 'EMAIL_CHANGE_NEW',
        ciphertext: newClaim.encrypted_payload,
      })!.otp;

      VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqId, side: 'OLD', otpCode: oldOtp }),
          })
        ).json()
      );
      VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqId, side: 'NEW', otpCode: newOtp }),
          })
        ).json()
      );

      // (a) Layer 5 verifications lock wait -> session expires while blocked on Layer 5 -> 401, zero mutations
      const bLayer5 = await startRowLockBlocker(env.pool, 'SELECT "id" FROM "verifications" WHERE "id" = $1 FOR UPDATE', [
        staleEvVerifId,
      ]);
      try {
        clock.setNow(sessExp.getTime() - 2_000);
        const p5 = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId }),
        });
        await bLayer5.waitUntilBlockedAfterUsersLock();
        clock.setNow(sessExp);
        await bLayer5.release();
        expect((await p5).status).toBe(401);
        expect((await env.pool.query<{ email: string }>('SELECT "email" FROM "users" WHERE "id" = $1', [userId])).rows[0]?.email).toBe(
          'ec.layers@example.com'
        );
        expect(
          (await env.pool.query<{ status: string }>('SELECT "status" FROM "verifications" WHERE "id" = $1', [staleEvVerifId])).rows[0]?.status
        ).toBe('PENDING');
        expect(
          (
            await env.pool.query(
              'SELECT "id" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "event_type" = \'EMAIL_CHANGE_NOTICE_DISPATCH\'',
              [userId]
            )
          ).rows
        ).toHaveLength(0);
      } finally {
        await bLayer5.release();
      }

      // (b) Layer 6 claim_check_payloads lock wait -> ecr.expires_at expires while blocked on Layer 6 -> 410, zero mutations
      const bLayer6 = await startRowLockBlocker(
        env.pool,
        'SELECT "claim_id" FROM "claim_check_payloads" WHERE "claim_id" = $1 FOR UPDATE',
        [oldClaim.claim_id]
      );
      try {
        clock.setNow(sessExp.getTime() - 20_000);
        const longSessExp = new Date(ecrExpiresAt.getTime() + 120_000);
        await env.pool.query(
          'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $2::timestamptz WHERE "id" = $1',
          [loginA.sessionId, longSessExp]
        );
        const p6 = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId }),
        });
        await bLayer6.waitUntilBlockedAfterUsersLock();
        clock.setNow(ecrExpiresAt);
        await bLayer6.release();
        expect((await p6).status).toBe(410);
        expect((await env.pool.query<{ email: string }>('SELECT "email" FROM "users" WHERE "id" = $1', [userId])).rows[0]?.email).toBe(
          'ec.layers@example.com'
        );
        expect(
          (
            await env.pool.query(
              'SELECT "id" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "event_type" = \'EMAIL_CHANGE_NOTICE_DISPATCH\'',
              [userId]
            )
          ).rows
        ).toHaveLength(0);
      } finally {
        await bLayer6.release();
      }

      // (c) Layer 7 password_recovery_reset_grants lock wait -> session expires while blocked on Layer 7 -> 401, grant stays ACTIVE
      const resetSessExp = new Date('2026-12-02T13:02:00.000Z');
      clock.setNow('2026-12-02T13:01:00.000Z');
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $3::timestamptz WHERE "id" = $1',
        [loginA.sessionId, resetSessExp, farFuture]
      );
      const bLayer7 = await startRowLockBlocker(
        env.pool,
        'SELECT "id" FROM "password_recovery_reset_grants" WHERE "id" = $1 FOR UPDATE',
        [resetGrantId]
      );
      try {
        const p7 = fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqId }),
        });
        await bLayer7.waitUntilBlockedAfterUsersLock();
        clock.setNow(resetSessExp);
        await bLayer7.release();
        expect((await p7).status).toBe(401);
        expect(
          (
            await env.pool.query<{ status: string }>(
              'SELECT "status" FROM "password_recovery_reset_grants" WHERE "id" = $1',
              [resetGrantId]
            )
          ).rows[0]?.status
        ).toBe('ACTIVE');
        expect(
          (await env.pool.query<{ status: string }>('SELECT "status" FROM "verifications" WHERE "id" = $1', [stalePrVerifId])).rows[0]?.status
        ).toBe('PENDING');
        expect(
          (
            await env.pool.query(
              'SELECT "id" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "event_type" = \'EMAIL_CHANGE_NOTICE_DISPATCH\'',
              [userId]
            )
          ).rows
        ).toHaveLength(0);
      } finally {
        await bLayer7.release();
      }

      // (d) Pre-expiry commit with Session B + Layer 5/6/7 artifacts: revokes L5, L6, L7, Session B (C1); preserves Session A; emits 'notification' BR-33 notice
      clock.setNow('2026-12-02T13:01:05.000Z');
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz WHERE "id" = $1',
        [loginA.sessionId, new Date('2026-12-02T13:05:00.000Z')]
      );
      const loginB = await loginAndGetSession(runtime.baseUrl, 'ec.layers@example.com', password);
      const wmBefore = Number(
        (await env.pool.query<{ last_seq: string }>('SELECT "last_seq" FROM "identity_revocation_watermarks"')).rows[0]
          ?.last_seq ?? 0
      );

      const commitOk = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: loginA.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqId }),
      });
      expect(commitOk.status).toBe(200);
      const commitParsed = CommitEmailChangeResponseSchema.parse(await commitOk.json());
      expect(commitParsed.completed).toBe(true);
      expect(commitParsed.newEmail).toBe('ec.layers.new@example.com');
      expect(commitParsed.currentSessionPreserved).toBe(true);
      expect(commitParsed.otherSessionsRevoked).toBe(true);

      expect(
        (await env.pool.query<{ status: string; revocation_reason: string }>('SELECT "status", "revocation_reason" FROM "verifications" WHERE "id" = $1', [staleEvVerifId]))
          .rows[0]
      ).toEqual({ status: 'REVOKED', revocation_reason: 'EMAIL_CHANGED' });
      expect(
        (await env.pool.query<{ status: string; revocation_reason: string }>('SELECT "status", "revocation_reason" FROM "verifications" WHERE "id" = $1', [stalePrVerifId]))
          .rows[0]
      ).toEqual({ status: 'REVOKED', revocation_reason: 'EMAIL_CHANGED' });
      expect(
        (
          await env.pool.query<{ status: string; revocation_reason: string }>(
            'SELECT "status", "revocation_reason" FROM "password_recovery_reset_grants" WHERE "id" = $1',
            [resetGrantId]
          )
        ).rows[0]
      ).toEqual({ status: 'REVOKED', revocation_reason: 'EMAIL_CHANGED' });
      expect(
        (await env.pool.query<{ status: string }>('SELECT "status" FROM "claim_check_payloads" WHERE "claim_id" = $1', [oldClaim.claim_id]))
          .rows[0]?.status
      ).toBe('REVOKED');
      expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [userId])).rows).toHaveLength(1);
      expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "id" = $1', [loginB.sessionId])).rows).toHaveLength(0);
      expect(
        (
          await env.pool.query<{ aggregate_type: string; event_type: string }>(
            'SELECT "aggregate_type", "event_type" FROM "outbox_events" WHERE "aggregate_id" = $1 ORDER BY "created_at" ASC, "event_type" DESC',
            [userId]
          )
        ).rows
      ).toEqual([
        { aggregate_type: 'notification', event_type: 'EMAIL_CHANGE_OTP_DISPATCH' },
        { aggregate_type: 'notification', event_type: 'EMAIL_CHANGE_OTP_DISPATCH' },
        { aggregate_type: 'notification', event_type: 'EMAIL_CHANGE_NOTICE_DISPATCH' },
      ]);
      const wmAfter = Number(
        (await env.pool.query<{ last_seq: string }>('SELECT "last_seq" FROM "identity_revocation_watermarks"')).rows[0]
          ?.last_seq ?? 0
      );
      expect(wmAfter).toBeGreaterThan(wmBefore);

      // (e) M3: SAVEPOINT sp_email_commit 23505 target email conflict cleanly cancels request under updated lock order
      const u2Id = await seedCustomerUser(env, { email: 'ec.m3.u2@example.com', name: 'M3 U2', password });
      const loginU2 = await loginAndGetSession(runtime.baseUrl, 'ec.m3.u2@example.com', password);
      const u2Init = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: loginU2.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'ec.m3.conflict@example.com' }),
          })
        ).json()
      );
      const u2Claims = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "status" = \'ACTIVE\'',
        [u2Init.request.requestId]
      );
      for (const side of ['OLD', 'NEW'] as const) {
        const claimRow = u2Claims.rows.find((c) => c.purpose === `EMAIL_CHANGE_${side}`)!;
        const otpCode = unsealClaimCheckPayload<{ otp: string }>({
          encryptionKeySecret: A04_CLAIM_ENC_KEY,
          claimId: claimRow.claim_id,
          purpose: `EMAIL_CHANGE_${side}`,
          ciphertext: claimRow.encrypted_payload,
        })!.otp;
        expect(
          (
            await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
              method: 'POST',
              headers: { Origin: WEB_ORIGIN, Cookie: loginU2.cookie, 'Content-Type': 'application/json' },
              body: JSON.stringify({ requestId: u2Init.request.requestId, side, otpCode }),
            })
          ).status
        ).toBe(200);
      }
      // Race winner takes target email before U2 commits
      await seedCustomerUser(env, { email: 'ec.m3.conflict@example.com', name: 'M3 Winner', password });
      const u2Commit = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: loginU2.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: u2Init.request.requestId }),
      });
      expect(u2Commit.status).toBe(409);
      expect((await u2Commit.json()) as { code: string }).toMatchObject({ code: 'EMAIL_CHANGE_TARGET_CONFLICT' });
      expect((await env.pool.query<{ email: string }>('SELECT "email" FROM "users" WHERE "id" = $1', [u2Id])).rows[0]?.email).toBe(
        'ec.m3.u2@example.com'
      );
      expect(
        (await env.pool.query<{ status: string }>('SELECT "status" FROM "email_change_requests" WHERE "id" = $1', [u2Init.request.requestId]))
          .rows[0]?.status
      ).toBe('CANCELLED');
    } finally {
      await runtime.close();
    }
  });

  it('PR-30-R04 email-change verify-otp: revalidates deadlines after Redis checkOtpFailBudgetAllowed delay & handles concurrent OLD||NEW', async () => {
    const { default: Redis } = await import('ioredis');
    const { loadIdentityConfig } = await import('../src/config.ts');
    const { createIdentityAuthService } = await import('../src/auth.ts');
    const { createRedisLoginLimiter } = await import('../src/login-limiter.ts');
    const { createRedisSecurityRateLimiter } = await import('../src/security-rate-limiter.ts');
    const { createEmailChangeHandlers } = await import('../src/email-change.ts');
    const { createIdentityHttpServer } = await import('../src/server.ts');

    const clock = createTestClock('2026-12-02T13:30:00.000Z');
    const config = loadIdentityConfig(buildRuntimeEnv(env, { IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true' }));
    const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
    const limiter = createRedisLoginLimiter({
      redis,
      hmacSecret: config.rateLimitHmacSecret,
      maxConcurrency: config.argon2MaxConcurrency,
    });
    const baseSecLimiter = createRedisSecurityRateLimiter({ redis, hmacSecret: config.rateLimitHmacSecret });

    let onBudgetCheck:
      | ((baseDecision: Awaited<ReturnType<typeof baseSecLimiter.checkOtpFailBudgetAllowed>>) => Promise<typeof baseDecision>)
      | undefined;

    const wrappedRateLimiter = {
      ...baseSecLimiter,
      async checkOtpFailBudgetAllowed(userId: string, atNow: Date) {
        const res = await baseSecLimiter.checkOtpFailBudgetAllowed(userId, atNow);
        if (onBudgetCheck) {
          return onBudgetCheck(res);
        }
        return res;
      },
    };

    const authService = createIdentityAuthService({ config, pool: env.pool, now: clock.now, limiter });
    const emailChange = createEmailChangeHandlers({
      config,
      pool: env.pool,
      rateLimiter: wrappedRateLimiter,
      now: clock.now,
    });
    const server = createIdentityHttpServer({
      config,
      handlers: {
        ...authService.handlers,
        emailChangeCurrent: emailChange.current,
        emailChangeInitiate: emailChange.initiate,
        emailChangeVerifyOtp: emailChange.verifyOtp,
        emailChangeCancel: emailChange.cancel,
        emailChangeCommit: emailChange.commit,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const password = 'RedisDelay#Pass2026';

    try {
      // (a) Session expires DURING checkOtpFailBudgetAllowed (allowed=true) -> 401, ZERO EXPIRED write & ZERO OTP consumption
      const u1 = await seedCustomerUser(env, { email: 'ec.delay1@example.com', name: 'EC Delay 1', password });
      const login1 = await loginAndGetSession(baseUrl, 'ec.delay1@example.com', password);
      const sessExp1 = new Date(clock.nowMs() + 30_000);
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz WHERE "id" = $1',
        [login1.sessionId, sessExp1]
      );
      const init1 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'ec.delay1.new@example.com' }),
          })
        ).json()
      );
      const claims1 = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "status" = \'ACTIVE\'',
        [init1.request.requestId]
      );
      const oldOtp1 = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: claims1.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!.claim_id,
        purpose: 'EMAIL_CHANGE_OLD',
        ciphertext: claims1.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!.encrypted_payload,
      })!.otp;

      onBudgetCheck = async (res) => {
        clock.setNow(sessExp1);
        return res;
      };
      const resDelaySess = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: init1.request.requestId, side: 'OLD', otpCode: oldOtp1 }),
      });
      expect(resDelaySess.status).toBe(401);
      expect(
        (await env.pool.query<{ status: string }>('SELECT "status" FROM "email_change_requests" WHERE "id" = $1', [init1.request.requestId]))
          .rows[0]?.status
      ).toBe('PENDING_VERIFICATION');
      expect(
        (await env.pool.query<{ status: string }>('SELECT "status" FROM "verifications" WHERE "user_id" = $1', [u1])).rows.every(
          (r) => r.status === 'PENDING'
        )
      ).toBe(true);

      // (b) Session expires DURING checkOtpFailBudgetAllowed EVEN WHEN budgetPre.allowed=false -> MUST return 401 BEFORE 429 audit write!
      clock.setNow('2026-12-02T13:30:10.000Z');
      onBudgetCheck = async () => {
        clock.setNow(sessExp1);
        return { allowed: false, status: 429, retryAfterSeconds: 60 };
      };
      const resDelayBudgetDeny = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: init1.request.requestId, side: 'OLD', otpCode: oldOtp1 }),
      });
      expect(resDelayBudgetDeny.status).toBe(401);
      expect(
        (
          await env.pool.query(
            'SELECT "id" FROM "audit_outbox_events" WHERE "target_user_id" = $1 AND "reason_code" = \'EMAIL_CHANGE_OTP_BUDGET_EXCEEDED\'',
            [u1]
          )
        ).rows
      ).toHaveLength(0);

      // (c) Request ecr.expires_at expires DURING checkOtpFailBudgetAllowed -> 410 & marks BOTH OLD/NEW verifications & claims EXPIRED
      clock.setNow('2026-12-02T13:30:15.000Z');
      const farSess = new Date('2026-12-02T15:00:00.000Z');
      await env.pool.query(
        'UPDATE "sessions" SET "expires_at" = $2::timestamptz, "idle_expires_at" = $2::timestamptz, "absolute_expires_at" = $2::timestamptz WHERE "id" = $1',
        [login1.sessionId, farSess]
      );
      const ecrExp1 = new Date(init1.request.expiresAt);
      onBudgetCheck = async (res) => {
        clock.setNow(ecrExp1);
        return res;
      };
      const resDelayEcrExp = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: init1.request.requestId, side: 'OLD', otpCode: oldOtp1 }),
      });
      expect(resDelayEcrExp.status).toBe(410);
      expect(
        (await env.pool.query<{ status: string }>('SELECT "status" FROM "email_change_requests" WHERE "id" = $1', [init1.request.requestId]))
          .rows[0]?.status
      ).toBe('EXPIRED');
      expect(
        (
          await env.pool.query<{ status: string }>(
            'SELECT "status" FROM "verifications" WHERE "user_id" = $1 AND "purpose" IN (\'EMAIL_CHANGE_OLD\', \'EMAIL_CHANGE_NEW\')',
            [u1]
          )
        ).rows.every((r) => r.status === 'EXPIRED')
      ).toBe(true);
      expect(
        (
          await env.pool.query<{ status: string; encrypted_payload: string | null }>(
            'SELECT "status", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1',
            [init1.request.requestId]
          )
        ).rows.every((r) => r.status === 'EXPIRED' && r.encrypted_payload === null)
      ).toBe(true);

      // (d) Target verif.expires_at expires DURING checkOtpFailBudgetAllowed (while session & ecr still valid) -> 400 EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED
      clock.setNow('2026-12-02T13:35:00.000Z');
      const init2 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'ec.delay2.new@example.com' }),
          })
        ).json()
      );
      const claims2 = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1 AND "status" = \'ACTIVE\'',
        [init2.request.requestId]
      );
      const oldOtp2 = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: claims2.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!.claim_id,
        purpose: 'EMAIL_CHANGE_OLD',
        ciphertext: claims2.rows.find((c) => c.purpose === 'EMAIL_CHANGE_OLD')!.encrypted_payload,
      })!.otp;
      const newOtp2 = unsealClaimCheckPayload<{ otp: string }>({
        encryptionKeySecret: A04_CLAIM_ENC_KEY,
        claimId: claims2.rows.find((c) => c.purpose === 'EMAIL_CHANGE_NEW')!.claim_id,
        purpose: 'EMAIL_CHANGE_NEW',
        ciphertext: claims2.rows.find((c) => c.purpose === 'EMAIL_CHANGE_NEW')!.encrypted_payload,
      })!.otp;

      const shorterVerifExp = new Date(clock.nowMs() + 60_000);
      await env.pool.query(
        'UPDATE "verifications" SET "expires_at" = $2::timestamptz WHERE "user_id" = $1 AND "purpose" = \'EMAIL_CHANGE_OLD\'',
        [u1, shorterVerifExp]
      );
      onBudgetCheck = async (res) => {
        clock.setNow(shorterVerifExp);
        return res;
      };
      const resDelayVerifExp = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: init2.request.requestId, side: 'OLD', otpCode: oldOtp2 }),
      });
      expect(resDelayVerifExp.status).toBe(400);
      expect((await resDelayVerifExp.json()) as { code: string }).toMatchObject({ code: 'EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED' });

      // (e) Concurrent OLD || NEW verify-otp resolves cleanly without deadlocks under ascending Layer 5/6 lock order
      clock.setNow('2026-12-02T13:35:10.000Z');
      await env.pool.query(
        'UPDATE "verifications" SET "expires_at" = $2::timestamptz WHERE "user_id" = $1 AND "purpose" = \'EMAIL_CHANGE_OLD\'',
        [u1, new Date(init2.request.expiresAt)]
      );
      onBudgetCheck = undefined;
      const [resOldParallel, resNewParallel] = await Promise.all([
        fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: init2.request.requestId, side: 'OLD', otpCode: oldOtp2 }),
        }),
        fetch(`${baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: login1.cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: init2.request.requestId, side: 'NEW', otpCode: newOtp2 }),
        }),
      ]);
      expect(resOldParallel.status).toBe(200);
      expect(resNewParallel.status).toBe(200);
      const ecrReady = await env.pool.query<{ old_verified_at: Date | null; new_verified_at: Date | null }>(
        'SELECT "old_verified_at", "new_verified_at" FROM "email_change_requests" WHERE "id" = $1',
        [init2.request.requestId]
      );
      expect(ecrReady.rows[0]?.old_verified_at).not.toBeNull();
      expect(ecrReady.rows[0]?.new_verified_at).not.toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    }
  });

  it('PR-30-R05 verify-mfa: enforces post-lock challenge expiry on 8b/8c locks, TOTP window expiry, and backup-code preservation', async () => {
    const clock = createTestClock('2026-12-02T14:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), clock.now);
    const mfaPass = 'MfaVerify#Pass2026';
    const base32Secret = 'JBSWY3DPEHPK3PXP';

    try {
      const setupMfaUser = async (email: string, backupCodeRaw: string) => {
        clock.setNow('2026-12-02T14:00:00.000Z');
        const userId = await seedCustomerUser(env, { email, name: 'MFA Boundary', password: mfaPass });
        await env.pool.query(
          'INSERT INTO "two_factors" ("id", "user_id", "secret_encrypted", "verified") VALUES ($1, $2, $3, true)',
          [generateUUIDv7(), userId, encryptMfaTotpSecret(base32Secret, runtime.config.betterAuthSecret)]
        );
        const backupId = generateUUIDv7();
        await env.pool.query(
          'INSERT INTO "two_factor_backup_codes" ("id", "user_id", "code_hmac", "used", "is_active") VALUES ($1, $2, $3, false, true)',
          [backupId, userId, hashMfaBackupCode(backupCodeRaw, runtime.config.rateLimitHmacSecret)]
        );
        const loginRes = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, 'User-Agent': 'CinoraR05/1.0', 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: email, password: mfaPass, rememberMe: false }),
        });
        expect(loginRes.status).toBe(200);
        const mfaCookie = cookiePair(extractCookieHeader(loginRes, `${MFA_RECOVERY_COOKIE_NAME}=`));
        const chall = SignInMfaChallengeResponseSchema.parse(await loginRes.json());
        return {
          userId,
          backupId,
          mfaCookie,
          challengeId: chall.challengeId,
          challengeExpiresAt: new Date(chall.challengeExpiresAt),
        };
      };

      // 1. Challenge expires at exact `expiresAt` and `expiresAt + 1ms` while waiting on 8b two_factor_challenges FOR UPDATE
      for (const [email, offsetMs] of [
        ['mfa.exact@example.com', 0],
        ['mfa.plus1@example.com', 1],
      ] as const) {
        const ctx = await setupMfaUser(email, 'CINORA-1111-AAAA');
        const blocker8b = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_challenges" WHERE "id" = $1 FOR UPDATE',
          [ctx.challengeId]
        );
        try {
          const targetMs = ctx.challengeExpiresAt.getTime() + offsetMs;
          const validTotpAtEnd = generateTotpCodeForBase32(base32Secret, targetMs);
          const verifyPromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: ctx.challengeId,
              method: 'TOTP',
              code: validTotpAtEnd,
            }),
          });
          await blocker8b.waitUntilBlockedAfterUsersLock();
          clock.setNow(targetMs);
          await blocker8b.release();
          const res = await verifyPromise;
          expect(res.status).toBe(401);
          expect(res.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(0);
        } finally {
          await blocker8b.release();
        }
      }

      // 2. TOTP code issued at T0 expires outside TOTP step window while waiting on 8b lock (even while challenge is still valid)
      {
        const ctx = await setupMfaUser('mfa.totpwin@example.com', 'CINORA-2222-BBBB');
        const staleTotp = generateTotpCodeForBase32(base32Secret, clock.nowMs());
        const blocker8b = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_challenges" WHERE "id" = $1 FOR UPDATE',
          [ctx.challengeId]
        );
        try {
          const resPromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: ctx.challengeId,
              method: 'TOTP',
              code: staleTotp,
            }),
          });
          await blocker8b.waitUntilBlockedAfterUsersLock();
          // Advance 95 seconds (3+ TOTP steps, still well inside 5m challenge lifetime!)
          clock.advanceSeconds(95);
          await blocker8b.release();
          const res = await resPromise;
          expect(res.status).toBe(401);
          expect(res.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(0);
        } finally {
          await blocker8b.release();
        }
      }

      // 3. Challenge valid after 8b, expires WHILE waiting for 8c `two_factor_backup_codes FOR UPDATE` -> backup code MUST remain unused!
      {
        const backupCode = 'CINORA-3333-CCCC';
        const ctx = await setupMfaUser('mfa.backup8c@example.com', backupCode);
        const blocker8c = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_backup_codes" WHERE "id" = $1 FOR UPDATE',
          [ctx.backupId]
        );
        try {
          const backupPromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: ctx.challengeId,
              method: 'BACKUP_CODE',
              code: backupCode,
            }),
          });
          await blocker8c.waitUntilBlockedAfterUsersLock();
          clock.setNow(ctx.challengeExpiresAt);
          await blocker8c.release();
          const res = await backupPromise;
          expect(res.status).toBe(401);
          expect(res.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(0);
          const bcState = await env.pool.query<{ used: boolean; used_at: Date | null }>(
            'SELECT "used", "used_at" FROM "two_factor_backup_codes" WHERE "id" = $1',
            [ctx.backupId]
          );
          expect(bcState.rows[0]).toEqual({ used: false, used_at: null });
        } finally {
          await blocker8c.release();
        }
      }

      // 4. Challenge-expiry-limited (expiresAt - 1ms) under 8b lock: recovery deadline MUST cap at ch.expires_at, NOT verifyAt + 90s!
      {
        const ctx = await setupMfaUser('mfa.minus1@example.com', 'CINORA-4444-DDDD');
        const blocker8b = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_challenges" WHERE "id" = $1 FOR UPDATE',
          [ctx.challengeId]
        );
        const verifyAtMs = ctx.challengeExpiresAt.getTime() - 1;
        const totpCode = generateTotpCodeForBase32(base32Secret, verifyAtMs);
        let originalSid = '';
        try {
          const okPromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: ctx.challengeId,
              method: 'TOTP',
              code: totpCode,
            }),
          });
          await blocker8b.waitUntilBlockedAfterUsersLock();
          clock.setNow(verifyAtMs);
          await blocker8b.release();
          const okRes = await okPromise;
          expect(okRes.status).toBe(200);
          const snap = AuthSnapshotSchema.parse(await okRes.json());
          originalSid = snap.session.id;

          const chDb = await env.pool.query<{ session_created_at: Date; recovery_expires_at: Date }>(
            'SELECT "session_created_at", "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
            [ctx.challengeId]
          );
          expect(chDb.rows[0]?.session_created_at.getTime()).toBe(verifyAtMs);
          expect(chDb.rows[0]?.recovery_expires_at.getTime()).toBe(ctx.challengeExpiresAt.getTime());
          expect(chDb.rows[0]!.recovery_expires_at.getTime()).toBeLessThan(verifyAtMs + 90_000);
          expect(new Date(snap.session.expiresAt).getTime()).toBe(verifyAtMs + STANDARD_IDLE_MS);
          expect(new Date(snap.session.absoluteExpiresAt).getTime()).toBe(verifyAtMs + STANDARD_ABSOLUTE_MS);
        } finally {
          await blocker8b.release();
        }

        // Exact inclusive challenge expiry boundary succeeds without extending recovery_expires_at
        clock.setNow(ctx.challengeExpiresAt);
        const recAtEdge = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(recAtEdge.status).toBe(200);
        expect(AuthSnapshotSchema.parse(await recAtEdge.json()).session.id).toBe(originalSid);
        const chAfterReplay = await env.pool.query<{ recovery_expires_at: Date }>(
          'SELECT "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
          [ctx.challengeId]
        );
        expect(chAfterReplay.rows[0]?.recovery_expires_at.getTime()).toBe(ctx.challengeExpiresAt.getTime());

        // Advancing past ch.expires_at (even 2ms after VERIFY, well under 90s!) under Layer 9 lock MUST reject RECOVER_SESSION
        const recLock = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE',
          [originalSid]
        );
        try {
          const recLatePromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
          });
          await recLock.waitUntilBlockedAfterUsersLock();
          clock.setNow(ctx.challengeExpiresAt.getTime() + 1);
          await recLock.release();
          const recLateRes = await recLatePromise;
          expect(recLateRes.status).toBe(401);
          expect(recLateRes.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(1);
        } finally {
          await recLock.release();
        }

        // And +60s after VERIFY also fails 401 when challenge had only 1ms remaining
        clock.setNow(verifyAtMs + 60_000);
        const recAt60s = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(recAt60s.status).toBe(401);
        expect(recAt60s.headers.getSetCookie()).toHaveLength(0);
        expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(1);
      }

      // 5. Challenge-expiry-limited (10s remaining < 90s): RECOVER_SESSION allowed up to ch.expires_at inclusive, replay never extends, rejects at +1ms
      {
        const ctx = await setupMfaUser('mfa.shortcap@example.com', 'CINORA-5555-EEEE');
        const verifyAtMs = ctx.challengeExpiresAt.getTime() - 10_000;
        clock.setNow(verifyAtMs);
        const verRes = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'VERIFY',
            challengeId: ctx.challengeId,
            method: 'TOTP',
            code: generateTotpCodeForBase32(base32Secret, verifyAtMs),
          }),
        });
        expect(verRes.status).toBe(200);
        const originalSid = AuthSnapshotSchema.parse(await verRes.json()).session.id;

        const chDb = await env.pool.query<{ session_created_at: Date; recovery_expires_at: Date }>(
          'SELECT "session_created_at", "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
          [ctx.challengeId]
        );
        expect(chDb.rows[0]?.session_created_at.getTime()).toBe(verifyAtMs);
        expect(chDb.rows[0]?.recovery_expires_at.getTime()).toBe(ctx.challengeExpiresAt.getTime());

        for (const okAtMs of [verifyAtMs + 5_000, ctx.challengeExpiresAt.getTime()]) {
          clock.setNow(okAtMs);
          const recOk = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
          });
          expect(recOk.status).toBe(200);
          expect(AuthSnapshotSchema.parse(await recOk.json()).session.id).toBe(originalSid);
          const chReplay = await env.pool.query<{ recovery_expires_at: Date }>(
            'SELECT "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
            [ctx.challengeId]
          );
          expect(chReplay.rows[0]?.recovery_expires_at.getTime()).toBe(ctx.challengeExpiresAt.getTime());
        }

        clock.setNow(ctx.challengeExpiresAt.getTime() + 1);
        const recPastChallenge = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(recPastChallenge.status).toBe(401);
        expect(recPastChallenge.headers.getSetCookie()).toHaveLength(0);
        expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(1);
      }

      // 6. 90s-limited regime (>90s remaining on challenge): capped at verifyAtMs + 90s, replay never extends, rejects at 90_001ms under Layer 9 lock
      {
        const ctx = await setupMfaUser('mfa.cap90s@example.com', 'CINORA-6666-FFFF');
        const blocker8b = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_challenges" WHERE "id" = $1 FOR UPDATE',
          [ctx.challengeId]
        );
        const verifyAtMs = ctx.challengeExpiresAt.getTime() - 295_000;
        let originalSid = '';
        try {
          const okPromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: ctx.challengeId,
              method: 'TOTP',
              code: generateTotpCodeForBase32(base32Secret, verifyAtMs),
            }),
          });
          await blocker8b.waitUntilBlockedAfterUsersLock();
          clock.setNow(verifyAtMs);
          await blocker8b.release();
          const okRes = await okPromise;
          expect(okRes.status).toBe(200);
          originalSid = AuthSnapshotSchema.parse(await okRes.json()).session.id;

          const chDb = await env.pool.query<{ session_created_at: Date; recovery_expires_at: Date }>(
            'SELECT "session_created_at", "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
            [ctx.challengeId]
          );
          expect(chDb.rows[0]?.session_created_at.getTime()).toBe(verifyAtMs);
          expect(chDb.rows[0]?.recovery_expires_at.getTime()).toBe(verifyAtMs + 90_000);
          expect(chDb.rows[0]!.recovery_expires_at.getTime()).toBeLessThan(ctx.challengeExpiresAt.getTime());
        } finally {
          await blocker8b.release();
        }

        // Replay at +60s and exact +90s inclusive succeeds without extending recovery_expires_at
        for (const recAtMs of [verifyAtMs + 60_000, verifyAtMs + 90_000]) {
          clock.setNow(recAtMs);
          const recOk = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
          });
          expect(recOk.status).toBe(200);
          expect(AuthSnapshotSchema.parse(await recOk.json()).session.id).toBe(originalSid);
          const chReplay = await env.pool.query<{ recovery_expires_at: Date }>(
            'SELECT "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
            [ctx.challengeId]
          );
          expect(chReplay.rows[0]?.recovery_expires_at.getTime()).toBe(verifyAtMs + 90_000);
        }

        // Under Layer 9 contention at verifyAtMs + 90_001ms (minutes before challengeExpiresAt!) rejects 401 with zero cookies & sessions
        const recLock = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "sessions" WHERE "id" = $1 FOR UPDATE',
          [originalSid]
        );
        try {
          const recLatePromise = fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraR05/1.0',
              Cookie: ctx.mfaCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
          });
          await recLock.waitUntilBlockedAfterUsersLock();
          clock.setNow(verifyAtMs + 90_001);
          await recLock.release();
          const recLateRes = await recLatePromise;
          expect(recLateRes.status).toBe(401);
          expect(recLateRes.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [ctx.userId])).rows).toHaveLength(1);
        } finally {
          await recLock.release();
        }
      }

      // 7. Backup code VERIFY single-use + challenge-capped recovery, plus proof/client binding & credential/epoch checks on RECOVER_SESSION
      {
        const backupCode = 'CINORA-7777-GGGG';
        const ctx = await setupMfaUser('mfa.backuprec@example.com', backupCode);
        const verifyAtMs = ctx.challengeExpiresAt.getTime() - 20_000;
        clock.setNow(verifyAtMs);
        const backupOk = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'VERIFY',
            challengeId: ctx.challengeId,
            method: 'BACKUP_CODE',
            code: backupCode,
          }),
        });
        expect(backupOk.status).toBe(200);
        const originalSid = AuthSnapshotSchema.parse(await backupOk.json()).session.id;

        const usedRow = await env.pool.query<{ used: boolean }>(
          'SELECT "used" FROM "two_factor_backup_codes" WHERE "id" = $1',
          [ctx.backupId]
        );
        expect(usedRow.rows[0]?.used).toBe(true);
        const chDb = await env.pool.query<{ recovery_expires_at: Date }>(
          'SELECT "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
          [ctx.challengeId]
        );
        expect(chDb.rows[0]?.recovery_expires_at.getTime()).toBe(ctx.challengeExpiresAt.getTime());

        // Client-binding (User-Agent) and proof cookie mismatch MUST reject RECOVER_SESSION inside valid window
        clock.setNow(verifyAtMs + 5_000);
        const wrongUa = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'DifferentBrowser/9.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(wrongUa.status).toBe(401);
        expect(wrongUa.headers.getSetCookie()).toHaveLength(0);

        const wrongProof = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: `${MFA_RECOVERY_COOKIE_NAME}=invalid-proof-token`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(wrongProof.status).toBe(401);
        expect(wrongProof.headers.getSetCookie()).toHaveLength(0);

        // Matching proof/client succeeds with exact SID
        const validRec = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(validRec.status).toBe(200);
        expect(AuthSnapshotSchema.parse(await validRec.json()).session.id).toBe(originalSid);

        // Credential version / session epoch bump rejects RECOVER_SESSION even while recovery_expires_at has not elapsed
        await env.pool.query(
          'UPDATE "users" SET "credential_version" = "credential_version" + 1, "session_epoch" = "session_epoch" + 1 WHERE "id" = $1',
          [ctx.userId]
        );
        const bumpedRec = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: ctx.mfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'RECOVER_SESSION', challengeId: ctx.challengeId }),
        });
        expect(bumpedRec.status).toBe(401);
        expect(bumpedRec.headers.getSetCookie()).toHaveLength(0);
      }

      {
        const ctx = (
          await env.pool.query<{ id: string }>('SELECT "id" AS "userId" FROM "users" WHERE "email" = $1', [
            'mfa.minus1@example.com',
          ])
        ).rows[0]! as unknown as { userId: string };

        // Password change / credential bump rejects stale pending MFA challenge with zero sessions & zero cookies
        clock.setNow('2026-12-02T14:20:00.000Z');
        const mfaLoginStale = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, 'User-Agent': 'CinoraR05/1.0', 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: 'mfa.minus1@example.com', password: mfaPass, rememberMe: false }),
        });
        expect(mfaLoginStale.status).toBe(200);
        const staleMfaCookie = cookiePair(extractCookieHeader(mfaLoginStale, `${MFA_RECOVERY_COOKIE_NAME}=`));
        const staleChall = SignInMfaChallengeResponseSchema.parse(await mfaLoginStale.json());

        await env.pool.query(
          'UPDATE "users" SET "credential_version" = "credential_version" + 1, "session_epoch" = "session_epoch" + 1 WHERE "id" = $1',
          [ctx.userId]
        );
        const staleVerifyRes = await fetch(`${runtime.baseUrl}/api/auth/verify-mfa`, {
          method: 'POST',
          headers: {
            Origin: WEB_ORIGIN,
            'User-Agent': 'CinoraR05/1.0',
            Cookie: staleMfaCookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'VERIFY',
            challengeId: staleChall.challengeId,
            method: 'TOTP',
            code: generateTotpCodeForBase32(base32Secret, clock.nowMs()),
          }),
        });
        expect(staleVerifyRes.status).toBe(401);
        expect(staleVerifyRes.headers.getSetCookie()).toHaveLength(0);
      }

      // 5. Real PostgreSQL clock_timestamp() contention (no injected clock) rejects expired challenge
      const realRuntime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env));
      try {
        const uidReal = await seedCustomerUser(env, { email: 'mfa.real@example.com', name: 'MFA Real', password: mfaPass });
        await env.pool.query(
          'INSERT INTO "two_factors" ("id", "user_id", "secret_encrypted", "verified") VALUES ($1, $2, $3, true)',
          [generateUUIDv7(), uidReal, encryptMfaTotpSecret(base32Secret, realRuntime.config.betterAuthSecret)]
        );
        const loginReal = await fetch(`${realRuntime.baseUrl}/api/auth/sign-in/identifier`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, 'User-Agent': 'CinoraReal/1.0', 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: 'mfa.real@example.com', password: mfaPass, rememberMe: false }),
        });
        const realCookie = cookiePair(extractCookieHeader(loginReal, `${MFA_RECOVERY_COOKIE_NAME}=`));
        const realChall = SignInMfaChallengeResponseSchema.parse(await loginReal.json());
        await env.pool.query(
          'UPDATE "two_factor_challenges" SET "expires_at" = clock_timestamp() + interval \'250 milliseconds\' WHERE "id" = $1',
          [realChall.challengeId]
        );
        const realBlocker = await startRowLockBlocker(
          env.pool,
          'SELECT "id" FROM "two_factor_challenges" WHERE "id" = $1 FOR UPDATE',
          [realChall.challengeId]
        );
        try {
          const reqPromise = fetch(`${realRuntime.baseUrl}/api/auth/verify-mfa`, {
            method: 'POST',
            headers: {
              Origin: WEB_ORIGIN,
              'User-Agent': 'CinoraReal/1.0',
              Cookie: realCookie,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              action: 'VERIFY',
              challengeId: realChall.challengeId,
              method: 'TOTP',
              code: generateTotpCodeForBase32(base32Secret, Date.now()),
            }),
          });
          await realBlocker.waitUntilBlockedAfterUsersLock();
          await new Promise((r) => setTimeout(r, 380));
          await realBlocker.release();
          const res = await reqPromise;
          expect(res.status).toBe(401);
          expect(res.headers.getSetCookie()).toHaveLength(0);
          expect((await env.pool.query('SELECT "id" FROM "sessions" WHERE "user_id" = $1', [uidReal])).rows).toHaveLength(0);
        } finally {
          await realBlocker.release();
        }
      } finally {
        await realRuntime.close();
      }
    } finally {
      await runtime.close();
    }
  });
});
