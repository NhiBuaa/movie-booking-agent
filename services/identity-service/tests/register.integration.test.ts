import {
  RegisterClientErrorResponseSchema,
  RegisterResponseSchema,
  RegisterSystemErrorResponseSchema,
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
} from '@platform/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig } from '../src/config.ts';
import type { SafeAuthLogEntry } from '../src/http-boundary.ts';
import { createRegisterRateLimiter } from '../src/register-limiter.ts';
import { createRegisterCustomerHandler } from '../src/routes/register-customer.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';

describe('A-01 (007) Customer registration integration (PG 4-table tx, Redis rate limit, Better Auth A-03 compat)', () => {
  let env: IsolatedIdentityEnv;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let authService: ReturnType<typeof createIdentityAuthService>;
  const logs: SafeAuthLogEntry[] = [];
  const clock = createTestClock('2026-11-30T10:00:00.000Z');
  const INTERNAL_KEY = 'test-internal-service-key-min-32-chars!!';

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
      INTERNAL_SERVICE_KEY: INTERNAL_KEY,
    });

    authService = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
    });

    const registerLimiter = createRegisterRateLimiter({
      redis: env.redis,
      hmacSecret: config.rateLimitHmacSecret,
    });

    const registerV1 = createRegisterCustomerHandler({
      config,
      pool: env.pool,
      now: () => clock.now(),
      rateLimiter: registerLimiter,
    });

    const server = createIdentityHttpServer({
      config,
      logSink: (entry) => logs.push(entry),
      handlers: {
        ...authService.handlers,
        registerV1,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    clock.setNow('2026-11-30T10:00:00.000Z');
    logs.length = 0;
    await env.redis.flushall();
    await env.resetDb();
    await seedIdentityFixtures(env.databaseUrl);
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    if (env) await env.cleanup();
  });

  it('atomically creates user, credential account, CUSTOMER role, and PENDING outbox event without Set-Cookie, and is immediately usable in A-03 login', async () => {
    const nfdPassphrase = `  chuyen tau ${'e\u0301'.repeat(6)} 2026  `;
    const nfcPassphrase = nfdPassphrase.normalize('NFC');
    const clientIp = '198.51.100.10';

    const regRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': clientIp,
      },
      body: JSON.stringify({
        fullName: '  Trần Bảo An  ',
        email: '  BaoAn.Cinema+VIP@Example.COM  ',
        password: nfdPassphrase,
        phone: '0919876543',
      }),
    });

    expect(regRes.status).toBe(200);
    expect(regRes.headers.getSetCookie()).toEqual([]);
    const regJson = RegisterResponseSchema.parse(await regRes.json());
    expect(regJson.success).toBe(true);
    expect(regJson.message).toBe(UNIFIED_REGISTRATION_SUCCESS_MESSAGE);

    const userRow = await env.pool.query<{
      id: string;
      name: string;
      email: string;
      email_verified: boolean;
      phone_number: string;
      status: string;
    }>('SELECT id, name, email, email_verified, phone_number, status FROM users WHERE email = $1', [
      'baoan.cinema+vip@example.com',
    ]);
    expect(userRow.rows).toHaveLength(1);
    const createdUser = userRow.rows[0]!;
    expect(createdUser.name).toBe('Trần Bảo An');
    expect(createdUser.email_verified).toBe(false);
    expect(createdUser.phone_number).toBe('+84919876543');
    expect(createdUser.status).toBe('ACTIVE');

    const accountRow = await env.pool.query<{
      account_id: string;
      provider_id: string;
      password_hash: string;
    }>('SELECT account_id, provider_id, password_hash FROM accounts WHERE user_id = $1', [createdUser.id]);
    expect(accountRow.rows).toHaveLength(1);
    expect(accountRow.rows[0]?.account_id).toBe(createdUser.id);
    expect(accountRow.rows[0]?.provider_id).toBe('credential');
    expect(accountRow.rows[0]?.password_hash).toMatch(/^pwd2-nfc:\$argon2id\$/);

    const roleRows = await env.pool.query<{ role_code: string; cinema_id: string | null }>(
      'SELECT role_code, cinema_id FROM user_role_assignments WHERE user_id = $1',
      [createdUser.id]
    );
    expect(roleRows.rows).toEqual([{ role_code: 'CUSTOMER', cinema_id: null }]);

    const outboxRows = await env.pool.query<{
      aggregate_type: string;
      aggregate_id: string;
      event_type: string;
      status: string;
      payload: {
        eventType: string;
        eventVersion: string;
        data: { userId: string; email: string; phone?: string; emailVerified: boolean; role: string };
      };
    }>(
      'SELECT aggregate_type, aggregate_id, event_type, status, payload FROM outbox_events WHERE aggregate_id = $1',
      [createdUser.id]
    );
    expect(outboxRows.rows).toHaveLength(1);
    expect(outboxRows.rows[0]).toMatchObject({
      aggregate_type: 'USER',
      aggregate_id: createdUser.id,
      event_type: 'CUSTOMER_REGISTERED',
      status: 'PENDING',
    });
    expect(outboxRows.rows[0]?.payload.data).toMatchObject({
      userId: createdUser.id,
      email: 'baoan.cinema+vip@example.com',
      phone: '+84919876543',
      emailVerified: false,
      role: 'CUSTOMER',
    });

    // Cross-spec A-03 Better Auth login verification with NFC password & phone identifier (preserving leading/trailing spaces)
    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        identifier: '+84919876543',
        password: nfcPassphrase,
        rememberMe: false,
      }),
    });
    expect(loginRes.status).toBe(200);

    // Trimmed password MUST fail (PWD-002 whitespace integrity)
    const trimmedLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: 'baoan.cinema+vip@example.com',
        password: nfcPassphrase.trim(),
        rememberMe: false,
      }),
    });
    expect(trimmedLoginRes.status).toBe(401);

    // Sentinel secret & plaintext password check in logs
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(nfdPassphrase);
    expect(serializedLogs).not.toContain(nfcPassphrase);
    expect(serializedLogs).not.toContain(INTERNAL_KEY);
  });

  it('rejects Better Auth default sign-up endpoint and rejects SecLists/short passwords with clear error codes', async () => {
    const blockedBetterAuthSignup = await authService.auth.handler(
      new Request('http://127.0.0.1:4010/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Bypass User',
          email: 'bypass@example.com',
          password: 'bypass valid passphrase 99',
        }),
      })
    );
    expect(blockedBetterAuthSignup.status).toBeGreaterThanOrEqual(400);
    expect(blockedBetterAuthSignup.headers.getSetCookie()).toEqual([]);

    const httpSignupRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(httpSignupRes.status).toBe(404);

    // Blocklisted SecLists 18-char password
    const breachedRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.100.11',
      },
      body: JSON.stringify({
        fullName: 'Minh Anh',
        email: 'minhanh@example.com',
        password: '123456789123456789',
      }),
    });
    expect(breachedRes.status).toBe(400);
    expect(RegisterClientErrorResponseSchema.parse(await breachedRes.json()).code).toBe(
      'PASSWORD_IN_BLOCKLIST'
    );

    // Short 14-char password
    const shortRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.100.12',
      },
      body: JSON.stringify({
        fullName: 'Minh Anh',
        email: 'minhanh@example.com',
        password: 'Pass#Word12345',
      }),
    });
    expect(shortRes.status).toBe(400);
    expect(RegisterClientErrorResponseSchema.parse(await shortRes.json()).code).toBe('PWD_LENGTH_INVALID');
  });

  it('prevents enumeration for duplicate email, duplicate optional phone, and concurrent same-email requests', async () => {
    const beforeOutbox = await env.pool.query<{ count: string }>('SELECT count(*)::text FROM outbox_events');

    // Duplicate email from seeded fixtures
    const dupEmailRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.100.20',
      },
      body: JSON.stringify({
        fullName: 'Attacker Enumerator',
        email: '  VERIFIED.CUSTOMER@TEST.CINORA.LOCAL  ',
        password: 'some unrelated safe passphrase 99',
      }),
    });
    expect(dupEmailRes.status).toBe(200);
    expect(dupEmailRes.headers.getSetCookie()).toEqual([]);
    expect(RegisterResponseSchema.parse(await dupEmailRes.json()).message).toBe(
      UNIFIED_REGISTRATION_SUCCESS_MESSAGE
    );

    // Duplicate optional phone matching seeded +84912345678 with brand new email -> neutral 200 (A3)
    const dupPhoneRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.100.21',
      },
      body: JSON.stringify({
        fullName: 'Another User',
        email: 'brand.new.email@example.com',
        password: 'another valid passphrase 123',
        phone: '0912345678',
      }),
    });
    expect(dupPhoneRes.status).toBe(200);
    expect(RegisterResponseSchema.parse(await dupPhoneRes.json()).message).toBe(
      UNIFIED_REGISTRATION_SUCCESS_MESSAGE
    );

    const afterDupOutbox = await env.pool.query<{ count: string }>('SELECT count(*)::text FROM outbox_events');
    expect(afterDupOutbox.rows[0]?.count).toBe(beforeOutbox.rows[0]?.count);

    // Concurrent race on exact same new email -> both return neutral 200, exactly 1 DB user created
    const [raceA, raceB] = await Promise.all([
      fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': INTERNAL_KEY,
          'X-Original-Client-IP': '198.51.100.22',
        },
        body: JSON.stringify({
          fullName: 'Race A',
          email: 'race.condition@example.com',
          password: 'race passphrase valid twenty',
        }),
      }),
      fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': INTERNAL_KEY,
          'X-Original-Client-IP': '198.51.100.23',
        },
        body: JSON.stringify({
          fullName: 'Race B',
          email: 'RACE.CONDITION@example.com',
          password: 'race passphrase valid twenty',
        }),
      }),
    ]);

    expect(raceA.status).toBe(200);
    expect(raceB.status).toBe(200);
    const raceUsers = await env.pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
      'race.condition@example.com',
    ]);
    expect(raceUsers.rows).toHaveLength(1);
  });

  it('enforces Redis 5 req / 15 min per IP rate limit and rolls back atomically on transaction failure or fail-secure blocklist outage', async () => {
    const rateIp = '198.51.100.30';
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': INTERNAL_KEY,
          'X-Original-Client-IP': rateIp,
        },
        body: JSON.stringify({
          fullName: 'Rate Check',
          email: 'invalid-email-no-domain',
          password: 'valid passphrase twenty chars',
        }),
      });
      expect(res.status).toBe(400);
    }

    const throttled = await fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': rateIp,
      },
      body: JSON.stringify({
        fullName: 'Rate Check 6',
        email: 'sixth@example.com',
        password: 'valid passphrase twenty chars',
      }),
    });
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(RegisterClientErrorResponseSchema.parse(await throttled.json()).code).toBe(
      'RATE_LIMIT_EXCEEDED'
    );

    // Verify atomic transaction rollback when table 4 insert fails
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

    const failingTxHandler = createRegisterCustomerHandler({
      config,
      pool: env.pool,
      beforeOutboxInsertHook: () => {
        throw new Error('Simulated outbox failure');
      },
    });
    const rollbackResponse = await failingTxHandler({
      request: new Request('http://127.0.0.1:4010/api/v1/identity/register', { method: 'POST' }),
      rawReq: {} as never,
      pathname: '/api/v1/identity/register',
      searchParams: new URLSearchParams(),
      bodyBuffer: Buffer.from(
        JSON.stringify({
          fullName: 'Rollback Check',
          email: 'rollback.user@example.com',
          password: 'rollback valid passphrase 2026',
        })
      ),
      clientIp: '198.51.100.31',
      config,
      logStep: () => {},
    });
    expect(rollbackResponse.status).toBe(500);
    expect(RegisterSystemErrorResponseSchema.parse(await rollbackResponse.json()).code).toBe(
      'INTERNAL_ERROR'
    );
    const orphanUsers = await env.pool.query('SELECT id FROM users WHERE email = $1', [
      'rollback.user@example.com',
    ]);
    expect(orphanUsers.rows).toHaveLength(0);

    // Verify fail-secure HTTP 503 when blocklist fails at runtime
    const blocklistDownHandler = createRegisterCustomerHandler({
      config,
      pool: env.pool,
      loadBlocklist: async () => {
        throw new Error('Missing blocklist at runtime');
      },
    });
    const outageResponse = await blocklistDownHandler({
      request: new Request('http://127.0.0.1:4010/api/v1/identity/register', { method: 'POST' }),
      rawReq: {} as never,
      pathname: '/api/v1/identity/register',
      searchParams: new URLSearchParams(),
      bodyBuffer: Buffer.from(
        JSON.stringify({
          fullName: 'Blocklist Outage',
          email: 'outage.check@example.com',
          password: 'outage valid passphrase 2026',
        })
      ),
      clientIp: '198.51.100.32',
      config,
      logStep: () => {},
    });
    expect(outageResponse.status).toBe(503);
    expect(RegisterSystemErrorResponseSchema.parse(await outageResponse.json()).code).toBe(
      'SERVICE_UNAVAILABLE'
    );
  });
});
