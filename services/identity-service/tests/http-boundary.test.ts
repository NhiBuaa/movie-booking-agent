import { describe, expect, it } from 'vitest';
import { loadIdentityConfig, type IdentityConfig } from '../src/config.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import type { SafeAuthLogEntry } from '../src/http-boundary.ts';

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_PORT: '0',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/identity_test',
    IDENTITY_REDIS_URL: 'redis://127.0.0.1:6379/0',
    BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
    IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000,http://localhost:3000',
    IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://,exp://',
    ...overrides,
  };
}

async function withServer(
  config: IdentityConfig,
  handlers: Parameters<typeof createIdentityHttpServer>[0]['handlers'],
  fn: (baseUrl: string, logs: SafeAuthLogEntry[]) => Promise<void>
) {
  const logs: SafeAuthLogEntry[] = [];
  const server = createIdentityHttpServer({
    config,
    handlers,
    logSink: (entry) => logs.push(entry),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl, logs);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

describe('T008 Identity config & HTTP security boundary', () => {
  it('fails closed when required secrets, URLs, or TLS/origin constraints are violated', () => {
    expect(() => loadIdentityConfig(validEnv({ BETTER_AUTH_SECRET: undefined }))).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => loadIdentityConfig(validEnv({ BETTER_AUTH_SECRET: 'short' }))).toThrow(/32 characters/);
    expect(() => loadIdentityConfig(validEnv({ IDENTITY_RATE_LIMIT_HMAC_SECRET: undefined }))).toThrow(
      /IDENTITY_RATE_LIMIT_HMAC_SECRET/
    );
    expect(() => loadIdentityConfig(validEnv({ IDENTITY_DATABASE_URL: undefined }))).toThrow(/IDENTITY_DATABASE_URL/);
    expect(() => loadIdentityConfig(validEnv({ IDENTITY_REDIS_URL: undefined }))).toThrow(/IDENTITY_REDIS_URL/);
    expect(() =>
      loadIdentityConfig(validEnv({ IDENTITY_TRUSTED_WEB_ORIGINS: 'https://*.cinora.vn' }))
    ).toThrow(/wildcard/);
    expect(() =>
      loadIdentityConfig(validEnv({ NODE_ENV: 'production', IDENTITY_BASE_URL: 'http://127.0.0.1:4010' }))
    ).toThrow(/http:\/\//);
    expect(() =>
      loadIdentityConfig(validEnv({ IDENTITY_ENABLE_DIAGNOSTIC_EXPORT: 'true' }))
    ).toThrow(/NFR-PRIV-01/);
    expect(loadIdentityConfig(validEnv()).bindHost).toBe('127.0.0.1');
    expect(loadIdentityConfig(validEnv({ IDENTITY_BIND_HOST: '0.0.0.0' })).bindHost).toBe('0.0.0.0');
    expect(() =>
      loadIdentityConfig(validEnv({ IDENTITY_BIND_HOST: '192.168.1.50' }))
    ).toThrow(/IDENTITY_BIND_HOST/);
  });

  it('enforces route allowlist (blocking upstream signup/reset/sign-out/admin) and security headers', async () => {
    const config = loadIdentityConfig(validEnv());
    await withServer(
      config,
      {
        getSession: async () => new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }),
      },
      async (baseUrl) => {
        for (const blockedPath of [
          '/api/auth/sign-up/email',
          '/api/auth/sign-out',
          '/api/auth/forget-password',
          '/api/auth/reset-password',
          '/api/auth/list-sessions',
          '/api/auth/revoke-sessions',
          '/api/auth/admin/list-users',
        ]) {
          const res = await fetch(`${baseUrl}${blockedPath}`, {
            method: 'POST',
            headers: {
              Origin: 'http://127.0.0.1:3000',
              'Content-Type': 'application/json',
            },
            body: '{}',
          });
          expect(res.status, blockedPath).toBe(404);
          expect(res.headers.get('cache-control')).toBe('no-store, private');
        }

        const getRes = await fetch(`${baseUrl}/api/auth/get-session`);
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('cache-control')).toBe('no-store, private');
        expect(getRes.headers.get('pragma')).toBe('no-cache');
        expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
      }
    );
  });

  it('enforces CSRF, exact Web origin/native scheme rules, and 16 KiB body cap across custom routes', async () => {
    const config = loadIdentityConfig(validEnv());
    await withServer(
      config,
      {
        signInEmail: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        logoutCurrent: async () => new Response(JSON.stringify({ state: 'ENDED' }), { status: 200 }),
        sessionTouch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      async (baseUrl, logs) => {
        // Untrusted Web origin rejected even if native marker header is forged
        const forgedNativeWithEvilOrigin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example',
            'x-client-origin': 'cinora://app',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email: 'secret@example.com', password: 'never-logged-password', rememberMe: false }),
        });
        expect(forgedNativeWithEvilOrigin.status).toBe(403);

        // Preflight from unknown origin rejected; exact allowlisted origin accepted
        const badPreflight = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        });
        expect(badPreflight.status).toBe(403);

        const goodPreflight = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
          method: 'OPTIONS',
          headers: { Origin: 'http://127.0.0.1:3000' },
        });
        expect(goodPreflight.status).toBe(204);
        expect(goodPreflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3000');

        // Custom routes enforce CSRF too
        const missingOriginLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(missingOriginLogout.status).toBe(403);

        const formTouch = await fetch(`${baseUrl}/api/auth/session/touch`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'a=b',
        });
        expect(formTouch.status).toBe(400);

        const validNativeLogout = await fetch(`${baseUrl}/api/auth/logout-current`, {
          method: 'POST',
          headers: {
            'x-client-origin': 'cinora://app',
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(validNativeLogout.status).toBe(200);

        // Over 16 KiB body cap returns 413 PAYLOAD_TOO_LARGE
        const oversizedPassword = 'x'.repeat(17 * 1024);
        const hugeRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email: 'a@b.com', password: oversizedPassword, rememberMe: false }),
        });
        expect(hugeRes.status).toBe(413);
        const hugeJson = (await hugeRes.json()) as { code: string };
        expect(hugeJson.code).toBe('PAYLOAD_TOO_LARGE');

        // Logger allowlist strictly excludes PII, passwords, emails, and headers
        const serializedLogs = JSON.stringify(logs);
        expect(serializedLogs).not.toContain('secret@example.com');
        expect(serializedLogs).not.toContain('never-logged-password');
        for (const entry of logs) {
          expect(Object.keys(entry).sort()).toEqual(['code', 'component', 'durationMs', 'outcome', 'step', 'ts']);
        }
      }
    );
  });
});
