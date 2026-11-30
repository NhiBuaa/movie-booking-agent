import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createIdentityAuthService } from '../../src/auth.ts';
import { loadIdentityConfig } from '../../src/config.ts';
import { createRedisLoginLimiter } from '../../src/login-limiter.ts';
import { createLogoutCurrentHandler } from '../../src/routes/logout-current.ts';
import { createSessionTouchHandler } from '../../src/routes/session-touch.ts';
import { createIdentityHttpServer } from '../../src/server.ts';
import { createTestClock } from './clock.ts';
import { startIsolatedIdentityEnvironment } from './environment.ts';
import { seedIdentityFixtures } from './seed.ts';

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const webOrigin = process.env.E2E_WEB_ORIGIN ?? 'http://127.0.0.1:3100';

const env = await startIsolatedIdentityEnvironment({ migrate: true });
await seedIdentityFixtures(env.databaseUrl);

const clock = createTestClock(new Date('2026-11-29T07:00:00.000Z'));
let failLogoutDelete = false;

// Wrap query + connect in this isolated E2E test harness to simulate deterministic DB failure on logout
const controlledPool = new Proxy(env.pool, {
  get(target, prop, receiver) {
    if (prop === 'query') {
      return async (...args: unknown[]) => {
        const sql = typeof args[0] === 'string' ? args[0] : '';
        if (failLogoutDelete && sql.includes('DELETE FROM "sessions"')) {
          throw new Error('E2E_SIMULATED_LOGOUT_DB_FAILURE');
        }
        return (target.query as (...a: unknown[]) => unknown)(...args);
      };
    }
    if (prop === 'connect') {
      return async (...args: unknown[]) => {
        const client = await (target.connect as (...a: unknown[]) => Promise<object>)(...args);
        return new Proxy(client as object, {
          get(cTarget, cProp, cReceiver) {
            if (cProp === 'query') {
              return async (...qArgs: unknown[]) => {
                const sql = typeof qArgs[0] === 'string' ? qArgs[0] : '';
                if (failLogoutDelete && sql.includes('DELETE FROM "sessions"')) {
                  throw new Error('E2E_SIMULATED_LOGOUT_DB_FAILURE');
                }
                return ((cTarget as { query: (...a: unknown[]) => unknown }).query)(...qArgs);
              };
            }
            const cVal = Reflect.get(cTarget, cProp, cReceiver);
            return typeof cVal === 'function' ? cVal.bind(cTarget) : cVal;
          },
        });
      };
    }
    const val = Reflect.get(target, prop, receiver);
    return typeof val === 'function' ? val.bind(target) : val;
  },
});

// Reserve ephemeral Identity port first so Better Auth baseURL matches exact listen port
const portProbe = http.createServer();
await new Promise<void>((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
const identityPort = (portProbe.address() as AddressInfo).port;
await new Promise<void>((resolve) => portProbe.close(() => resolve()));

const identityBaseUrl = `http://127.0.0.1:${identityPort}`;
const config = loadIdentityConfig({
  ...process.env,
  NODE_ENV: 'test',
  IDENTITY_TEST_MODE: 'true',
  IDENTITY_DATABASE_URL: env.databaseUrl,
  IDENTITY_REDIS_URL: env.redisUrl,
  IDENTITY_BASE_URL: identityBaseUrl,
  BETTER_AUTH_SECRET: 'e2e_test_better_auth_secret_min_32_characters_ok',
  IDENTITY_RATE_LIMIT_HMAC_SECRET: 'e2e_test_rate_limit_hmac_secret_32_characters',
  IDENTITY_TRUSTED_WEB_ORIGINS: webOrigin,
  IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora-customer://',
  IDENTITY_PORT: String(identityPort),
});

const limiter = createRedisLoginLimiter({
  redis: env.redis,
  hmacSecret: config.rateLimitHmacSecret,
  maxConcurrency: config.argon2MaxConcurrency,
});

const authService = createIdentityAuthService({
  config,
  pool: controlledPool,
  now: clock.now,
  limiter,
  customRoutes: {
    sessionTouch: createSessionTouchHandler({ config, pool: controlledPool, now: clock.now }),
    logoutCurrent: createLogoutCurrentHandler({ config, pool: controlledPool, now: clock.now }),
  },
});

let identityServer: http.Server | null = null;
let identityRunning = false;

async function startIdentityListener(): Promise<void> {
  if (identityRunning) return;
  identityServer = createIdentityHttpServer({
    config,
    handlers: authService.handlers,
  });
  await new Promise<void>((resolve) => identityServer!.listen(identityPort, '127.0.0.1', resolve));
  identityRunning = true;
}

async function stopIdentityListener(): Promise<void> {
  if (!identityRunning || !identityServer) return;
  const srv = identityServer;
  identityServer = null;
  identityRunning = false;
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

await startIdentityListener();

const controlServer = http.createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  try {
    if (req.url === '/clock/now' && req.method === 'GET') {
      send(200, { nowIso: clock.now().toISOString() });
      return;
    }
    if (req.url === '/clock/advance' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ms = typeof body.ms === 'number' ? body.ms : 0;
      const nextDate = clock.advanceByMs(ms);
      send(200, { nowIso: nextDate.toISOString() });
      return;
    }
    if (req.url === '/fault' && req.method === 'POST') {
      const body = await readJsonBody(req);
      failLogoutDelete = Boolean(body.failLogoutDelete);
      send(200, { failLogoutDelete });
      return;
    }
    if (req.url === '/identity/stop' && req.method === 'POST') {
      await stopIdentityListener();
      send(200, { running: false });
      return;
    }
    if (req.url === '/identity/start' && req.method === 'POST') {
      await startIdentityListener();
      send(200, { running: true });
      return;
    }
    if (req.url === '/redis/clear-rate-limits' && req.method === 'POST') {
      await env.redis.flushdb();
      send(200, { cleared: true });
      return;
    }
    if (req.url === '/db/count-sessions' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const result = await env.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM "sessions" s
         INNER JOIN "users" u ON u."id" = s."user_id"
         WHERE u."email" = $1 AND s."idle_expires_at" > $2 AND s."absolute_expires_at" > $2`,
        [email, clock.now()]
      );
      send(200, { count: Number(result.rows[0]?.count ?? '0') });
      return;
    }
    if (req.url === '/db/get-latest-session' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const result = await env.pool.query<{
        id: string;
        mode: string;
        last_activity_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
      }>(
        `SELECT s."id", s."mode", s."last_activity_at", s."idle_expires_at", s."absolute_expires_at"
         FROM "sessions" s
         INNER JOIN "users" u ON u."id" = s."user_id"
         WHERE u."email" = $1
         ORDER BY s."created_at" DESC
         LIMIT 1`,
        [email]
      );
      const row = result.rows[0] ?? null;
      send(200, { session: row });
      return;
    }
    if (req.url === '/shutdown' && req.method === 'POST') {
      send(200, { shuttingDown: true });
      await stopIdentityListener();
      await new Promise<void>((resolve) => controlServer.close(() => resolve()));
      await env.cleanup();
      process.exit(0);
    }
    send(404, { error: 'Not found' });
  } catch (err) {
    send(500, { error: err instanceof Error ? err.message : 'Unknown error' });
  }
});

await new Promise<void>((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
const controlPort = (controlServer.address() as AddressInfo).port;
const controlUrl = `http://127.0.0.1:${controlPort}`;

process.stdout.write(`READY:${JSON.stringify({ identityBaseUrl, controlUrl })}\n`);
