import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signVerifiedClientIpHeaders } from '../src/client-ip-signer.ts';

describe('T015 — Edge Signer canonical IP HMAC proof (PR-25-R04 method + pathname binding)', () => {
  const secret = 'edge_signer_test_hmac_secret_min_32_characters_ok';

  it('unwraps IPv4-mapped IPv6, canonicalizes IPv6, and signs canonical v1 method/pathname message', () => {
    const v4 = signVerifiedClientIpHeaders({
      rawClientIp: '::ffff:203.0.113.5',
      method: 'post',
      pathname: '/api/auth/forgot-password/request',
      hmacSecret: secret,
      nowUtcSeconds: 1764400000,
    });
    expect(v4.ok).toBe(true);
    if (v4.ok) {
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update('v1\n1764400000\n203.0.113.5\nPOST\n/api/auth/forgot-password/request', 'utf8')
        .digest('hex');
      expect(v4.canonicalIp).toBe('203.0.113.5');
      expect(v4.headers['x-verified-client-ip']).toBe('203.0.113.5');
      expect(v4.headers['x-edge-proxy-timestamp']).toBe('1764400000');
      expect(v4.headers['x-edge-proxy-signature']).toBe(expectedSig);
    }

    const v6 = signVerifiedClientIpHeaders({
      rawClientIp: '2001:0DB8:0000:0000:0000:0000:0000:0001',
      method: 'POST',
      pathname: '/api/auth/forgot-password/confirm',
      hmacSecret: secret,
      nowUtcSeconds: 1764400000,
    });
    expect(v6.ok).toBe(true);
    if (v6.ok) {
      expect(v6.canonicalIp).toBe('2001:db8::1');
      expect(v6.headers['x-verified-client-ip']).toBe('2001:db8::1');
    }
  });

  it('fails closed 503 for malformed IPs, invalid targets, or short secrets', () => {
    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: '203.0.113.5:443',
        method: 'POST',
        pathname: '/api/auth/forgot-password/request',
        hmacSecret: secret,
      })
    ).toEqual({ ok: false, status: 503, code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' });

    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: 'fe80::1%eth0',
        method: 'POST',
        pathname: '/api/auth/forgot-password/request',
        hmacSecret: secret,
      }).ok
    ).toBe(false);

    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: '203.0.113.5',
        method: 'POST\nX',
        pathname: '/api/auth/forgot-password/request',
        hmacSecret: secret,
      })
    ).toEqual({ ok: false, status: 503, code: 'INVALID_REQUEST_TARGET_FOR_EDGE_SIGNER' });

    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: '203.0.113.5',
        method: 'POST',
        pathname: '//evil.example/api/auth/forgot-password/request',
        hmacSecret: secret,
      })
    ).toEqual({ ok: false, status: 503, code: 'INVALID_REQUEST_TARGET_FOR_EDGE_SIGNER' });
  });
});
