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
});
