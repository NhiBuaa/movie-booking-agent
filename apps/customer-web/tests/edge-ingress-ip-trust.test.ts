// @vitest-environment node
import crypto from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { UNIFIED_REGISTRATION_SUCCESS_MESSAGE, UNIFIED_VERIFICATION_RESEND_MESSAGE } from '@platform/contracts';
import { describe, expect, it, vi } from 'vitest';
import { generateMtlsBundleInMemory } from '@platform/contracts/server/local-mtls-pki';
import { createAuthFacadeHandler } from '../src/server/identity-client.ts';
import { resolveIdentityTransportFetch } from '../src/server/identity-mtls-fetch.ts';
import { verifyRecoveryBffEdgeProof } from '../src/server/recovery-bff-guard.ts';
import { createRegisterBffHandler } from '../src/server/register-bff.ts';
import { handleVerificationRequestBff } from '../src/server/verification-bff.ts';

const EDGE_SECRET = 'test_edge_proxy_hmac_secret_at_least_32_chars_ok';
const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  WEB_BFF_INTERNAL_SERVICE_KEY: 'test_web_bff_service_key_min_24_chars',
  IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4001',
  EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
};

function signEdgeHeaders(params: {
  canonicalIp: string;
  tsSec: number;
  method?: string;
  pathname?: string;
  secret?: string;
}) {
  const method = (params.method ?? 'POST').toUpperCase();
  const pathname = params.pathname ?? '/api/auth/forgot-password/request';
  const sig = crypto
    .createHmac('sha256', params.secret ?? EDGE_SECRET)
    .update(`v1\n${params.tsSec}\n${params.canonicalIp}\n${method}\n${pathname}`, 'utf8')
    .digest('hex');
  return {
    'x-verified-client-ip': params.canonicalIp,
    'x-edge-proxy-timestamp': String(params.tsSec),
    'x-edge-proxy-signature': sig,
  };
}

