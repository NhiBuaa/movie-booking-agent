// @vitest-environment node
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  buildEdgeProxySigningMessage,
  EDGE_PROXY_CADDY_VERIFIED_IP_HEADER,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
  normalizeCanonicalIpLiteral,
} from '@platform/contracts';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST as postConfirm } from '../src/app/api/auth/forgot-password/confirm/route.ts';
import { POST as postRequest } from '../src/app/api/auth/forgot-password/request/route.ts';
import { POST as postResend } from '../src/app/api/auth/forgot-password/resend/route.ts';
import { POST as postVerifyOtp } from '../src/app/api/auth/forgot-password/verify-otp/route.ts';

const EDGE_SECRET = 'test_edge_proxy_hmac_secret_at_least_32_chars_ok';
const BFF_KEY = 'test_web_bff_service_key_min_24_chars';

type RouteCase = {
  name: string;
  pathname: string;
  handler: (req: NextRequest) => Promise<Response>;
  validBody: Record<string, unknown>;
  upstreamPath: string;
};

const ROUTE_CASES: RouteCase[] = [
  {
    name: 'request',
    pathname: '/api/auth/forgot-password/request',
    handler: postRequest,
    validBody: { email: 'alice@cinora.vn' },
    upstreamPath: '/api/v1/identity/password-recovery/request',
  },
  {
    name: 'resend',
    pathname: '/api/auth/forgot-password/resend',
    handler: postResend,
    validBody: { email: 'alice@cinora.vn' },
    upstreamPath: '/api/v1/identity/password-recovery/resend',
  },
  {
    name: 'verify-otp',
    pathname: '/api/auth/forgot-password/verify-otp',
    handler: postVerifyOtp,
    validBody: { email: 'alice@cinora.vn', otpCode: '012345' },
    upstreamPath: '/api/v1/identity/password-recovery/verify-otp',
  },
  {
    name: 'confirm',
    pathname: '/api/auth/forgot-password/confirm',
    handler: postConfirm,
    validBody: {
      resetGrantToken: 'rgt_abcdefghijklmnopqrstuvwxyz123456',
      newPassword: 'CinoraStrongPassword#2026',
      confirmPassword: 'CinoraStrongPassword#2026',
    },
    upstreamPath: '/api/v1/identity/password-recovery/confirm',
  },
];

function signEdgeHeaders(pathname: string, canonicalIp = '203.0.113.55') {
  const tsSec = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac('sha256', EDGE_SECRET)
    .update(`v1\n${tsSec}\n${canonicalIp}\nPOST\n${pathname}`, 'utf8')
    .digest('hex');
  return {
    'x-verified-client-ip': canonicalIp,
    'x-edge-proxy-timestamp': String(tsSec),
    'x-edge-proxy-signature': sig,
  };
}

