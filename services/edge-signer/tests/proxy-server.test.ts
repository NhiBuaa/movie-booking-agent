import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startEdgeProxyServer } from '../src/proxy-server.ts';

const EDGE_SECRET = 'edge_signer_proxy_test_secret_32_characters_ok';

function expectedSig(ip: string, tsSec: string): string {
  return crypto
    .createHmac('sha256', EDGE_SECRET)
    .update(`edge-ip-v1:${tsSec}:${ip}`, 'utf8')
    .digest('hex');
}

describe('edge-signer dev reverse proxy', () => {
  let upstreamServer: http.Server;
  let proxyHandle: Awaited<ReturnType<typeof startEdgeProxyServer>>;

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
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
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    proxyHandle = await startEdgeProxyServer({
      NODE_ENV: 'development',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
    });
  });

  afterAll(async () => {
    await proxyHandle?.close();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  it('strips forged IP/signature headers and injects genuine HMAC headers for socket peer IP', async () => {
    const response = await fetch(`${proxyHandle.baseUrl}/api/auth/forgot-password/request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.99',
        'x-edge-client-ip-ts': '123',
        'x-edge-client-ip-sig': 'deadbeef',
        'x-forwarded-for': '203.0.113.99',
      },
      body: JSON.stringify({ email: 'verified.customer@test.cinora.local' }),
    });

    expect(response.status).toBe(200);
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
    expect(echoed.headers['x-caddy-verified-client-ip']).toBe('127.0.0.1');
    const ts = echoed.headers['x-edge-client-ip-ts']!;
    expect(echoed.headers['x-edge-client-ip-sig']).toBe(expectedSig('127.0.0.1', ts));
    expect(echoed.body).toContain('verified.customer@test.cinora.local');
  });

  it('blocks legacy reset and sign-up endpoints with 404', async () => {
    for (const p of ['/reset-password', '/auth/forgot-password/reset/tok123', '/api/auth/reset-password']) {
      const r = await fetch(`${proxyHandle.baseUrl}${p}`);
      expect(r.status).toBe(404);
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });
});
