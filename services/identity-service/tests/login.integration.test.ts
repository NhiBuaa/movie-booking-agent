import { AuthSnapshotSchema } from '@platform/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig } from '../src/config.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { TEST_ACCOUNT_FIXTURES } from './fixtures/accounts.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';

describe('T012 Login, session creation, account state, and 007 compat integration', () => {
  let env: IsolatedIdentityEnv;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const clock = createTestClock('2026-11-29T07:00:00.000Z');

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    const config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
    });

    const service = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
    });

    const server = createIdentityHttpServer({
      config,
      handlers: service.handlers,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    clock.setNow('2026-11-29T07:00:00.000Z');
    await env.resetDb();
    await seedIdentityFixtures(env.databaseUrl);
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    if (env) await env.cleanup();
  });

  it('signs in ACTIVE verified, ACTIVE unverified, and PENDING_CLOSURE users with correct DB mode/deadlines and cookie attributes', async () => {
    const verified = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: `  ${verified.email.toUpperCase()} `,
        password: verified.testSecretInput,
        rememberMe: false,
      }),
    });
    expect(loginRes.status).toBe(200);
    const setCookies = loginRes.headers.getSetCookie();
    const sessionCookieHeader = setCookies.find((c) => c.includes('better-auth.session_token='));
    expect(sessionCookieHeader).toBeDefined();
    expect(sessionCookieHeader).toContain('HttpOnly');
    expect(sessionCookieHeader).not.toMatch(/Max-Age=/i);

    const body = (await loginRes.json()) as Record<string, unknown>;
    expect('token' in body).toBe(false);
    expect('role' in (body.user as Record<string, unknown>)).toBe(false);
    const parsed = AuthSnapshotSchema.parse(body);
    expect(parsed.user.id).toBe(verified.userId);
    expect(parsed.user.emailVerified).toBe(true);
    expect(parsed.user.accountStatus).toBe('ACTIVE');
    expect(parsed.session.mode).toBe('STANDARD');

    // Verify PostgreSQL persisted exact deadlines without null/missing policy metadata
    const dbRow = await env.pool.query<{
      mode: string;
      expires_at: Date;
      absolute_expires_at: Date;
      idle_expires_at: Date;
      last_activity_at: Date;
    }>(
      'SELECT mode, expires_at, absolute_expires_at, idle_expires_at, last_activity_at FROM "sessions" WHERE id = $1',
      [parsed.session.id]
    );
    expect(dbRow.rowCount).toBe(1);
    expect(dbRow.rows[0]!.mode).toBe('STANDARD');
    expect(dbRow.rows[0]!.idle_expires_at.getTime() - dbRow.rows[0]!.last_activity_at.getTime()).toBe(30 * 60_000);
    expect(dbRow.rows[0]!.absolute_expires_at.getTime() - dbRow.rows[0]!.last_activity_at.getTime()).toBe(12 * 3_600_000);

    // Verified unverified email & PENDING_CLOSURE login with REMEMBERED mode
    const unverified = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeUnverified')!;
    const unvRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: unverified.email,
        password: unverified.testSecretInput,
        rememberMe: true,
      }),
    });
    expect(unvRes.status).toBe(200);
    const unvCookies = unvRes.headers.getSetCookie().find((c) => c.includes('better-auth.session_token='));
    expect(unvCookies).toMatch(/Max-Age=/i);
    const unvSnap = AuthSnapshotSchema.parse(await unvRes.json());
    expect(unvSnap.user.emailVerified).toBe(false);
    expect(unvSnap.session.mode).toBe('REMEMBERED');

    // Ensure DB email_verified was NOT auto-flipped
    const checkUnverifiedDb = await env.pool.query<{ email_verified: boolean }>(
      'SELECT email_verified FROM "users" WHERE id = $1',
      [unverified.userId]
    );
    expect(checkUnverifiedDb.rows[0]?.email_verified).toBe(false);

    // PENDING_CLOSURE allowed to login and read session
    const pending = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'pendingClosure')!;
    const pendRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: pending.email, password: pending.testSecretInput, rememberMe: false }),
    });
    expect(pendRes.status).toBe(200);
    const pendSnap = AuthSnapshotSchema.parse(await pendRes.json());
    expect(pendSnap.user.accountStatus).toBe('PENDING_CLOSURE');
  });

  it('signs in 007-registered account (bare Argon2id + default ACTIVE + user_role_assignments) with NFD and NFC and signs in legacy without rehashing', async () => {
    const reg007 = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'registered007Compatible')!;
    const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: reg007.email,
        password: reg007.testSecretInput!.normalize('NFD'),
        rememberMe: false,
      }),
    });
    expect(res.status).toBe(200);
    const snap = AuthSnapshotSchema.parse(await res.json());
    expect(snap.user.id).toBe(reg007.userId);
    expect(snap.user.accountStatus).toBe('ACTIVE');

    // Legacy user signs in and stored hash remains untouched (no silent rehash)
    const legacy = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'legacyWeakValid')!;
    const beforeHash = await env.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM "accounts" WHERE user_id = $1',
      [legacy.userId]
    );
    const legRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: legacy.email,
        password: 'Cinema99A',
        rememberMe: false,
      }),
    });
    expect(legRes.status).toBe(200);
    const afterHash = await env.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM "accounts" WHERE user_id = $1',
      [legacy.userId]
    );
    expect(afterHash.rows[0]?.password_hash).toBe(beforeHash.rows[0]?.password_hash);
  });

  it('returns indistinguishable 401 INVALID_CREDENTIALS without creating DB sessions for wrong password, missing user, LOCKED, DELETED, compromised, or unknown hash', async () => {
    const locked = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'lockedAccount')!;
    const deleted = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'deletedAccount')!;
    const compromised = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'compromisedActive')!;
    const unknownFmt = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'unknownLegacyFormat')!;
    const active = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;

    const cases = [
      { email: active.email, password: 'wrong-password-123456' },
      { email: 'nonexistent.user@test.cinora.local', password: 'wrong-password-123456' },
      { email: locked.email, password: locked.testSecretInput! },
      { email: deleted.email, password: deleted.testSecretInput! },
      { email: compromised.email, password: compromised.testSecretInput! },
      { email: unknownFmt.email, password: 'anything-here-12345' },
    ];

    const responses: Array<{ status: number; code: string; message: string }> = [];
    for (const c of cases) {
      const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: c.email, password: c.password, rememberMe: false }),
      });
      const json = (await res.json()) as { code: string; message: string };
      responses.push({ status: res.status, code: json.code, message: json.message });
    }

    for (const r of responses) {
      expect(r.status).toBe(401);
      expect(r.code).toBe('INVALID_CREDENTIALS');
      expect(r.message).toBe(responses[0]!.message);
    }

    const sessionsCount = await env.pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM "sessions"');
    expect(sessionsCount.rows[0]?.count).toBe('0');

    // Empty / phone / unknown extra fields return 400 BAD_REQUEST
    for (const badBody of [
      { email: '0901234567', password: 'correct horse battery staple', rememberMe: false },
      { email: active.email, password: '', rememberMe: false },
      { email: active.email, password: active.testSecretInput, rememberMe: false, role: 'ORGANIZER_ADMIN' },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }
  });

  it('supports native x-client-origin token/cookie flow while rejecting DB outage with 503 AUTH_UNAVAILABLE (never 401 or null)', async () => {
    const verified = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const nativeRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'x-client-origin': 'cinora://app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: verified.email,
        password: verified.testSecretInput,
        rememberMe: false,
      }),
    });
    expect(nativeRes.status).toBe(200);
    const nativeJson = (await nativeRes.json()) as { token?: string; user: { id: string } };
    expect(typeof nativeJson.token).toBe('string');
    expect(nativeJson.user.id).toBe(verified.userId);

    // Authoritative GET /api/auth/get-session checks signed cookie directly against DB
    const setCookiePair = nativeRes.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const sessionRes = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: setCookiePair },
    });
    expect(sessionRes.status).toBe(200);
    const sessionSnap = AuthSnapshotSchema.parse(await sessionRes.json());
    expect(sessionSnap.user.id).toBe(verified.userId);

    // Closed pool simulates PostgreSQL outage -> MUST return 503 AUTH_UNAVAILABLE, NEVER null or 401
    const brokenPool = {
      query: async () => {
        throw new Error('ECONNREFUSED simulated PG outage');
      },
    } as unknown as import('pg').Pool;
    const outageConfig = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
    });
    const outageService = createIdentityAuthService({ config: outageConfig, pool: brokenPool });
    const outageServer = createIdentityHttpServer({ config: outageConfig, handlers: outageService.handlers });
    await new Promise<void>((resolve) => outageServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = outageServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected address');
    const outageUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const outageGet = await fetch(`${outageUrl}/api/auth/get-session`, {
        headers: { Cookie: setCookiePair },
      });
      expect(outageGet.status).toBe(503);
      expect(((await outageGet.json()) as { code: string }).code).toBe('AUTH_UNAVAILABLE');

      const outageSignIn = await fetch(`${outageUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: verified.email, password: verified.testSecretInput, rememberMe: false }),
      });
      expect(outageSignIn.status).toBe(503);
      expect(((await outageSignIn.json()) as { code: string }).code).toBe('AUTH_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve, reject) => outageServer.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('signs in via /api/auth/sign-in/identifier using email or Vietnamese phone (0... and +84...) with identical 401 anti-enumeration', async () => {
    const active = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const reg007 = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'registered007Compatible')!;
    const locked = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'lockedAccount')!;
    const compromised = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'compromisedActive')!;

    // 1. Login with domestic `0...` and spaces -> matches `+84912345678`
    const phoneDomesticRes = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: ' 0912 345 678 ',
        password: active.testSecretInput,
        rememberMe: false,
      }),
    });
    expect(phoneDomesticRes.status).toBe(200);
    const snap1 = AuthSnapshotSchema.parse(await phoneDomesticRes.json());
    expect(snap1.user.id).toBe(active.userId);
    expect(snap1.user.email).toBe(active.email);

    // 2. Login with E.164 `+84...` for 007 account
    const phoneE164Res = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: reg007.phoneNumber,
        password: reg007.testSecretInput!.normalize('NFD'),
        rememberMe: true,
      }),
    });
    expect(phoneE164Res.status).toBe(200);
    const snap2 = AuthSnapshotSchema.parse(await phoneE164Res.json());
    expect(snap2.user.id).toBe(reg007.userId);
    expect(snap2.session.mode).toBe('REMEMBERED');

    // 3. Login via email on `/api/auth/sign-in/identifier`
    const emailRes = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: ` ${active.email.toUpperCase()} `,
        password: active.testSecretInput,
        rememberMe: false,
      }),
    });
    expect(emailRes.status).toBe(200);

    // 4. Anti-enumeration parity across missing phone, wrong password for existing phone, locked phone, compromised phone
    const invalidPhoneCases = [
      { identifier: '0999888777', password: 'wrong-password-12345' },
      { identifier: '0912345678', password: 'wrong-password-12345' },
      { identifier: '0945678901', password: locked.testSecretInput! },
      { identifier: '0967890123', password: compromised.testSecretInput! },
    ];
    const invalidResults: Array<{ status: number; code: string; message: string }> = [];
    for (const c of invalidPhoneCases) {
      const res = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...c, rememberMe: false }),
      });
      const json = (await res.json()) as { code: string; message: string };
      invalidResults.push({ status: res.status, code: json.code, message: json.message });
    }
    for (const r of invalidResults) {
      expect(r.status).toBe(401);
      expect(r.code).toBe('INVALID_CREDENTIALS');
      expect(r.message).toBe(invalidResults[0]!.message);
    }

    // Malformed identifier -> 400 BAD_REQUEST
    const malformed = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '0123456789', password: 'some-password', rememberMe: false }),
    });
    expect(malformed.status).toBe(400);
  });
});
