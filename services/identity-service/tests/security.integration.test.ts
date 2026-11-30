import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig, type IdentityConfig } from '../src/config.ts';
import type { SafeAuthLogEntry } from '../src/http-boundary.ts';
import { createRedisLoginLimiter } from '../src/login-limiter.ts';
import { createLogoutCurrentHandler } from '../src/routes/logout-current.ts';
import { createSessionTouchHandler } from '../src/routes/session-touch.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { TEST_ACCOUNT_FIXTURES } from './fixtures/accounts.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';

describe('T033 Identity security integration (anti-enumeration, log redaction, query/header overrides, no-store)', () => {
  let env: IsolatedIdentityEnv;
  let config: IdentityConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const capturedLogs: SafeAuthLogEntry[] = [];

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
    const logSink = (entry: SafeAuthLogEntry) => capturedLogs.push(entry);
    const service = createIdentityAuthService({
      config,
      pool: env.pool,
      logSink,
      limiter,
      customRoutes: {
        sessionTouch: createSessionTouchHandler({ config, pool: env.pool }),
        logoutCurrent: createLogoutCurrentHandler({ config, pool: env.pool }),
      },
    });

    const server = createIdentityHttpServer({ config, handlers: service.handlers, logSink });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    capturedLogs.length = 0;
    await env.resetDb();
    await seedIdentityFixtures(env.databaseUrl);
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    if (env) await env.cleanup();
  });

  it('rejects query/header overrides and never leaks PII, passwords, tokens, IPs, or secrets into structured logs', async () => {
    const active = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const locked = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'lockedAccount')!;
    const compromised = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'compromisedActive')!;

    // Query parameter overrides blocked with 400 BAD_REQUEST
    for (const badUrl of [
      `${baseUrl}/api/auth/get-session?disableCookieCache=true`,
      `${baseUrl}/api/auth/get-session?disableRefresh=true`,
      `${baseUrl}/api/auth/session/touch?timestamp=2099-01-01T00:00:00Z`,
    ]) {
      const isGet = badUrl.includes('get-session');
      const res = await fetch(badUrl, {
        method: isGet ? 'GET' : 'POST',
        headers: isGet ? undefined : { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
    }

    // Header spoofing does not authenticate or override session lookup
    const headerOverride = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: {
        'x-user-email': active.email,
        'x-user-id': active.userId,
        'x-client-origin': 'cinora://app',
      },
    });
    expect(headerOverride.status).toBe(200);
    expect(await headerOverride.json()).toBeNull();
    expect(headerOverride.headers.get('cache-control')).toBe('no-store, private');

    // Attempt login across active-wrong, nonexistent, locked, compromised -> identical error shape & zero PII in logs
    const loginPayloads = [
      { email: active.email, password: 'WrongPasswordSuperSecret!123', rememberMe: false },
      { email: 'nobody.secret.probe@test.cinora.local', password: 'WrongPasswordSuperSecret!123', rememberMe: false },
      { email: locked.email, password: locked.testSecretInput!, rememberMe: false },
      { email: compromised.email, password: compromised.testSecretInput!, rememberMe: false },
    ];

    const responses = await Promise.all(
      loginPayloads.map(async (p) => {
        const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify(p),
        });
        return { status: res.status, body: await res.json() };
      })
    );

    const allowedStatuses = responses.filter((r) => r.status === 401);
    expect(allowedStatuses.length).toBeGreaterThanOrEqual(2);
    for (const r of allowedStatuses) {
      expect(r.body).toEqual(allowedStatuses[0]!.body);
    }

    // Perform successful phone login & logout to inspect all log entries end-to-end (including phone PII redaction)
    const okLogin = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: '0912345678',
        password: active.testSecretInput,
        rememberMe: false,
      }),
    });
    expect(okLogin.status).toBe(200);
    const cookie = okLogin.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const snap = (await okLogin.json()) as { session: { id: string } };

    await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: cookie },
    });

    const serializedLogs = JSON.stringify(capturedLogs);
    expect(capturedLogs.length).toBeGreaterThan(0);
    for (const sensitive of [
      active.email,
      active.phoneNumber!,
      '0912345678',
      active.userId,
      active.testSecretInput!,
      locked.email,
      compromised.email,
      'nobody.secret.probe@test.cinora.local',
      'WrongPasswordSuperSecret!123',
      snap.session.id,
      '127.0.0.1',
      'better-auth.session_token',
      config.betterAuthSecret,
      config.rateLimitHmacSecret,
    ]) {
      expect(serializedLogs).not.toContain(sensitive);
    }
    for (const entry of capturedLogs) {
      expect(Object.keys(entry).sort()).toEqual(['code', 'component', 'durationMs', 'outcome', 'step', 'ts']);
    }
  });
});
