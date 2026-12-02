// @vitest-environment node
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
} from '@platform/contracts';
import { createTestIdentityCertificate } from '../../../services/identity-service/tests/helpers/tls-certificate.ts';
import { resolveServerAuthContext } from '../src/server/auth-context.ts';
import { createAuthFacadeHandler } from '../src/server/identity-client.ts';
import { resolveIdentityTransportFetch } from '../src/server/identity-mtls-fetch.ts';
import { createRegisterBffHandler } from '../src/server/register-bff.ts';
import { handleVerificationRequestBff } from '../src/server/verification-bff.ts';

const ORIGIN = 'https://customer.example.test';
const BFF_KEY = 'synthetic_internal_key_at_least_32_characters';
const EDGE_SECRET = 'synthetic_edge_hmac_secret_at_least_32_characters';
const cookie = 'better-auth.session_token=test.fixture';
const verifiedSnapshot = {
  user: {
    id: '01955000-0000-7000-8000-000000000001',
    email: 'fixture@example.test',
    name: 'Test fixture',
    emailVerified: true,
    accountStatus: 'ACTIVE',
  },
  session: {
    id: '01955000-0000-7000-8000-000000000010',
    mode: 'STANDARD',
    expiresAt: '2030-01-01T06:00:00Z',
    absoluteExpiresAt: '2030-01-01T12:00:00Z',
  },
};

function signedHeaders(method: string, pathname: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const ip = '203.0.113.10';
  return {
    'x-verified-client-ip': ip,
    'x-edge-proxy-timestamp': String(timestamp),
    'x-edge-proxy-signature': createHmac('sha256', EDGE_SECRET)
      .update(['v1', timestamp, ip, method, pathname].join('\n'))
      .digest('hex'),
  };
}

function webPost(path: string, body: unknown) {
  return new Request(ORIGIN + path, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...signedHeaders('POST', path) },
    body: JSON.stringify(body),
  });
}

