import { AuthSnapshotSchema } from '@platform/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig, type IdentityConfig } from '../src/config.ts';
import { createRedisLoginLimiter } from '../src/login-limiter.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { TEST_ACCOUNT_FIXTURES } from './fixtures/accounts.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';

describe('T027 Redis login rate limiter, HMAC keys, concurrency cap, and outage boundary', () => {
  let env: IsolatedIdentityEnv;
  let config: IdentityConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const clock = createTestClock('2026-11-29T07:00:00.000Z');

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    config = loadIdentityConfig({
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

    const limiter = createRedisLoginLimiter({
      redis: env.redis,
      hmacSecret: config.rateLimitHmacSecret,
      maxConcurrency: config.argon2MaxConcurrency,
    });

    const service = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
      limiter,
    });

    const server = createIdentityHttpServer({ config, handlers: service.handlers });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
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

  async function postSignIn(body: unknown, extraHeaders?: Record<string, string>) {
    return fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('triggers 15m cooldown on the 5th failed attempt in 15m without extending cooldown or letting right password bypass', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;

    for (let i = 1; i <= 5; i += 1) {
      const res = await postSignIn({ email: user.email, password: 'wrong-password-test', rememberMe: false });
      expect(res.status, `attempt ${i}`).toBe(401);
    }

    // Keys stored in Redis use HMAC digests without raw email or IP and have TTL <= 3600s
    const keys = await env.redis.keys('auth:rl:*');
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (const k of keys) {
      expect(k).not.toContain(user.email);
      expect(k).not.toContain('127.0.0.1');
      const ttl = await env.redis.ttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3600);
    }

    // Immediately after 5th fail, EVEN correct password gets 429 AUTH_RATE_LIMITED with Retry-After ~900
    const duringCooldown = await postSignIn({
      email: user.email,
      password: user.testSecretInput,
      rememberMe: false,
    });
    expect(duringCooldown.status).toBe(429);
    const body1 = (await duringCooldown.json()) as { code: string };
    expect(body1.code).toBe('AUTH_RATE_LIMITED');
    const retry1 = Number.parseInt(duringCooldown.headers.get('retry-after') ?? '0', 10);
    expect(retry1).toBeGreaterThan(800);
    expect(retry1).toBeLessThanOrEqual(900);

    // Request at +14m00s still gets 429 and MUST NOT slide/extend blockedUntil!
    clock.advanceMinutes(14);
    const at14m = await postSignIn({
      email: user.email,
      password: user.testSecretInput,
      rememberMe: false,
    });
    expect(at14m.status).toBe(429);
    const retryAt14m = Number.parseInt(at14m.headers.get('retry-after') ?? '0', 10);
    expect(retryAt14m).toBeLessThanOrEqual(60);

    // At +15m00s (t >= blockedUntil), right password succeeds cleanly!
    clock.advanceMinutes(1);
    const at15m = await postSignIn({
      email: user.email,
      password: user.testSecretInput,
      rememberMe: false,
    });
    expect(at15m.status).toBe(200);
    AuthSnapshotSchema.parse(await at15m.json());
  });

  it('prunes sliding 15m failures, resets email counter on success, and keeps nonexistent email behavior identical', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const missingEmail = 'nonexistent.rate.test@test.cinora.local';

    // 4 failures -> advance 15m01s -> 1 failure should NOT lock because old 4 expired
    for (let i = 0; i < 4; i += 1) {
      expect((await postSignIn({ email: user.email, password: 'wrong-1', rememberMe: false })).status).toBe(401);
    }
    clock.advanceMinutes(15);
    clock.advanceSeconds(1);
    expect((await postSignIn({ email: user.email, password: 'wrong-2', rememberMe: false })).status).toBe(401);

    // 400 and 413 must NOT increment email failed counter (only 1 failure in current window so far)
    expect((await postSignIn({ email: user.email, password: '', rememberMe: false })).status).toBe(400);
    expect(
      (await postSignIn({ email: user.email, password: 'x'.repeat(17 * 1024), rememberMe: false })).status
    ).toBe(413);

    // Valid password BEFORE reaching 5 failures resets email counter cleanly
    expect(
      (await postSignIn({ email: user.email, password: user.testSecretInput, rememberMe: false })).status
    ).toBe(200);

    // Subsequent 4 failures start fresh from 0 -> still 401 (not 429)
    for (let i = 0; i < 4; i += 1) {
      expect((await postSignIn({ email: user.email, password: 'wrong-after-reset', rememberMe: false })).status).toBe(
        401
      );
    }

    // Nonexistent email hits identical 5-fail -> 429 AUTH_RATE_LIMITED behavior
    for (let i = 0; i < 5; i += 1) {
      expect((await postSignIn({ email: missingEmail, password: 'wrong-password', rememberMe: false })).status).toBe(
        401
      );
    }
    const missingLimited = await postSignIn({ email: missingEmail, password: 'wrong-password', rememberMe: false });
    expect(missingLimited.status).toBe(429);
    expect(((await missingLimited.json()) as { code: string }).code).toBe('AUTH_RATE_LIMITED');
  });

  it('enforces independent 30 req/min/IP limit unaffected by email reset or spoofed X-Forwarded-For', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;

    // Use 30 requests across multiple distinct emails + X-Forwarded-For spoofs (trustProxy=false)
    for (let i = 0; i < 30; i += 1) {
      const targetEmail = i === 15 ? user.email : `ip.burst.${i}@test.cinora.local`;
      const password = i === 15 ? user.testSecretInput! : 'wrong-password-123';
      const res = await postSignIn(
        { email: targetEmail, password, rememberMe: false },
        { 'X-Forwarded-For': `203.0.113.${(i % 200) + 1}` }
      );
      expect([200, 401]).toContain(res.status);
    }

    // 31st request from same IP within 60s MUST be 429 AUTH_RATE_LIMITED even after request #15 succeeded
    const overIpLimit = await postSignIn({
      email: user.email,
      password: user.testSecretInput,
      rememberMe: false,
    });
    expect(overIpLimit.status).toBe(429);
    expect(((await overIpLimit.json()) as { code: string }).code).toBe('AUTH_RATE_LIMITED');

    // Advancing 60s clears sliding 60s IP window
    clock.advanceSeconds(60);
    const recovered = await postSignIn({
      email: user.email,
      password: user.testSecretInput,
      rememberMe: false,
    });
    expect(recovered.status).toBe(200);
  });

  it('caps concurrent Argon2 operations at 2 per replica (429 AUTH_BUSY) and returns 503 AUTH_UNAVAILABLE on Redis outage while keeping get-session working', async () => {
    const active = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const unverified = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeUnverified')!;
    const pending = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'pendingClosure')!;

    // First create valid session for PostgreSQL read check during Redis outage
    const loginFirst = await postSignIn({ email: active.email, password: active.testSecretInput, rememberMe: false });
    const sessionCookie = loginFirst.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    // Fire 5 concurrent sign-in attempts simultaneously against maxConcurrency=2
    const concurrent = await Promise.all([
      postSignIn({ email: active.email, password: active.testSecretInput, rememberMe: false }),
      postSignIn({ email: unverified.email, password: unverified.testSecretInput, rememberMe: false }),
      postSignIn({ email: pending.email, password: pending.testSecretInput, rememberMe: false }),
      postSignIn({ email: active.email, password: active.testSecretInput, rememberMe: false }),
      postSignIn({ email: unverified.email, password: unverified.testSecretInput, rememberMe: false }),
    ]);

    const statuses = concurrent.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(2);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
    for (const r of concurrent.filter((resp) => resp.status === 429)) {
      const json = (await r.json()) as { code: string };
      expect(json.code).toBe('AUTH_BUSY');
    }

    // Redis outage -> new login returns 503 AUTH_UNAVAILABLE, existing PG session read STILL works
    const brokenRedis = {
      eval: async () => {
        throw new Error('ECONNREFUSED redis outage');
      },
    } as unknown as import('ioredis').default;

    const brokenLimiter = createRedisLoginLimiter({
      redis: brokenRedis,
      hmacSecret: config.rateLimitHmacSecret,
      maxConcurrency: 2,
    });
    const outageService = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
      limiter: brokenLimiter,
    });
    const outageServer = createIdentityHttpServer({ config, handlers: outageService.handlers });
    await new Promise<void>((resolve) => outageServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = outageServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    const outageUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const loginDuringOutage = await fetch(`${outageUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: active.email, password: active.testSecretInput, rememberMe: false }),
      });
      expect(loginDuringOutage.status).toBe(503);
      expect(((await loginDuringOutage.json()) as { code: string }).code).toBe('AUTH_UNAVAILABLE');

      const existingSessionGet = await fetch(`${outageUrl}/api/auth/get-session`, {
        headers: { Cookie: sessionCookie },
      });
      expect(existingSessionGet.status).toBe(200);
      expect(AuthSnapshotSchema.parse(await existingSessionGet.json()).user.id).toBe(active.userId);
    } finally {
      await new Promise<void>((resolve, reject) => outageServer.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('normalizes phone variants (0... vs +84...) into a single HMAC limiter bucket without PII in Redis keys', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;

    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: '0912 345 678', password: 'wrong-password-1', rememberMe: false }),
      });
      expect(res.status).toBe(401);
    }

    // 5th failure with E.164 `+84912345678` hits same bucket and triggers cooldown
    const fifth = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: user.phoneNumber, password: 'wrong-password-2', rememberMe: false }),
    });
    expect(fifth.status).toBe(401);

    const lockedPhoneAttempt = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: '0912345678', password: user.testSecretInput, rememberMe: false }),
    });
    expect(lockedPhoneAttempt.status).toBe(429);
    expect(((await lockedPhoneAttempt.json()) as { code: string }).code).toBe('AUTH_RATE_LIMITED');

    const keys = await env.redis.keys('auth:rl:*');
    for (const k of keys) {
      expect(k).not.toContain('912345678');
      expect(k).not.toContain('0912345678');
    }
  });
});
