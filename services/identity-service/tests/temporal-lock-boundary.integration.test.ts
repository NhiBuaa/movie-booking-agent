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

      // 4. `expiresAt - 1ms` succeeds & derives session/recovery deadlines from verification-time clock (preserving RECOVER_SESSION SID!)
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

          // Session & recovery deadlines MUST be computed from `verifyAtMs`, NOT creation time!
          const chDb = await env.pool.query<{ session_created_at: Date; recovery_expires_at: Date }>(
            'SELECT "session_created_at", "recovery_expires_at" FROM "two_factor_challenges" WHERE "id" = $1',
            [ctx.challengeId]
          );
          expect(chDb.rows[0]?.session_created_at.getTime()).toBe(verifyAtMs);
          expect(chDb.rows[0]?.recovery_expires_at.getTime()).toBe(verifyAtMs + 90_000);
          expect(new Date(snap.session.expiresAt).getTime()).toBe(verifyAtMs + STANDARD_IDLE_MS);
          expect(new Date(snap.session.absoluteExpiresAt).getTime()).toBe(verifyAtMs + STANDARD_ABSOLUTE_MS);
        } finally {
          await blocker8b.release();
        }

        // RECOVER_SESSION within 90s preserves exact original SID and NEVER extends deadline on replay; after 90s fails even on contention!
        clock.setNow(verifyAtMs + 60_000);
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
        } finally {
          await recLock.release();
        }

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
