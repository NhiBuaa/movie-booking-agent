import { describe, expect, it } from 'vitest';
import { createHttpsMtlsFetch } from '@platform/contracts/server/mtls-transport';
import { generateMtlsBundleInMemory } from '@platform/contracts/server/local-mtls-pki';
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
    OTP_HMAC_SECRET: 'test-otp-hmac-secret-minimum-32-chars!!',
    CLAIM_CHECK_ENCRYPTION_KEY: 'test-claim-check-encryption-key-32-chars!!',
    CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-32-chars!!',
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

  it('enforces IDENTITY_REQUIRE_MTLS=true fail-closed config, HTTPS+mTLS client CN auth, and canonical A-01/A-03 client IP forwarding (PR-25-R03 / PR-25-R06)', async () => {
    // 1. Fail-closed startup config when mTLS is required without TLS cert/key/CA
    expect(() =>
      loadIdentityConfig(validEnv({ NODE_ENV: 'production', IDENTITY_BASE_URL: 'https://identity.cinora.internal' }))
    ).toThrow(/IDENTITY_TLS_CERT_FILE/);
    expect(() =>
      loadIdentityConfig(validEnv({ IDENTITY_REQUIRE_MTLS: 'true', IDENTITY_TLS_CERT_PEM: 'only-cert' }))
    ).toThrow(/Incomplete TLS/);

    const pki = generateMtlsBundleInMemory();
    const internalKey = 'internal_key_for_mtls_and_ip_forwarding_test_32';
    const seenClientIps: Array<{ route: string; clientIp: string }> = [];
    const config = loadIdentityConfig(
      validEnv({
        NODE_ENV: 'production',
        IDENTITY_TEST_MODE: 'false',
        IDENTITY_PORT: '4443',
        IDENTITY_BASE_URL: 'https://localhost',
        IDENTITY_REQUIRE_MTLS: 'true',
        IDENTITY_TRUST_PROXY: 'false',
        INTERNAL_SERVICE_KEY: internalKey,
        IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'test_mtls_email_quota_hmac_key_min_32_chars_ok',
        IDENTITY_MFA_RECOVERY_HMAC_KEY: 'test_mtls_mfa_recovery_hmac_key_min_32_char_ok',
        IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: 'test_mtls_claim_check_encrypt_key_min_32_chars',
        IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'test_mtls_claim_check_internal_key_min_32_chr',
        IDENTITY_TRUSTED_WEB_ORIGINS: 'https://localhost',
        IDENTITY_TLS_CERT_PEM: pki['identity-service'].certPem,
        IDENTITY_TLS_KEY_PEM: pki['identity-service'].keyPem,
        IDENTITY_TLS_CA_PEM: pki.ca.certPem,
      })
    );

    const server = createIdentityHttpServer({
      config,
      handlers: {
        registerV1: async (ctx) => {
          seenClientIps.push({ route: 'register', clientIp: ctx.clientIp });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        signInEmail: async (ctx) => {
          seenClientIps.push({ route: 'sign-in', clientIp: ctx.clientIp });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const httpsBaseUrl = `https://127.0.0.1:${addr.port}`;

    try {
      // /health responds 200 over HTTPS when trusting CA (no client cert needed for liveness probe)
      const https = await import('node:https');
      const healthStatus = await new Promise<number>((resolve, reject) => {
        const req = https.request(
          `${httpsBaseUrl}/health`,
          { ca: pki.ca.certPem, rejectUnauthorized: true },
          (res) => resolve(res.statusCode ?? 0)
        );
        req.on('error', reject);
        req.end();
      });
      expect(healthStatus).toBe(200);

      // Missing client cert rejected 401 on non-health API routes
      const noClientCertStatus = await new Promise<number>((resolve, reject) => {
        const req = https.request(
          `${httpsBaseUrl}/api/auth/sign-in/email`,
          {
            method: 'POST',
            ca: pki.ca.certPem,
            rejectUnauthorized: true,
            headers: {
              Origin: 'https://localhost',
              'Content-Type': 'application/json',
            },
          },
          (res) => resolve(res.statusCode ?? 0)
        );
        req.on('error', reject);
        req.end('{}');
      });
      expect(noClientCertStatus).toBe(401);

      // Wrong client certificate CN (notification-service) rejected 401 on Web BFF route
      const notifFetch = createHttpsMtlsFetch({
        cert: pki['notification-service'].certPem,
        key: pki['notification-service'].keyPem,
        ca: pki.ca.certPem,
      });
      const wrongCnRes = await notifFetch(`${httpsBaseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          'x-internal-service-key': internalKey,
          'x-original-client-ip': '198.51.100.77',
        },
        body: '{}',
      });
      expect(wrongCnRes.status).toBe(401);

      // Valid web-bff mTLS cert + bad internal key rejected 401 before handler runs
      const bffFetch = createHttpsMtlsFetch({
        cert: pki['web-bff'].certPem,
        key: pki['web-bff'].keyPem,
        ca: pki.ca.certPem,
      });
      const badKeySignIn = await bffFetch(`${httpsBaseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          'x-internal-service-key': 'wrong_key_attempt_should_be_rejected',
          'x-original-client-ip': '198.51.100.77',
        },
        body: '{}',
      });
      expect(badKeySignIn.status).toBe(401);

      // Valid web-bff mTLS + key canonicalizes IPv4-mapped & IPv6 client IPs on both A-01 and A-03
      const okReg = await bffFetch(`${httpsBaseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          'x-internal-service-key': internalKey,
          'x-original-client-ip': '::ffff:198.51.100.77',
        },
        body: '{}',
      });
      expect(okReg.status).toBe(200);

      const okSignIn = await bffFetch(`${httpsBaseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          'x-internal-service-key': internalKey,
          'x-original-client-ip': '2001:0db8:0000:0000::0042',
        },
        body: '{}',
      });
      expect(okSignIn.status).toBe(200);

      expect(seenClientIps).toEqual([
        { route: 'register', clientIp: '198.51.100.77' },
        { route: 'sign-in', clientIp: '2001:db8::42' },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