describe('T038 — Edge Ingress HMAC Client IP Trust & Method/Path Binding (PR-25-R04)', () => {
  it('forwards the signed client IP for verification and retains the Caddy ingress check', async () => {
    vi.stubEnv('EDGE_SIGNER_REQUIRED', 'true');
    vi.stubEnv('EDGE_PROXY_HMAC_SECRET', EDGE_SECRET);
    const verificationKey = 'dedicated-a02-internal-key-at-least-32';
    vi.stubEnv('INTERNAL_SERVICE_KEY', verificationKey);
    vi.stubEnv('WEB_BFF_INTERNAL_SERVICE_KEY', BASE_ENV.WEB_BFF_INTERNAL_SERVICE_KEY);
    try {
      const pathname = '/api/auth/verification/request';
      const signed = signEdgeHeaders({
        canonicalIp: '203.0.113.88',
        tsSec: Math.floor(Date.now() / 1000),
        pathname,
      });
      const ingressKey = 'synthetic-verification-ingress-key-01';
      const forwarded: Array<{ ip: string | null; key: string | null }> = [];
      const deps = {
        identityServiceUrl: 'http://127.0.0.1:4001',
        trustProxy: true,
        ingressKey,
        fetchImpl: (async (_url, init) => {
          const upstream = new Headers(init?.headers);
          forwarded.push({ ip: upstream.get('x-original-client-ip'), key: upstream.get('x-internal-service-key') });
          return Response.json({
            accepted: true,
            message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
            cooldownSeconds: 60,
          });
        }) satisfies typeof fetch,
      };
      const send = (headers: Record<string, string>) =>
        handleVerificationRequestBff(new Request('http://localhost:3000' + pathname, {
          method: 'POST',
          headers: {
            Origin: 'http://localhost:3000',
            'Content-Type': 'application/json',
            ...headers,
          },
          body: JSON.stringify({ email: 'customer@example.test' }),
        }), deps);

      expect((await send({ ...signed, 'x-verification-ingress-key': ingressKey })).status).toBe(200);
      expect((await send({ ...signed, 'x-real-ip': '192.0.2.9' })).status).toBe(403);
      expect((await send({
        'x-verification-ingress-key': ingressKey,
        'x-real-ip': '192.0.2.9',
      })).status).toBe(503);
      expect(forwarded).toEqual([{ ip: '203.0.113.88', key: verificationKey }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts validly signed IPv4/IPv6 headers bound to method & pathname and ignores spoofed headers', () => {
    const nowSec = 1_764_500_000;
    const pathname = '/api/auth/forgot-password/request';
    const signedV4 = signEdgeHeaders({ canonicalIp: '203.0.113.88', tsSec: nowSec, method: 'POST', pathname });

    const reqV4 = new Request(`http://localhost:3000${pathname}`, {
      method: 'POST',
      headers: {
        ...signedV4,
        'x-caddy-verified-client-ip': '198.51.100.250',
        'x-forwarded-for': '10.0.0.1, 198.51.100.99',
        'x-real-ip': '192.0.2.44',
        forwarded: 'for=198.51.100.99',
        'x-request-id': 'req-edge-trust-v4',
      },
    });

    const verifiedV4 = verifyRecoveryBffEdgeProof(reqV4, BASE_ENV, nowSec + 30);
    expect(verifiedV4.ok).toBe(true);
    if (verifiedV4.ok) {
      expect(verifiedV4.canonicalClientIp).toBe('203.0.113.88');
      expect(verifiedV4.requestId).toBe('req-edge-trust-v4');
    }

    const signedV6 = signEdgeHeaders({
      canonicalIp: '2001:db8::1',
      tsSec: nowSec,
      method: 'POST',
      pathname: '/api/auth/forgot-password/confirm',
    });
    const verifiedV6 = verifyRecoveryBffEdgeProof(
      {
        headers: new Headers(signedV6),
        method: 'POST',
        pathname: '/api/auth/forgot-password/confirm',
      },
      BASE_ENV,
      nowSec
    );
    expect(verifiedV6.ok).toBe(true);
    if (verifiedV6.ok) {
      expect(verifiedV6.canonicalClientIp).toBe('2001:db8::1');
    }
  });

  it('fails closed 503 on tampered method/pathname, invalid sig, expired (>30s) or future (<0s) ts, or duplicate metadata', () => {
    const nowSec = 1_764_500_000;
    const pathname = '/api/auth/forgot-password/request';
    const signed = signEdgeHeaders({ canonicalIp: '203.0.113.88', tsSec: nowSec, method: 'POST', pathname });

    // 1. Missing verified Edge headers even when raw Caddy / XFF header is spoofed
    expect(
      verifyRecoveryBffEdgeProof(
        {
          headers: new Headers({
            'x-caddy-verified-client-ip': '203.0.113.88',
            'x-forwarded-for': '203.0.113.88',
          }),
          method: 'POST',
          pathname,
        },
        BASE_ENV,
        nowSec
      )
    ).toMatchObject({ ok: false, status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });

    // 2. Tampered HTTP method (replay POST proof on GET / PUT)
    expect(
      verifyRecoveryBffEdgeProof(
        { headers: new Headers(signed), method: 'GET', pathname },
        BASE_ENV,
        nowSec
      )
    ).toMatchObject({ ok: false, status: 503 });

    // 3. Tampered pathname (replay /request proof on /confirm)
    expect(
      verifyRecoveryBffEdgeProof(
        {
          headers: new Headers(signed),
          method: 'POST',
          pathname: '/api/auth/forgot-password/confirm',
        },
        BASE_ENV,
        nowSec
      )
    ).toMatchObject({ ok: false, status: 503 });

    // 4. Expired timestamp (> 30s skew) and future timestamp (< 0s skew)
    expect(
      verifyRecoveryBffEdgeProof(
        { headers: new Headers(signed), method: 'POST', pathname },
        BASE_ENV,
        nowSec + 31
      )
    ).toMatchObject({ ok: false, status: 503 });
    expect(
      verifyRecoveryBffEdgeProof(
        { headers: new Headers(signed), method: 'POST', pathname },
        BASE_ENV,
        nowSec - 1
      )
    ).toMatchObject({ ok: false, status: 503 });

    // 5. Forged IP or invalid signature
    const forged = new Headers(signed);
    forged.set('x-verified-client-ip', '203.0.113.89');
    expect(
      verifyRecoveryBffEdgeProof({ headers: forged, method: 'POST', pathname }, BASE_ENV, nowSec)
    ).toMatchObject({ ok: false, status: 503 });

    const badSig = new Headers(signed);
    badSig.set('x-edge-proxy-signature', '0'.repeat(64));
    expect(
      verifyRecoveryBffEdgeProof({ headers: badSig, method: 'POST', pathname }, BASE_ENV, nowSec)
    ).toMatchObject({ ok: false, status: 503 });

    // 6. Multi-value / duplicate header injection (including comma with trailing empty item)
    const injectedIp = new Headers(signed);
    injectedIp.append('x-verified-client-ip', '198.51.100.1');
    expect(
      verifyRecoveryBffEdgeProof({ headers: injectedIp, method: 'POST', pathname }, BASE_ENV, nowSec)
    ).toMatchObject({ ok: false, status: 503 });

    const injectedEmptyTs = new Headers(signed);
    injectedEmptyTs.append('x-edge-proxy-timestamp', '');
    expect(
      verifyRecoveryBffEdgeProof({ headers: injectedEmptyTs, method: 'POST', pathname }, BASE_ENV, nowSec)
    ).toMatchObject({ ok: false, status: 503 });
  });

  it('propagates verified canonical IP in A-01 & A-03 BFFs, ignores spoofed XFF/X-Real-IP, and fails closed 503 without Edge proof in Edge mode', async () => {
    const prevRequired = process.env.EDGE_SIGNER_REQUIRED;
    const prevSecret = process.env.EDGE_PROXY_HMAC_SECRET;
    const prevKey = process.env.WEB_BFF_INTERNAL_SERVICE_KEY;
    const prevUrl = process.env.IDENTITY_INTERNAL_BASE_URL;

    process.env.EDGE_SIGNER_REQUIRED = 'true';
    process.env.EDGE_PROXY_HMAC_SECRET = EDGE_SECRET;
    process.env.WEB_BFF_INTERNAL_SERVICE_KEY = BASE_ENV.WEB_BFF_INTERNAL_SERVICE_KEY;
    process.env.IDENTITY_INTERNAL_BASE_URL = 'http://127.0.0.1:4010';

    const capturedCalls: Array<{ url: string; headers: Headers }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      capturedCalls.push({ url, headers });
      if (url.endsWith('/api/v1/identity/register')) {
        return Response.json({ success: true, message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE }, { status: 200 });
      }
      return Response.json(
        {
          code: 'INVALID_CREDENTIALS',
          message: 'Email hoặc mật khẩu không đúng.',
        },
        { status: 401 }
      );
    };

    try {
      const regHandler = createRegisterBffHandler({
        identityBaseUrl: 'http://127.0.0.1:4010',
        trustedWebOrigins: ['https://cinora.vn'],
        fetchImpl: mockFetch,
      });
      const authHandler = createAuthFacadeHandler({
        identityBaseUrl: 'http://127.0.0.1:4010',
        trustedWebOrigins: ['https://cinora.vn'],
        fetchImpl: mockFetch,
      });

      const nowSec = Math.floor(Date.now() / 1000);

      // 1. Missing Edge proof direct to A-01 & A-03 -> 503 SERVICE_UNAVAILABLE, ZERO upstream calls
      const unverifiedReg = await regHandler(
        new Request('https://cinora.vn/api/auth/register', {
          method: 'POST',
          headers: {
            origin: 'https://cinora.vn',
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.200',
            'x-real-ip': '198.51.100.201',
          },
          body: JSON.stringify({
            fullName: 'Nguyen Van A',
            email: 'a@example.com',
            password: 'CinoraPassphrase2026!',
          }),
        })
      );
      expect(unverifiedReg.status).toBe(503);

      const unverifiedLogin = await authHandler(
        new Request('https://cinora.vn/api/auth/sign-in/email', {
          method: 'POST',
          headers: {
            origin: 'https://cinora.vn',
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.200',
          },
          body: JSON.stringify({
            email: 'a@example.com',
            password: 'CinoraPassphrase2026!',
            rememberMe: false,
          }),
        }),
        ['sign-in', 'email']
      );
      expect(unverifiedLogin.status).toBe(503);
      expect(capturedCalls).toHaveLength(0);

      // 2. Signed Edge proof -> forwards canonical X-Original-Client-IP & drops X-Forwarded-For across both A-01 and A-03
      const regSigned = signEdgeHeaders({
        canonicalIp: '203.0.113.70',
        tsSec: nowSec,
        method: 'POST',
        pathname: '/api/auth/register',
      });
      const okReg = await regHandler(
        new Request('https://cinora.vn/api/auth/register', {
          method: 'POST',
          headers: {
            origin: 'https://cinora.vn',
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.99',
            'x-real-ip': '198.51.100.88',
            ...regSigned,
          },
          body: JSON.stringify({
            fullName: 'Nguyen Van A',
            email: 'a@example.com',
            password: 'CinoraPassphrase2026!',
          }),
        })
      );
      expect(okReg.status).toBe(200);
      expect(capturedCalls[0]!.headers.get('x-original-client-ip')).toBe('203.0.113.70');
      expect(capturedCalls[0]!.headers.get('x-internal-service-key')).toBe(BASE_ENV.WEB_BFF_INTERNAL_SERVICE_KEY);
      expect(capturedCalls[0]!.headers.get('x-forwarded-for')).toBeNull();

      const loginSigned = signEdgeHeaders({
        canonicalIp: '2001:db8::42',
        tsSec: nowSec,
        method: 'POST',
        pathname: '/api/auth/sign-in/email',
      });
      const loginRes = await authHandler(
        new Request('https://cinora.vn/api/auth/sign-in/email', {
          method: 'POST',
          headers: {
            origin: 'https://cinora.vn',
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.99',
            ...loginSigned,
          },
          body: JSON.stringify({
            email: 'a@example.com',
            password: 'CinoraPassphrase2026!',
            rememberMe: false,
          }),
        }),
        ['sign-in', 'email']
      );
      expect(loginRes.status).toBe(401);
      expect(capturedCalls[1]!.headers.get('x-original-client-ip')).toBe('2001:db8::42');
      expect(capturedCalls[1]!.headers.get('x-internal-service-key')).toBe(BASE_ENV.WEB_BFF_INTERNAL_SERVICE_KEY);
      expect(capturedCalls[1]!.headers.get('x-forwarded-for')).toBeNull();
    } finally {
      if (prevRequired === undefined) delete process.env.EDGE_SIGNER_REQUIRED;
      else process.env.EDGE_SIGNER_REQUIRED = prevRequired;
      if (prevSecret === undefined) delete process.env.EDGE_PROXY_HMAC_SECRET;
      else process.env.EDGE_PROXY_HMAC_SECRET = prevSecret;
      if (prevKey === undefined) delete process.env.WEB_BFF_INTERNAL_SERVICE_KEY;
      else process.env.WEB_BFF_INTERNAL_SERVICE_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.IDENTITY_INTERNAL_BASE_URL;
      else process.env.IDENTITY_INTERNAL_BASE_URL = prevUrl;
    }
  });

  it('enforces real HTTPS+mTLS transport in production and rejects plain HTTP or missing client certs (PR-25-R03)', async () => {
    const pki = generateMtlsBundleInMemory();
    const seenCerts: Array<{ authorized: boolean; cn?: string }> = [];
    const srv = https.createServer(
      {
        cert: pki['identity-service'].certPem,
        key: pki['identity-service'].keyPem,
        ca: pki.ca.certPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (req, res) => {
        const sock = req.socket as import('node:tls').TLSSocket;
        const rawCn = sock.getPeerCertificate()?.subject?.CN;
        seenCerts.push({ authorized: sock.authorized, cn: Array.isArray(rawCn) ? rawCn[0] : rawCn });
        if (!sock.authorized) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'UNAUTHORIZED_INTERNAL_CALL' }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': ['a=1; HttpOnly', 'b=2; Secure'],
        });
        res.end(JSON.stringify({ ok: true }));
      }
    );

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    try {
      // Production non-loopback plain http:// fails closed
      expect(() =>
        resolveIdentityTransportFetch({
          identityBaseUrl: 'http://identity-service:4010',
          env: { NODE_ENV: 'production' },
        })
      ).toThrow(/https:\/\//);

      // Required mTLS without certs fails closed
      expect(() =>
        resolveIdentityTransportFetch({
          identityBaseUrl: `https://127.0.0.1:${port}`,
          env: { NODE_ENV: 'production', IDENTITY_MTLS_REQUIRED: 'true' },
        })
      ).toThrow(/IDENTITY_MTLS_CERT_FILE/);

      // Real mTLS fetch succeeds with CN=web-bff and preserves multiple Set-Cookie headers
      const mtlsFetch = resolveIdentityTransportFetch({
        identityBaseUrl: `https://127.0.0.1:${port}`,
        env: { NODE_ENV: 'production', IDENTITY_MTLS_REQUIRED: 'true' },
        tls: {
          cert: pki['web-bff'].certPem,
          key: pki['web-bff'].keyPem,
          ca: pki.ca.certPem,
        },
      });
      const res = await mtlsFetch(`https://127.0.0.1:${port}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual(['a=1; HttpOnly', 'b=2; Secure']);
      expect(seenCerts[0]).toEqual({ authorized: true, cn: 'web-bff' });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