async function runAgainstTlsFixture(
  mismatch: 'none' | 'ca' | 'hostname' | 'missing-ca' | 'common-name',
  check: (baseUrl: string, observed: string[]) => Promise<void>
) {
  const dir = mkdtempSync(join(tmpdir(), 'cinora-identity-web-tls-'));
  const hostname = mismatch === 'common-name' ? 'localhost' : '127.0.0.1';
  const identity = createTestIdentityCertificate({
    dnsNames: mismatch === 'common-name' ? [] : ['localhost'],
    includeLoopbackIp: mismatch !== 'hostname' && mismatch !== 'common-name',
  });
  const client = createTestIdentityCertificate();
  const caFile = join(dir, 'ca.pem');
  writeFileSync(caFile, mismatch === 'ca' ? createTestIdentityCertificate().cert : identity.cert);
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('EDGE_SIGNER_REQUIRED', 'true');
  vi.stubEnv('EDGE_PROXY_HMAC_SECRET', EDGE_SECRET);
  vi.stubEnv('WEB_ALLOWED_ORIGINS', ORIGIN);
  vi.stubEnv('WEB_BFF_INTERNAL_SERVICE_KEY', BFF_KEY);
  vi.stubEnv('IDENTITY_MTLS_REQUIRED', 'true');
  vi.stubEnv('IDENTITY_MTLS_CERT_PEM', client.cert);
  vi.stubEnv('IDENTITY_MTLS_KEY_PEM', client.key);
  vi.stubEnv('IDENTITY_MTLS_CA_FILE', mismatch === 'missing-ca' ? undefined : caFile);
  vi.stubEnv('TRUST_PROXY', 'false');
  const observed: string[] = [];
  const server = createServer({
    ...identity,
    ca: client.cert,
    requestCert: true,
    rejectUnauthorized: true,
  }, (request, response) => {
    observed.push(request.url ?? '');
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    switch (request.url) {
      case '/api/auth/get-session':
        expect(request.headers.cookie).toBe(cookie);
        response.setHeader('Set-Cookie', ['cookieA=1; Secure', 'cookieB=2; Secure']);
        response.end(JSON.stringify(verifiedSnapshot));
        break;
      case '/api/v1/identity/register':
        expect(request.headers['x-internal-service-key']).toBe(BFF_KEY);
        response.end(JSON.stringify({
          success: true,
          message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
        }));
        break;
      case '/api/v1/identity/email-verification/request':
        expect(request.headers['x-internal-service-key']).toBe(BFF_KEY);
        response.end(JSON.stringify({
          accepted: true,
          message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
          cooldownSeconds: 60,
        }));
        break;
      case '/test/large-response':
        // Exercise the stream limit independently of a declared Content-Length.
        response.write('x'.repeat(64 * 1024));
        response.end('x');
        break;
      case '/test/stalled-response':
        response.write('{"user":');
        break;
      default:
        response.writeHead(404).end();
    }
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
    await check(`https://${hostname}:${(server.address() as AddressInfo).port}`, observed);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    rmSync(caFile, { force: true });
    rmdirSync(dir);
  }
}

describe('Production Customer Web TLS to Identity', () => {
  it('uses the provisioned CA for session, registration, verification and booking authorization', async () => {
    await runAgainstTlsFixture('none', async (identityBaseUrl, observed) => {
      const facade = createAuthFacadeHandler({ identityBaseUrl });
      const session = await facade(
        new Request(ORIGIN + '/api/auth/get-session', {
          headers: { cookie, ...signedHeaders('GET', '/api/auth/get-session') },
        }),
        ['get-session']
      );
      expect(session.status).toBe(200);
      expect(session.headers.getSetCookie()).toEqual(['cookieA=1; Secure', 'cookieB=2; Secure']);

      const register = createRegisterBffHandler({
        identityBaseUrl,
        internalServiceKey: BFF_KEY,
        trustedWebOrigins: [ORIGIN],
      });
      expect((await register(webPost('/api/auth/register', {
        fullName: 'Test fixture',
        email: 'fixture@example.test',
        password: 'long synthetic passphrase 04',
        phone: '0912345678',
      }))).status).toBe(200);

      const verification = await handleVerificationRequestBff(
        webPost('/api/auth/verification/request', { email: 'fixture@example.test' }),
        { identityServiceUrl: identityBaseUrl, internalServiceKey: BFF_KEY }
      );
      expect(verification.status).toBe(200);

      const booking = await resolveServerAuthContext(
        new Request(ORIGIN + '/api/hold', { headers: { cookie } }),
        'mutate',
        { identityBaseUrl }
      );
      expect(booking.ok).toBe(true);
      expect(observed).toEqual([
        '/api/auth/get-session',
        '/api/v1/identity/register',
        '/api/v1/identity/email-verification/request',
        '/api/auth/get-session',
      ]);
    });
  });

  it.each(['ca', 'hostname', 'missing-ca', 'common-name'] as const)('fails before HTTP with an invalid %s', async (mismatch) => {
    await runAgainstTlsFixture(mismatch, async (identityServiceUrl, observed) => {
      const response = await handleVerificationRequestBff(
        webPost('/api/auth/verification/request', { email: 'fixture@example.test' }),
        { identityServiceUrl, internalServiceKey: BFF_KEY }
      );
      expect(response.status).toBe(503);
      expect(observed).toEqual([]);
    });
  });

  it('rejects a plaintext upstream in production before making a request', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('TRUST_PROXY', 'false');
    try {
      const fetchImpl = vi.fn(async () => Response.json({
        accepted: true,
        message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
        cooldownSeconds: 60,
      }));
      const response = await handleVerificationRequestBff(
        webPost('/api/auth/verification/request', { email: 'fixture@example.test' }),
        { identityServiceUrl: 'http://127.0.0.1:4010', internalServiceKey: BFF_KEY, fetchImpl }
      );
      expect(response.status).toBe(503);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects a streamed Identity response above 64 KiB', async () => {
    await runAgainstTlsFixture('none', async (baseUrl) => {
      const fetchIdentity = resolveIdentityTransportFetch({ identityBaseUrl: baseUrl });
      await expect(fetchIdentity(baseUrl + '/test/large-response', {}))
        .rejects.toThrow('Identity response exceeded its size limit.');
    });
  });

  it('cancels a stalled Identity response body after receiving headers', async () => {
    await runAgainstTlsFixture('none', async (baseUrl, observed) => {
      const controller = new AbortController();
      const fetchIdentity = resolveIdentityTransportFetch({ identityBaseUrl: baseUrl });
      const result = expect(fetchIdentity(baseUrl + '/test/stalled-response', { signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(observed).toContain('/test/stalled-response'));
      controller.abort();
      await result;
    });
  });
});
