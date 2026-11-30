import { AuthSnapshotSchema, LogoutCurrentResultSchema } from '@platform/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig, type IdentityConfig } from '../src/config.ts';
import { createLogoutCurrentHandler } from '../src/routes/logout-current.ts';
import { createSessionTouchHandler } from '../src/routes/session-touch.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { TEST_ACCOUNT_FIXTURES } from './fixtures/accounts.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';

function extractCookiePair(setCookies: string[]): string {
  return setCookies
    .map((header) => header.split(';')[0]?.trim())
    .filter((pair): pair is string => Boolean(pair && !pair.endsWith('=')))
    .join('; ');
}

describe('T019 Authoritative session lifetime, touch, status enforcement, and logout-current', () => {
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

    const service = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
      customRoutes: {
        sessionTouch: createSessionTouchHandler({ config, pool: env.pool, now: () => clock.now() }),
        logoutCurrent: createLogoutCurrentHandler({ config, pool: env.pool, now: () => clock.now() }),
      },
    });

    const server = createIdentityHttpServer({ config, handlers: service.handlers });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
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

  async function loginAs(email: string, password: string, rememberMe: boolean) {
    const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, rememberMe }),
    });
    expect(res.status).toBe(200);
    return {
      cookie: extractCookiePair(res.headers.getSetCookie()),
      snapshot: AuthSnapshotSchema.parse(await res.json()),
    };
  }

  it('enforces STANDARD (30m idle / 12h max) and REMEMBERED (7d idle / 30d max) clocks without get-session auto-refresh or resurrection', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const std = await loginAs(user.email, user.testSecretInput!, false);

    // Pure GET get-session after 10 minutes must NOT extend expiresAt
    clock.advanceMinutes(10);
    const read1 = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: std.cookie } });
    expect(read1.status).toBe(200);
    const read1Snap = AuthSnapshotSchema.parse(await read1.json());
    expect(read1Snap.session.expiresAt).toBe(std.snapshot.session.expiresAt);

    // Foreground touch at +29m59s extends idle deadline while preserving absoluteExpiresAt and mode
    clock.setNow('2026-11-29T07:29:59.000Z');
    const touch1 = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: std.cookie },
      body: '{}',
    });
    expect(touch1.status).toBe(200);
    const touch1Snap = AuthSnapshotSchema.parse(await touch1.json());
    expect(touch1Snap.session.mode).toBe('STANDARD');
    expect(touch1Snap.session.absoluteExpiresAt).toBe(std.snapshot.session.absoluteExpiresAt);
    expect(touch1Snap.session.expiresAt).toBe('2026-11-29T07:59:59.000Z');

    // Touch near 12h absolute cap clamps expiresAt at absoluteExpiresAt
    let cur = new Date('2026-11-29T07:55:00.000Z');
    while (cur.getTime() < Date.parse('2026-11-29T18:50:00.000Z')) {
      clock.setNow(cur);
      const t = await fetch(`${baseUrl}/api/auth/session/touch`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: std.cookie },
        body: '{}',
      });
      expect(t.status).toBe(200);
      cur = new Date(cur.getTime() + 25 * 60_000);
    }
    clock.setNow('2026-11-29T18:50:00.000Z');
    const clampedTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: std.cookie },
      body: '{}',
    });
    expect(clampedTouch.status).toBe(200);
    const clampedSnap = AuthSnapshotSchema.parse(await clampedTouch.json());
    expect(clampedSnap.session.expiresAt).toBe(std.snapshot.session.absoluteExpiresAt);

    // At exact 12h absolute boundary, get-session is null and touch rejects 401 (never resurrects)
    clock.setNow(std.snapshot.session.absoluteExpiresAt);
    const atAbsRead = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: std.cookie } });
    expect(await atAbsRead.json()).toBeNull();
    const atAbsTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: std.cookie },
      body: '{}',
    });
    expect(atAbsTouch.status).toBe(401);

    // REMEMBERED mode idle 7d / max 30d boundary check
    clock.setNow('2026-11-29T07:00:00.000Z');
    const rem = await loginAs(user.email, user.testSecretInput!, true);
    clock.advanceDays(6);
    clock.advanceHours(23);
    clock.advanceMinutes(59);
    clock.advanceSeconds(59);
    const beforeIdleRead = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: rem.cookie } });
    expect(AuthSnapshotSchema.parse(await beforeIdleRead.json()).session.mode).toBe('REMEMBERED');

    clock.advanceSeconds(1); // exactly +7d idle with no touch
    const atIdleRead = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: rem.cookie } });
    expect(await atIdleRead.json()).toBeNull();
    const atIdleTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: rem.cookie },
      body: '{}',
    });
    expect(atIdleTouch.status).toBe(401);
  });

  it('rejects unexpired sessions when account transitions to LOCKED or DELETED while preserving PENDING_CLOSURE reads', async () => {
    const active = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const pending = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'pendingClosure')!;

    const activeSess = await loginAs(active.email, active.testSecretInput!, false);
    const pendingSess = await loginAs(pending.email, pending.testSecretInput!, false);

    // Lock active user mid-session
    await env.pool.query('UPDATE "users" SET "status" = $1 WHERE "id" = $2', ['LOCKED', active.userId]);
    const lockedGet = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: activeSess.cookie } });
    expect(await lockedGet.json()).toBeNull();
    const lockedTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: activeSess.cookie },
      body: '{}',
    });
    expect(lockedTouch.status).toBe(401);

    // Delete user mid-session also rejected immediately
    await env.pool.query('UPDATE "users" SET "status" = $1 WHERE "id" = $2', ['DELETED', active.userId]);
    const deletedGet = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: activeSess.cookie } });
    expect(await deletedGet.json()).toBeNull();

    // PENDING_CLOSURE session remains readable & touchable within limits
    clock.advanceMinutes(5);
    const pendTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: pendingSess.cookie },
      body: '{}',
    });
    expect(pendTouch.status).toBe(200);
    expect(AuthSnapshotSchema.parse(await pendTouch.json()).user.accountStatus).toBe('PENDING_CLOSURE');
  });

  it('performs authoritative logout-current with postcondition verification, ignores forged client targets, preserves independent sessions, and handles DB outages safely', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const webSession = await loginAs(user.email, user.testSecretInput!, false);
    const mobileSession = await loginAs(user.email, user.testSecretInput!, true);

    // Supplying target sessionId/token in body must NOT delete mobileSession
    const forgedLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: webSession.cookie },
      body: JSON.stringify({ sessionId: mobileSession.snapshot.session.id }),
    });
    expect(forgedLogout.status).toBe(400);

    // Valid empty-body logout-current ends ONLY webSession
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: webSession.cookie },
      body: '',
    });
    expect(logoutRes.status).toBe(200);
    const logoutJson = LogoutCurrentResultSchema.parse(await logoutRes.json());
    expect(logoutJson.state).toBe('ENDED');
    expect(logoutRes.headers.getSetCookie().some((c) => c.includes('Max-Age=0'))).toBe(true);

    // Web session is gone in DB; mobile independent session remains active
    expect(
      await (await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: webSession.cookie } })).json()
    ).toBeNull();
    const mobileCheck = await (
      await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: mobileSession.cookie } })
    ).json();
    expect(AuthSnapshotSchema.parse(mobileCheck).session.id).toBe(mobileSession.snapshot.session.id);

    // Missing / forged local cookie returns NO_VALID_LOCAL_CREDENTIAL without touching mobileSession
    const noCredLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
    });
    expect(noCredLogout.status).toBe(200);
    expect(LogoutCurrentResultSchema.parse(await noCredLogout.json()).state).toBe('NO_VALID_LOCAL_CREDENTIAL');

    const forgedCredLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
        Cookie: 'better-auth.session_token=tampered-token.invalidSignature',
      },
    });
    expect(forgedCredLogout.status).toBe(200);
    expect(LogoutCurrentResultSchema.parse(await forgedCredLogout.json()).state).toBe('NO_VALID_LOCAL_CREDENTIAL');

    // Replay of already-revoked signed cookie is idempotent ENDED while leaving mobileSession active
    const replayLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: webSession.cookie },
    });
    expect(replayLogout.status).toBe(200);
    expect(LogoutCurrentResultSchema.parse(await replayLogout.json()).state).toBe('ENDED');
    expect(
      AuthSnapshotSchema.parse(
        await (await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: mobileSession.cookie } })).json()
      ).session.id
    ).toBe(mobileSession.snapshot.session.id);

    // Simulated DB failures during read, delete, or postcondition MUST return 503 LOGOUT_UNCONFIRMED and NOT expire cookie
    for (const stage of ['read', 'delete', 'postcondition'] as const) {
      let queryCall = 0;
      const faultyPool = {
        query: async (...args: Parameters<pg.Pool['query']>) => {
          queryCall += 1;
          const sqlText = String(args[0]);
          if (stage === 'read' && sqlText.includes('FROM "sessions"') && queryCall === 1) {
            throw new Error('DB outage on initial session read');
          }
          if (stage === 'delete' && sqlText.startsWith('DELETE FROM "sessions"')) {
            throw new Error('DB outage on delete');
          }
          if (stage === 'postcondition' && queryCall >= 3) {
            throw new Error('DB outage on postcondition verification');
          }
          return env.pool.query(...args);
        },
      } as unknown as pg.Pool;

      const faultServer = createIdentityHttpServer({
        config,
        handlers: {
          logoutCurrent: createLogoutCurrentHandler({ config, pool: faultyPool, now: () => clock.now() }),
        },
      });
      await new Promise<void>((resolve) => faultServer.listen(0, '127.0.0.1', () => resolve()));
      const faultAddr = faultServer.address();
      if (!faultAddr || typeof faultAddr === 'string') throw new Error('Expected port');
      try {
        const res = await fetch(`http://127.0.0.1:${faultAddr.port}/api/auth/logout-current`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'Content-Type': 'application/json',
            Cookie: mobileSession.cookie,
          },
        });
        expect(res.status, stage).toBe(503);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe('LOGOUT_UNCONFIRMED');
        // Crucial: must NOT clear cookie when server revocation is unconfirmed
        expect(res.headers.getSetCookie()).toEqual([]);
      } finally {
        await new Promise<void>((resolve, reject) => faultServer.close((e) => (e ? reject(e) : resolve())));
      }
    }

    // Cleanup retry after DB recovery confirms ENDED
    const recoverLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: mobileSession.cookie },
    });
    expect(recoverLogout.status).toBe(200);
    expect(LogoutCurrentResultSchema.parse(await recoverLogout.json()).state).toBe('ENDED');
  });

  it('prevents concurrent touch vs logout-current race from resurrecting a revoked session', async () => {
    const user = TEST_ACCOUNT_FIXTURES.find((f) => f.key === 'activeVerified')!;
    const sess = await loginAs(user.email, user.testSecretInput!, false);

    clock.advanceMinutes(5);
    const [touchRes, logoutRes] = await Promise.all([
      fetch(`${baseUrl}/api/auth/session/touch`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: sess.cookie },
      }),
      fetch(`${baseUrl}/api/auth/logout-current`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json', Cookie: sess.cookie },
      }),
    ]);

    expect([200, 401]).toContain(touchRes.status);
    expect(logoutRes.status).toBe(200);
    expect(LogoutCurrentResultSchema.parse(await logoutRes.json()).state).toBe('ENDED');

    // Final authoritative check MUST confirm session is dead
    const finalRead = await fetch(`${baseUrl}/api/auth/get-session`, { headers: { Cookie: sess.cookie } });
    expect(await finalRead.json()).toBeNull();
  });
});
