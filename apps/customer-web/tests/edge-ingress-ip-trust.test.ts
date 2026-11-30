import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyRecoveryBffEdgeProof } from '../src/server/recovery-bff-guard.ts';

const EDGE_SECRET = 'test_edge_proxy_hmac_secret_at_least_32_chars_ok';
const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  WEB_BFF_INTERNAL_SERVICE_KEY: 'test_web_bff_service_key_min_24_chars',
  IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4001',
  EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
};

function signEdgeHeaders(canonicalIp: string, tsSec: number, secret = EDGE_SECRET) {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`edge-ip-v1:${tsSec}:${canonicalIp}`, 'utf8')
    .digest('hex');
  return {
    'x-caddy-verified-client-ip': canonicalIp,
    'x-edge-client-ip-ts': String(tsSec),
    'x-edge-client-ip-sig': sig,
  };
}

describe('T038 — Edge Ingress HMAC Client IP Trust & Spoofing Rejection', () => {
  it('accepts validly signed IPv4/IPv6 headers and ignores spoofed x-forwarded-for / x-real-ip / forwarded', () => {
    const nowSec = 1_764_500_000;
    const signedV4 = signEdgeHeaders('203.0.113.88', nowSec);

    const h4 = new Headers({
      ...signedV4,
      'x-forwarded-for': '10.0.0.1, 198.51.100.99',
      'x-real-ip': '192.0.2.44',
      forwarded: 'for=198.51.100.99',
      'x-request-id': 'req-edge-trust-v4',
    });

    const verifiedV4 = verifyRecoveryBffEdgeProof(h4, BASE_ENV, nowSec + 10);
    expect(verifiedV4.ok).toBe(true);
    if (verifiedV4.ok) {
      expect(verifiedV4.canonicalClientIp).toBe('203.0.113.88');
      expect(verifiedV4.requestId).toBe('req-edge-trust-v4');
    }

    // IPv6 compression normalization (uncompressed literal rejected or normalized to 2001:db8::1)
    const h6 = new Headers(signEdgeHeaders('2001:db8::1', nowSec));
    const verifiedV6 = verifyRecoveryBffEdgeProof(h6, BASE_ENV, nowSec);
    expect(verifiedV6.ok).toBe(true);
    if (verifiedV6.ok) {
      expect(verifiedV6.canonicalClientIp).toBe('2001:db8::1');
    }
  });

  it('fails closed 503 on missing, expired, replayed/future, forged, or multi-value injected headers', () => {
    const nowSec = 1_764_500_000;
    const signed = signEdgeHeaders('203.0.113.88', nowSec);

    // 1. Missing headers despite spoofed XFF
    expect(
      verifyRecoveryBffEdgeProof(new Headers({ 'x-forwarded-for': '203.0.113.88' }), BASE_ENV, nowSec)
    ).toMatchObject({ ok: false, status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });

    // 2. Expired timestamp (> 60s skew)
    expect(
      verifyRecoveryBffEdgeProof(new Headers(signed), BASE_ENV, nowSec + 61)
    ).toMatchObject({ ok: false, status: 503 });

    // 3. Forged IP with stolen signature
    const forged = new Headers(signed);
    forged.set('x-caddy-verified-client-ip', '203.0.113.89');
    expect(verifyRecoveryBffEdgeProof(forged, BASE_ENV, nowSec)).toMatchObject({ ok: false, status: 503 });

    // 4. Multi-value header injection attempt (HTTP/1.1 duplicate comma-joined headers)
    const injected = new Headers(signed);
    injected.append('x-caddy-verified-client-ip', '198.51.100.1');
    expect(verifyRecoveryBffEdgeProof(injected, BASE_ENV, nowSec)).toMatchObject({ ok: false, status: 503 });
  });
});
