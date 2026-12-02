import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CustomerProfileViewSchema,
  ProfileConflictErrorResponseSchema,
  UpdateCustomerProfileResponseSchema,
} from '@platform/contracts';
import { loadIdentityConfig } from '../src/config.ts';
import { hashNewCustomerPassword } from '../src/password-hash.ts';
import { readSingleSqlCustomerProfileByToken } from '../src/profile-account.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../src/runtime.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

function extractCookieValue(res: Response, cookiePrefix = 'better-auth.session_token='): string {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of cookies) {
    const idx = c.indexOf(cookiePrefix);
    if (idx >= 0) {
      return c.split(';')[0]!.trim();
    }
  }
  throw new Error(`Missing Set-Cookie starting with ${cookiePrefix}`);
}

async function createSeededUser(
  env: IsolatedIdentityEnv,
  input: {
    email: string;
    name: string;
    password: string;
    phoneNumber?: string | null;
    status?: 'ACTIVE' | 'PENDING_CLOSURE';
    dateOfBirth?: string | null;
    gender?: 'MALE' | 'FEMALE' | 'OTHER' | null;
  }
) {
  const userId = generateUUIDv7();
  const hash = await hashNewCustomerPassword(input.password);
  await env.pool.query(
    `INSERT INTO "users" ("id", "name", "email", "email_verified", "phone_number", "status", "date_of_birth", "gender")
     VALUES ($1, $2, $3, true, $4, $5, $6::date, $7)`,
    [
      userId,
      input.name,
      input.email.toLowerCase(),
      input.phoneNumber ?? null,
      input.status ?? 'ACTIVE',
      input.dateOfBirth ?? null,
      input.gender ?? null,
    ]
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

describe('T015 Identity GET & PATCH /api/v1/identity/profile (K1 / M1 / SP-05 / SP-06 / Q3 / AUD-03)', () => {
  let env: IsolatedIdentityEnv;
  let fixedNow: Date;
  let runtime: StartedIdentityRuntime;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment();
    // 2026-12-01T17:30:00Z = 2026-12-02 00:30+07:00 in Asia/Ho_Chi_Minh
    fixedNow = new Date('2026-12-01T17:30:00.000Z');
    runtime = await startConfiguredIdentityRuntime(
      {
        NODE_ENV: 'test',
        IDENTITY_TEST_MODE: 'true',
        IDENTITY_BIND_HOST: '127.0.0.1',
        IDENTITY_PORT: '0',
        IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
        IDENTITY_DATABASE_URL: env.databaseUrl,
        IDENTITY_REDIS_URL: env.redisUrl,
        BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
        IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
        IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      },
      () => fixedNow
    );
  });

  afterAll(async () => {
    if (runtime) await runtime.close();
    if (env) await env.cleanup();
  });

  beforeEach(async () => {
    await env.resetDb();
    fixedNow = new Date('2026-12-01T17:30:00.000Z');
  });

  async function signInAndGetCookie(email: string, password: string): Promise<string> {
    const res = await fetch(`${runtime.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, rememberMe: false }),
    });
    expect(res.status).toBe(200);
    return extractCookieValue(res);
  }

  it('reads authoritative profile in single SQL (observedAt + emailChangeRevision) and updates fields with SP-05/SP-06/M1', async () => {
    const password = 'ValidPassword#2026_Strong';
    const uid = await createSeededUser(env, {
      email: 'alice@example.com',
      name: 'Alice Nguyen',
      password,
      phoneNumber: '+84912345678',
    });
    await createSeededUser(env, {
      email: 'other@example.com',
      name: 'Other User',
      password,
      phoneNumber: '+84987654321',
    });

    const cookie = await signInAndGetCookie('alice@example.com', password);

    // 1. Single SQL query check via pool query spy
    let sqlCallCount = 0;
    const origQuery = env.pool.query.bind(env.pool);
    const spiedPool = {
      query: ((...args: unknown[]) => {
        sqlCallCount += 1;
        return (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as typeof env.pool.query,
    };
    const tokenRes = await origQuery<{ token: string }>('SELECT "token" FROM "sessions" WHERE "user_id" = $1', [uid]);
    const singleSqlView = await readSingleSqlCustomerProfileByToken(spiedPool, tokenRes.rows[0]!.token, fixedNow);
    expect(sqlCallCount).toBe(1);
    expect(singleSqlView?.observedAt).toBe(fixedNow.toISOString());
    expect(singleSqlView?.emailChangeRevision).toBe(0);

    // 2. GET /api/v1/identity/profile
    const getRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      headers: { Cookie: cookie },
    });
    expect(getRes.status).toBe(200);
    const initialProfile = CustomerProfileViewSchema.parse(await getRes.json());
    expect(initialProfile.phoneNumber).toBe('+84912345678');
    expect(initialProfile.version).toBe(1);

    // 3. Invalid phone "abc" rejected 400 PROFILE_PHONE_INVALID, NOT coerced to null
    const badPhoneRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Nguyen',
        phoneNumber: 'abc',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      }),
    });
    expect(badPhoneRes.status).toBe(400);
    expect(((await badPhoneRes.json()) as { code: string }).code).toBe('PROFILE_PHONE_INVALID');

    // 4. Trimmed empty name rejected 400 PROFILE_NAME_INVALID
    const badNameRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '   ',
        phoneNumber: '+84912345678',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      }),
    });
    expect(badNameRes.status).toBe(400);
    expect(((await badNameRes.json()) as { code: string }).code).toBe('PROFILE_NAME_INVALID');

    // 5. Same canonical phone `0912345678` vs `+84912345678` WITHOUT currentPassword + SP-06 historical leap date `1896-02-29` & historical `0050-02-28` -> OK!
    const patchNoPwdRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Updated',
        phoneNumber: '0912345678',
        dateOfBirth: '1896-02-29',
        gender: 'FEMALE',
        expectedVersion: 1,
      }),
    });
    expect(patchNoPwdRes.status).toBe(200);
    const updated1 = UpdateCustomerProfileResponseSchema.parse(await patchNoPwdRes.json());
    expect(updated1.phoneNumberChanged).toBe(false);
    expect(updated1.profile.version).toBe(2);
    expect(updated1.profile.dateOfBirth).toBe('1896-02-29');

    // 6. Test SP-06 VN midnight today `2026-12-02` ok, tomorrow `2026-12-03` rejected, `1900-02-29` invalid, `0050-02-28` ok
    const futureDob = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Updated',
        phoneNumber: '+84912345678',
        dateOfBirth: '2026-12-03',
        gender: 'FEMALE',
        expectedVersion: 2,
      }),
    });
    expect(futureDob.status).toBe(400);
    expect(((await futureDob.json()) as { code: string }).code).toBe('PROFILE_DOB_IN_FUTURE');

    const nonLeap1900 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Updated',
        phoneNumber: '+84912345678',
        dateOfBirth: '1900-02-29',
        gender: 'FEMALE',
        expectedVersion: 2,
      }),
    });
    expect(nonLeap1900.status).toBe(400);
    expect(((await nonLeap1900.json()) as { code: string }).code).toBe('PROFILE_DOB_INVALID');

    const vnTodayOk = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice VN',
        phoneNumber: '+84912345678',
        dateOfBirth: '0050-02-28',
        gender: null,
        expectedVersion: 2,
      }),
    });
    expect(vnTodayOk.status).toBe(200);
    expect((await vnTodayOk.json() as { profile: { version: number; dateOfBirth: string } }).profile.version).toBe(3);

    // 7. Stale expectedVersion -> 409 PROFILE_CONFLICT with latestProfile
    const staleRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Stale Name',
        phoneNumber: '+84912345678',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      }),
    });
    expect(staleRes.status).toBe(409);
    const conflict = ProfileConflictErrorResponseSchema.parse(await staleRes.json());
    expect(conflict.error.latestProfile.version).toBe(3);

    // 8. Phone collision -> 409 PROFILE_PHONE_UNAVAILABLE (needs currentPassword first!)
    const phoneTakenRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice VN',
        phoneNumber: '0987654321',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 3,
        currentPassword: password,
      }),
    });
    expect(phoneTakenRes.status).toBe(409);
    expect(((await phoneTakenRes.json()) as { code: string }).code).toBe('PROFILE_PHONE_UNAVAILABLE');

    // 9. Explicitly clearing phone (null) requires currentPassword, removes A-03 phone login, and writes AUD-03
    const clearWithoutPwd = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice VN',
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        expectedVersion: 3,
      }),
    });
    expect(clearWithoutPwd.status).toBe(400);
    expect(((await clearWithoutPwd.json()) as { code: string }).code).toBe('CURRENT_PASSWORD_REQUIRED');

    const clearWithPwd = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice VN',
        phoneNumber: null,
        dateOfBirth: '2026-12-02',
        gender: null,
        expectedVersion: 3,
        currentPassword: password,
      }),
    });
    expect(clearWithPwd.status).toBe(200);
    const cleared = UpdateCustomerProfileResponseSchema.parse(await clearWithPwd.json());
    expect(cleared.phoneNumberChanged).toBe(true);
    expect(cleared.profile.phoneNumber).toBeNull();
    expect(cleared.profile.dateOfBirth).toBe('2026-12-02');

    // A-03 sign-in with removed phone must fail cleanly
    const signInByRemovedPhone = await fetch(`${runtime.baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '+84912345678', password, rememberMe: false }),
    });
    expect(signInByRemovedPhone.status).toBe(401);

    // Check AUD-03 rows exist
    const audits = await env.pool.query<{ action: string; outcome: string }>(
      'SELECT "action", "outcome" FROM "audit_outbox_events" WHERE "target_user_id" = $1',
      [uid]
    );
    expect(audits.rows.filter((a) => a.action === 'CUSTOMER_PROFILE_UPDATED' && a.outcome === 'SUCCESS')).toHaveLength(3);
  });

  it('enforces 5/15m reauth rate limit without setting LOCKED, Q3=A PENDING_CLOSURE read-only, and HIGH-3 logout race', async () => {
    const password = 'ValidPassword#2026_Strong';
    const uidActive = await createSeededUser(env, {
      email: 'reauth@example.com',
      name: 'Reauth User',
      password,
      phoneNumber: null,
      status: 'ACTIVE',
    });
    await createSeededUser(env, {
      email: 'closing@example.com',
      name: 'Closing User',
      password,
      status: 'PENDING_CLOSURE',
    });

    const cookieActive = await signInAndGetCookie('reauth@example.com', password);
    const cookieClosing = await signInAndGetCookie('closing@example.com', password);

    // PENDING_CLOSURE: GET 200 OK, PATCH 403 ACCOUNT_READ_ONLY (Q3 = A)
    const getClosing = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      headers: { Cookie: cookieClosing },
    });
    expect(getClosing.status).toBe(200);
    const patchClosing = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieClosing, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Denied Change',
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
      }),
    });
    expect(patchClosing.status).toBe(403);
    expect(((await patchClosing.json()) as { code: string }).code).toBe('ACCOUNT_READ_ONLY');

    // 5 failed reauth attempts -> 401 INVALID_CURRENT_PASSWORD, then immediate 6th (even with right password) -> 429 REAUTH_RATE_LIMITED, account remains ACTIVE (never LOCKED!)
    for (let i = 1; i <= 5; i++) {
      const res = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
        method: 'PATCH',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieActive, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Reauth User',
          phoneNumber: '+84911223344',
          dateOfBirth: null,
          gender: null,
          expectedVersion: 1,
          currentPassword: 'wrong-password-123456',
        }),
      });
      expect(res.status, `attempt ${i}`).toBe(401);
    }

    const throttledRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieActive, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Reauth User',
        phoneNumber: '+84911223344',
        dateOfBirth: null,
        gender: null,
        expectedVersion: 1,
        currentPassword: password,
      }),
    });
    expect(throttledRes.status).toBe(429);
    expect(((await throttledRes.json()) as { code: string }).code).toBe('REAUTH_RATE_LIMITED');
    expect(Number(throttledRes.headers.get('retry-after') ?? '0')).toBeGreaterThan(0);

    const userStatusAfter = await env.pool.query<{ status: string }>('SELECT "status" FROM "users" WHERE "id" = $1', [
      uidActive,
    ]);
    expect(userStatusAfter.rows[0]?.status).toBe('ACTIVE');

    // Race order 1 & 2 (HIGH-3): concurrent logout vs PATCH + post-logout PATCH never mutate user or succeed when session is gone
    const [concurrentLogout, concurrentPatch] = await Promise.all([
      fetch(`${runtime.baseUrl}/api/auth/logout-current`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieActive, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
        method: 'PATCH',
        headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieActive, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Concurrent Race Name',
          phoneNumber: null,
          dateOfBirth: null,
          gender: null,
          expectedVersion: 1,
        }),
      }),
    ]);
    expect(concurrentLogout.status).toBe(200);
    expect([200, 401]).toContain(concurrentPatch.status);

    const patchAfterLogout = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:3000', Cookie: cookieActive, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Should Fail',
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        expectedVersion: concurrentPatch.status === 200 ? 2 : 1,
      }),
    });
    expect(patchAfterLogout.status).toBe(401);
  });
});