describe('PR-25-R01 & PR-25-R03/R04 — Recovery BFF Browser Security & Full Edge Ingress Topology', () => {
  let mockIdentityServer: http.Server;
  let identityPort = 0;
  let capturedUpstreamCalls: Array<{
    path: string | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> = [];

  let prevIdentityUrl: string | undefined;
  let prevInternalKey: string | undefined;
  let prevEdgeSecret: string | undefined;
  let prevAllowedOrigins: string | undefined;

  beforeAll(async () => {
    mockIdentityServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedUpstreamCalls.push({
          path: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });

        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('set-cookie', 'better-auth.session_token=must_never_leak; Path=/');

        if (req.url?.endsWith('/verify-otp')) {
          res.end(
            JSON.stringify({
              success: true,
              verified: true,
              resetGrantToken: 'rgt_abcdefghijklmnopqrstuvwxyz123456',
              grantExpiresAt: '2026-12-01T23:59:59.000Z',
            })
          );
          return;
        }
        if (req.url?.endsWith('/confirm')) {
          res.end(
            JSON.stringify({
              success: true,
              message: 'internal_sentinel_should_be_rewritten',
              identityPasswordUpdated: true,
              identitySessionsRevoked: true,
              coreSyncStatus: 'PENDING_PROPAGATION',
              nextStep: 'SIGN_IN_REQUIRED',
              revokedClientSessionMatched: true,
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            success: true,
            message: 'internal_accepted_should_be_rewritten',
            cooldownSeconds: 60,
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockIdentityServer.listen(0, '127.0.0.1', resolve));
    identityPort = (mockIdentityServer.address() as AddressInfo).port;

    prevIdentityUrl = process.env.IDENTITY_INTERNAL_BASE_URL;
    prevInternalKey = process.env.WEB_BFF_INTERNAL_SERVICE_KEY;
    prevEdgeSecret = process.env.EDGE_PROXY_HMAC_SECRET;
    prevAllowedOrigins = process.env.WEB_ALLOWED_ORIGINS;

    process.env.IDENTITY_INTERNAL_BASE_URL = `http://127.0.0.1:${identityPort}`;
    process.env.WEB_BFF_INTERNAL_SERVICE_KEY = BFF_KEY;
    process.env.EDGE_PROXY_HMAC_SECRET = EDGE_SECRET;
    process.env.WEB_ALLOWED_ORIGINS = 'https://cinora.vn';
  });

  beforeEach(() => {
    capturedUpstreamCalls = [];
  });

  afterAll(async () => {
    const restoreEnv = (key: string, prev: string | undefined) => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    };
    restoreEnv('IDENTITY_INTERNAL_BASE_URL', prevIdentityUrl);
    restoreEnv('WEB_BFF_INTERNAL_SERVICE_KEY', prevInternalKey);
    restoreEnv('EDGE_PROXY_HMAC_SECRET', prevEdgeSecret);
    restoreEnv('WEB_ALLOWED_ORIGINS', prevAllowedOrigins);

    await new Promise<void>((resolve) => mockIdentityServer.close(() => resolve()));
  });

  it('allows trusted origin + same-origin + application/json + valid Edge proof on all 4 recovery routes and sanitizes response', async () => {
    for (const tc of ROUTE_CASES) {
      const req = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json; charset=utf-8',
          ...(tc.name === 'confirm' ? { cookie: 'better-auth.session_token=old.sig' } : {}),
          ...signEdgeHeaders(tc.pathname),
        },
        body: JSON.stringify(tc.validBody),
      });

      const res = await tc.handler(req);
      expect(res.status, tc.name).toBe(200);
      expect(res.headers.get('referrer-policy'), tc.name).toBe('no-referrer');
      expect(res.headers.get('cache-control'), tc.name).toBe('no-store, no-cache, must-revalidate');
      expect(res.headers.get('set-cookie'), tc.name).toBeNull();

      const body = (await res.json()) as Record<string, unknown>;
      if (tc.name === 'confirm') {
        expect(body.currentClientSessionInvalidated).toBe(true);
        expect(body).not.toHaveProperty('revokedClientSessionMatched');
        expect(String(body.message)).not.toContain('internal_sentinel');
      }
    }

    expect(capturedUpstreamCalls).toHaveLength(4);
    for (let i = 0; i < ROUTE_CASES.length; i += 1) {
      const call = capturedUpstreamCalls[i]!;
      expect(call.path).toBe(ROUTE_CASES[i]!.upstreamPath);
      expect(call.headers['x-original-client-ip']).toBe('203.0.113.55');
      expect(call.headers['x-internal-service-key']).toBe(BFF_KEY);
      expect(call.headers.origin).toBeUndefined();
    }
  });

  it('rejects untrusted origin, missing origin, cross-site Sec-Fetch-Site, and unsupported Content-Type with ZERO Identity calls across all 4 routes', async () => {
    for (const tc of ROUTE_CASES) {
      const validEdge = signEdgeHeaders(tc.pathname);

      // 1. Untrusted Origin (even with valid Edge proof)
      const untrusted = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          ...validEdge,
        },
        body: JSON.stringify(tc.validBody),
      });
      const resUntrusted = await tc.handler(untrusted);
      expect(resUntrusted.status, `${tc.name} untrusted origin`).toBe(403);
      expect(resUntrusted.headers.get('referrer-policy')).toBe('no-referrer');
      expect(resUntrusted.headers.get('cache-control')).toContain('no-store');

      // 2. Missing Origin (even with valid Edge proof)
      const missingOrigin = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...validEdge,
        },
        body: JSON.stringify(tc.validBody),
      });
      expect((await tc.handler(missingOrigin)).status, `${tc.name} missing origin`).toBe(403);

      // 3. Cross-site Sec-Fetch-Site (even with trusted Origin + valid Edge proof)
      const crossSite = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
          ...validEdge,
        },
        body: JSON.stringify(tc.validBody),
      });
      expect((await tc.handler(crossSite)).status, `${tc.name} cross-site`).toBe(403);

      // 4. Unsupported or missing Content-Type (never read/coerce body as JSON!)
      const missingCtReq = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'sec-fetch-site': 'same-origin',
          ...validEdge,
        },
        body: new Uint8Array([123, 125]),
      });
      expect((await tc.handler(missingCtReq)).status, `${tc.name} missing Content-Type`).toBe(415);

      for (const badType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
        const badCtReq = new NextRequest(`https://cinora.vn${tc.pathname}`, {
          method: 'POST',
          headers: {
            origin: 'https://cinora.vn',
            'sec-fetch-site': 'same-origin',
            'content-type': badType,
            ...validEdge,
          },
          body: 'email=alice@cinora.vn',
        });
        const resBadCt = await tc.handler(badCtReq);
        expect(resBadCt.status, `${tc.name} ${badType}`).toBe(415);
        expect(resBadCt.headers.get('cache-control')).toContain('no-store');
      }

      // 5. Missing Edge proof (direct-to-BFF) -> fail-closed 503
      const directBff = new NextRequest(`https://cinora.vn${tc.pathname}`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'content-type': 'application/json',
        },
        body: JSON.stringify(tc.validBody),
      });
      expect((await tc.handler(directBff)).status, `${tc.name} direct BFF`).toBe(503);
    }

    expect(capturedUpstreamCalls).toHaveLength(0);
  });

  it('exercises live HTTP Edge hop -> Recovery BFF -> Identity Server end-to-end topology and fail-closed gates', async () => {
    // Downstream Next.js BFF server executing the real App Router handlers
    const bffServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const url = `https://cinora.vn${req.url ?? '/'}`;
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) hdrs.append(k, item);
          } else if (typeof v === 'string') {
            hdrs.set(k, v);
          }
        }
        const nextReq = new NextRequest(url, {
          method: req.method,
          headers: hdrs,
          body: Buffer.concat(chunks),
        });
        const matched = ROUTE_CASES.find((c) => c.pathname === nextReq.nextUrl.pathname);
        if (!matched) {
          res.writeHead(404).end();
          return;
        }
        const bffRes = await matched.handler(nextReq);
        const outHeaders: Record<string, string> = {};
        bffRes.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });
        res.writeHead(bffRes.status, outHeaders);
        res.end(await bffRes.text());
      });
    });

    await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
    const bffPort = (bffServer.address() as AddressInfo).port;

    // Trusted Caddy -> Edge Signer forwarder hop implementing exact H6 contract semantics
    const edgeHopServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const caddyIp = req.headers[EDGE_PROXY_CADDY_VERIFIED_IP_HEADER.toLowerCase()];
        const canonicalIp =
          typeof caddyIp === 'string' && !caddyIp.includes(',')
            ? normalizeCanonicalIpLiteral(caddyIp)
            : null;
        const tsSec = Math.floor(Date.now() / 1000);
        const pathname = new URL(req.url ?? '/', 'http://edge.internal').pathname;
        const method = (req.method ?? 'POST').toUpperCase();
        const signingMsg = canonicalIp
          ? buildEdgeProxySigningMessage({ timestampUtcSeconds: tsSec, canonicalIp, method, pathname })
          : null;
        if (!signingMsg || !canonicalIp) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'SERVICE_UNAVAILABLE' }));
          return;
        }
        const sig = crypto.createHmac('sha256', EDGE_SECRET).update(signingMsg, 'utf8').digest('hex');
        const forwardHeaders = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          const lower = k.toLowerCase();
          if (lower === 'host' || lower === EDGE_PROXY_CADDY_VERIFIED_IP_HEADER.toLowerCase()) continue;
          if (typeof v === 'string') forwardHeaders.set(lower, v);
        }
        forwardHeaders.set(EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER, canonicalIp);
        forwardHeaders.set(EDGE_PROXY_TIMESTAMP_HEADER, String(tsSec));
        forwardHeaders.set(EDGE_PROXY_SIGNATURE_HEADER, sig);

        const upstreamRes = await fetch(`http://127.0.0.1:${bffPort}${req.url ?? '/'}`, {
          method,
          headers: forwardHeaders,
          body: Buffer.concat(chunks),
        });
        res.writeHead(upstreamRes.status, {
          'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
        });
        res.end(await upstreamRes.text());
      });
    });

    await new Promise<void>((resolve) => edgeHopServer.listen(0, '127.0.0.1', resolve));
    const edgePort = (edgeHopServer.address() as AddressInfo).port;

    try {
      // Valid Caddy-verified IP -> Edge Hop -> Recovery BFF -> Identity
      const okRes = await fetch(`http://127.0.0.1:${edgePort}/api/auth/forgot-password/request`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': '2001:0db8::0009',
        },
        body: JSON.stringify({ email: 'alice@cinora.vn' }),
      });
      expect(okRes.status).toBe(200);
      expect(capturedUpstreamCalls).toHaveLength(1);
      expect(capturedUpstreamCalls[0]!.headers['x-original-client-ip']).toBe('2001:db8::9');

      // Missing Caddy verified header -> Edge Hop rejects 503 with ZERO BFF / Identity calls
      const failEdgeRes = await fetch(`http://127.0.0.1:${edgePort}/api/auth/forgot-password/request`, {
        method: 'POST',
        headers: {
          origin: 'https://cinora.vn',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'alice@cinora.vn' }),
      });
      expect(failEdgeRes.status).toBe(503);
      expect(capturedUpstreamCalls).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => edgeHopServer.close(() => resolve()));
      await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    }
  });
});
