import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isEdgeSignerPeerAllowed, loadEdgeSignerConfig } from '../src/config/env.ts';
import { startEdgeProxyServer } from '../src/proxy-server.ts';

const EDGE_SECRET = 'edge_signer_proxy_test_secret_32_characters_ok';

function expectedSig(ip: string, tsSec: string, method = 'POST', pathname = '/api/auth/forgot-password/request'): string {
  return crypto
    .createHmac('sha256', EDGE_SECRET)
    .update(`v1\n${tsSec}\n${ip}\n${method}\n${pathname}`, 'utf8')
    .digest('hex');
}

function sendRawNodeHttp(
  urlStr: string,
  options: {
    method?: string;
    headers?: http.OutgoingHttpHeaders;
    body?: string;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method: options.method ?? 'POST',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('edge-signer direct dev mode & trusted Caddy fail-closed boundaries (PR-25-R02 / PR-25-R04)', () => {
  let upstreamServer: http.Server;
  let upstreamPort = 0;
  let upstreamCallCount = 0;
  let devProxyHandle: Awaited<ReturnType<typeof startEdgeProxyServer>>;

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      upstreamCallCount += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/; HttpOnly']);
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstreamServer.address() as AddressInfo).port;

    devProxyHandle = await startEdgeProxyServer({
      NODE_ENV: 'development',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'false',
    });
  });

  beforeEach(() => {
    upstreamCallCount = 0;
  });

  afterAll(async () => {
    await devProxyHandle?.close();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  it('direct dev mode strips spoofable headers and binds HMAC proof to socket peer, method, and pathname', async () => {
    const response = await fetch(`${devProxyHandle.baseUrl}/api/auth/forgot-password/request?foo=ignored`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.99',
        'x-verified-client-ip': '203.0.113.99',
        'x-edge-proxy-timestamp': '123',
        'x-edge-proxy-signature': 'deadbeef',
        'x-edge-client-ip-ts': '123',
        'x-edge-client-ip-sig': 'deadbeef',
        'x-original-client-ip': '203.0.113.99',
        'x-forwarded-for': '203.0.113.99',
        'cf-connecting-ip': '203.0.113.99',
      },
      body: JSON.stringify({ email: 'verified.customer@test.cinora.local' }),
    });

    expect(response.status).toBe(200);
    expect(upstreamCallCount).toBe(1);
    expect(response.headers.getSetCookie()).toEqual([
      'a=1; Path=/',
      'b=2; Path=/; HttpOnly',
    ]);

    const echoed = (await response.json()) as {
      method: string;
      headers: Record<string, string | undefined>;
      body: string;
    };
    expect(echoed.method).toBe('POST');
    expect(echoed.headers['x-forwarded-for']).toBeUndefined();
    expect(echoed.headers['cf-connecting-ip']).toBeUndefined();
    expect(echoed.headers['x-caddy-verified-client-ip']).toBeUndefined();
    expect(echoed.headers['x-original-client-ip']).toBeUndefined();
    expect(echoed.headers['x-verified-client-ip']).toBe('127.0.0.1');
    const ts = echoed.headers['x-edge-proxy-timestamp']!;
    expect(echoed.headers['x-edge-proxy-signature']).toBe(
      expectedSig('127.0.0.1', ts, 'POST', '/api/auth/forgot-password/request')
    );
    expect(echoed.body).toContain('verified.customer@test.cinora.local');
  });

  it('blocks legacy reset and sign-up endpoints with 404 and zero upstream calls', async () => {
    for (const p of ['/reset-password', '/auth/forgot-password/reset/tok123', '/api/auth/reset-password']) {
      const r = await fetch(`${devProxyHandle.baseUrl}${p}`);
      expect(r.status).toBe(404);
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    }
    expect(upstreamCallCount).toBe(0);
  });

  it('enforces CIDR peer matching and rejects insecure production config in env loader', () => {
    const cfg = loadEdgeSignerConfig({
      NODE_ENV: 'production',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '172.16.0.0/12, 2001:db8:abcd::/48',
    });
    expect(cfg.trustCaddyHeader).toBe(true);
    expect(isEdgeSignerPeerAllowed('172.18.0.7', cfg.allowedPeerBlockList)).toBe(true);
    expect(isEdgeSignerPeerAllowed('::ffff:172.31.255.10', cfg.allowedPeerBlockList)).toBe(true);
    expect(isEdgeSignerPeerAllowed('10.0.0.5', cfg.allowedPeerBlockList)).toBe(false);
    expect(isEdgeSignerPeerAllowed('2001:db8:abcd:0012::1', cfg.allowedPeerBlockList)).toBe(true);
    expect(isEdgeSignerPeerAllowed('2001:db8:ffff::1', cfg.allowedPeerBlockList)).toBe(false);

    expect(() =>
      loadEdgeSignerConfig({
        NODE_ENV: 'production',
        EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
        EDGE_SIGNER_TRUST_CADDY_HEADER: 'false',
        EDGE_SIGNER_ALLOWED_PEER_CIDRS: '172.16.0.0/12',
      })
    ).toThrow();

    expect(() =>
      loadEdgeSignerConfig({
        NODE_ENV: 'production',
        EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
        EDGE_SIGNER_ALLOWED_PEER_CIDRS: '0.0.0.0/0',
      })
    ).toThrow();

    expect(() =>
      loadEdgeSignerConfig({
        NODE_ENV: 'production',
        EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
        EDGE_SIGNER_ALLOWED_PEER_CIDRS: '172.16.0.0/12,10.0.0.0/8,192.168.0.0/16',
      })
    ).toThrow(/too broad|RFC1918/);

    const narrowIngress = loadEdgeSignerConfig({
      NODE_ENV: 'production',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '172.29.10.2/32',
    });
    expect(isEdgeSignerPeerAllowed('172.29.10.2', narrowIngress.allowedPeerBlockList)).toBe(true);
    // Reject unauthorized peer even on the exact same private ingress subnet or backend bridge subnet
    expect(isEdgeSignerPeerAllowed('172.29.10.4', narrowIngress.allowedPeerBlockList)).toBe(false);
    expect(isEdgeSignerPeerAllowed('172.29.20.2', narrowIngress.allowedPeerBlockList)).toBe(false);
    expect(isEdgeSignerPeerAllowed('172.29.30.5', narrowIngress.allowedPeerBlockList)).toBe(false);
  });

  it('trusted Caddy mode accepts valid CIDR peer + single X-Caddy-Verified-Client-IP and signs canonical IP', async () => {
    const trustedProxy = await startEdgeProxyServer({
      NODE_ENV: 'test',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'true',
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '127.0.0.0/8',
    });

    try {
      const response = await fetch(`${trustedProxy.baseUrl}/api/auth/forgot-password/verify-otp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': '::ffff:198.51.100.42',
          'x-forwarded-for': '203.0.113.1',
        },
        body: JSON.stringify({ email: 'a@cinora.vn', otpCode: '012345' }),
      });

      expect(response.status).toBe(200);
      expect(upstreamCallCount).toBe(1);
      const echoed = (await response.json()) as {
        headers: Record<string, string | undefined>;
      };
      expect(echoed.headers['x-caddy-verified-client-ip']).toBeUndefined();
      expect(echoed.headers['x-forwarded-for']).toBeUndefined();
      expect(echoed.headers['x-verified-client-ip']).toBe('198.51.100.42');
      const ts = echoed.headers['x-edge-proxy-timestamp']!;
      expect(echoed.headers['x-edge-proxy-signature']).toBe(
        expectedSig('198.51.100.42', ts, 'POST', '/api/auth/forgot-password/verify-otp')
      );
    } finally {
      await trustedProxy.close();
    }
  });

  it('trusted Caddy mode fails closed 503 with ZERO upstream calls for untrusted peer and missing/empty/duplicate/invalid headers', async () => {
    const untrustedPeerProxy = await startEdgeProxyServer({
      NODE_ENV: 'test',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'true',
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '10.0.0.0/8',
    });
    try {
      const resUntrusted = await fetch(`${untrustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': '198.51.100.10',
        },
        body: '{}',
      });
      expect(resUntrusted.status).toBe(503);
      expect(upstreamCallCount).toBe(0);
    } finally {
      await untrustedPeerProxy.close();
    }

    const trustedPeerProxy = await startEdgeProxyServer({
      NODE_ENV: 'test',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'true',
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '127.0.0.1/32',
    });
    try {
      // Missing header even with XFF
      const resMissing = await sendRawNodeHttp(`${trustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        body: '{}',
      });
      expect(resMissing.status).toBe(503);

      // Empty header
      const resEmpty = await sendRawNodeHttp(`${trustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
        headers: { 'content-type': 'application/json', 'x-caddy-verified-client-ip': '' },
        body: '{}',
      });
      expect(resEmpty.status).toBe(503);

      // Duplicate wire headers (array in Node http.request)
      const resDuplicate = await sendRawNodeHttp(`${trustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
        headers: {
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': ['203.0.113.10', '198.51.100.1'],
        },
        body: '{}',
      });
      expect(resDuplicate.status).toBe(503);

      // Comma-joined multi-value header
      const resComma = await sendRawNodeHttp(`${trustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
        headers: {
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': '203.0.113.10, 198.51.100.1',
        },
        body: '{}',
      });
      expect(resComma.status).toBe(503);

      // Malformed IP with port / zone
      for (const badIp of ['203.0.113.10:443', 'fe80::1%eth0', 'not-an-ip']) {
        const resBad = await sendRawNodeHttp(`${trustedPeerProxy.baseUrl}/api/auth/forgot-password/request`, {
          headers: { 'content-type': 'application/json', 'x-caddy-verified-client-ip': badIp },
          body: '{}',
        });
        expect(resBad.status).toBe(503);
      }

      expect(upstreamCallCount).toBe(0);
    } finally {
      await trustedPeerProxy.close();
    }
  });
});
