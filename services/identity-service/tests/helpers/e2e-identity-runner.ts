import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createIdentityAuthService } from '../../src/auth.ts';
import { createClaimCheckInternalHandlers, unsealClaimCheckPayload } from '../../src/claim-check-internal.ts';
import { loadIdentityConfig } from '../../src/config.ts';
import { createEmailChangeHandlers } from '../../src/email-change.ts';
import { createRedisLoginLimiter } from '../../src/login-limiter.ts';
import { createPasswordBlocklistService } from '../../src/password-blocklist.ts';
import { createPasswordChangeHandler } from '../../src/password-change.ts';
import { createProfileAccountHandlers } from '../../src/profile-account.ts';
import { createLogoutCurrentHandler } from '../../src/routes/logout-current.ts';
import { createRevocationsInternalHandlers } from '../../src/routes/revocations-internal.ts';
import { createSessionTouchHandler } from '../../src/routes/session-touch.ts';
import {
  createVerifyMfaHandler,
  encryptMfaTotpSecret,
  generateTotpCodeForBase32,
  hashMfaBackupCode,
} from '../../src/routes/verify-mfa.ts';
import { createRedisSecurityRateLimiter } from '../../src/security-rate-limiter.ts';
import { createIdentityHttpServer } from '../../src/server.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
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

// Wrap query only in this isolated E2E test harness to simulate deterministic DB failure on logout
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
const securityRateLimiter = createRedisSecurityRateLimiter({
  redis: env.redis,
  hmacSecret: config.rateLimitHmacSecret,
});
const blocklist = createPasswordBlocklistService();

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

const profileAccount = createProfileAccountHandlers({
  config,
  pool: controlledPool,
  rateLimiter: securityRateLimiter,
  now: clock.now,
});
const verifyMfa = createVerifyMfaHandler({ config, pool: controlledPool, now: clock.now });
const profilePassword = createPasswordChangeHandler({
  config,
  pool: controlledPool,
  rateLimiter: securityRateLimiter,
  blocklist,
  now: clock.now,
});
const emailChange = createEmailChangeHandlers({
  config,
  pool: controlledPool,
  rateLimiter: securityRateLimiter,
  now: clock.now,
});
const claimCheck = createClaimCheckInternalHandlers({ config, pool: controlledPool, now: clock.now });
const revocations = createRevocationsInternalHandlers({ pool: controlledPool, now: clock.now });

let identityServer: http.Server | null = null;
let identityRunning = false;

async function startIdentityListener(): Promise<void> {
  if (identityRunning) return;
  identityServer = createIdentityHttpServer({
    config,
    handlers: {
      ...authService.handlers,
      verifyMfa,
      profileGet: profileAccount.profileGet,
      profilePatch: profileAccount.profilePatch,
      profilePassword,
      emailChangeCurrent: emailChange.current,
      emailChangeInitiate: emailChange.initiate,
      emailChangeVerifyOtp: emailChange.verifyOtp,
      emailChangeCancel: emailChange.cancel,
      emailChangeCommit: emailChange.commit,
      claimCheckConsume: claimCheck.consume,
      claimCheckAuthorizeSend: claimCheck.authorizeSend,
      claimCheckRelease: claimCheck.release,
      claimCheckTurnOutcome: claimCheck.turnOutcome,
      revocationsWatermark: revocations.watermark,
      revocationsSince: revocations.since,
      revocationsAck: revocations.ack,
    },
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
    if (req.url === '/clock/set' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body.nowIso !== 'string') {
        send(400, { error: 'nowIso is required' });
        return;
      }
      clock.setNow(body.nowIso);
      send(200, { nowIso: clock.now().toISOString() });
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
    if (req.url === '/test/mfa/enable' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const secretBase32 = typeof body.secretBase32 === 'string' ? body.secretBase32 : 'JBSWY3DPEHPK3PXP';
      const userRes = await env.pool.query<{ id: string }>('SELECT "id" FROM "users" WHERE "email" = $1 LIMIT 1', [email]);
      const uid = userRes.rows[0]?.id;
      if (!uid) {
        send(404, { error: 'User not found' });
        return;
      }
      await env.pool.query('DELETE FROM "two_factors" WHERE "user_id" = $1', [uid]);
      await env.pool.query(
        'INSERT INTO "two_factors" ("id", "user_id", "secret_encrypted", "verified") VALUES ($1, $2, $3, true)',
        [generateUUIDv7(), uid, encryptMfaTotpSecret(secretBase32, config.betterAuthSecret)]
      );
      await env.pool.query(
        'INSERT INTO "two_factor_backup_codes" ("id", "user_id", "code_hmac", "used", "is_active") VALUES ($1, $2, $3, false, true) ON CONFLICT DO NOTHING',
        [generateUUIDv7(), uid, hashMfaBackupCode('CINORA-E2E-BACKUP', config.rateLimitHmacSecret)]
      );
      send(200, { enabled: true, totpCode: generateTotpCodeForBase32(secretBase32, clock.nowMs()) });
      return;
    }
    if (req.url === '/test/mfa/disable' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      await env.pool.query(
        'DELETE FROM "two_factors" WHERE "user_id" IN (SELECT "id" FROM "users" WHERE "email" = $1)',
        [email]
      );
      send(200, { disabled: true });
      return;
    }
    if (req.url === '/test/mfa/totp' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const secretBase32 = typeof body.secretBase32 === 'string' ? body.secretBase32 : 'JBSWY3DPEHPK3PXP';
      send(200, { totpCode: generateTotpCodeForBase32(secretBase32, clock.nowMs()) });
      return;
    }
    if (req.url === '/test/email-change/otps' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const userRes = await env.pool.query<{ id: string }>('SELECT "id" FROM "users" WHERE "email" = $1 LIMIT 1', [email]);
      const uid = userRes.rows[0]?.id;
      if (!uid) {
        send(404, { error: 'User not found' });
        return;
      }
      const reqRes = await env.pool.query<{ id: string; old_claim_check_id: string; new_claim_check_id: string }>(
        `SELECT "id", "old_claim_check_id", "new_claim_check_id"
           FROM "email_change_requests"
          WHERE "user_id" = $1 AND "status" = 'PENDING_VERIFICATION'
          ORDER BY "created_at" DESC
          LIMIT 1`,
        [uid]
      );
      const ecr = reqRes.rows[0];
      if (!ecr) {
        send(404, { error: 'No open email change request' });
        return;
      }
      const claimsRes = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "claim_id" IN ($1, $2)',
        [ecr.old_claim_check_id, ecr.new_claim_check_id]
      );
      let oldOtp = '';
      let newOtp = '';
      for (const row of claimsRes.rows) {
        const unsealed = unsealClaimCheckPayload<{ otp: string }>({
          encryptionKeySecret: config.claimCheckEncryptionKey,
          claimId: row.claim_id,
          purpose: row.purpose,
          ciphertext: row.encrypted_payload,
        });
        if (row.purpose === 'EMAIL_CHANGE_OLD' && unsealed?.otp) oldOtp = unsealed.otp;
        if (row.purpose === 'EMAIL_CHANGE_NEW' && unsealed?.otp) newOtp = unsealed.otp;
      }
      send(200, { requestId: ecr.id, oldOtp, newOtp });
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
