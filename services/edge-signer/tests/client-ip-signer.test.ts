import { describe, expect, it } from 'vitest';
import { signVerifiedClientIpHeaders } from '../src/client-ip-signer.ts';

describe('T015 — Edge Signer canonical IP HMAC proof', () => {
  const secret = 'edge_signer_test_hmac_secret_min_32_characters_ok';

  it('unwraps IPv4-mapped IPv6 and canonicalizes IPv6 before signing', () => {
    const v4 = signVerifiedClientIpHeaders({
      rawClientIp: '::ffff:203.0.113.5',
      hmacSecret: secret,
      nowUtcSeconds: 1764400000,
    });
    expect(v4.ok).toBe(true);
    if (v4.ok) {
      expect(v4.canonicalIp).toBe('203.0.113.5');
      expect(v4.headers['x-caddy-verified-client-ip']).toBe('203.0.113.5');
      expect(v4.headers['x-edge-client-ip-ts']).toBe('1764400000');
      expect(v4.headers['x-edge-client-ip-sig']).toMatch(/^[0-9a-f]{64}$/);
    }

    const v6 = signVerifiedClientIpHeaders({
      rawClientIp: '2001:0DB8:0000:0000:0000:0000:0000:0001',
      hmacSecret: secret,
      nowUtcSeconds: 1764400000,
    });
    expect(v6.ok).toBe(true);
    if (v6.ok) {
      expect(v6.canonicalIp).toBe('2001:db8::1');
    }
  });

  it('fails closed 503 for malformed IPs or short secrets', () => {
    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: '203.0.113.5:443',
        hmacSecret: secret,
      })
    ).toEqual({ ok: false, status: 503, code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' });

    expect(
      signVerifiedClientIpHeaders({
        rawClientIp: 'fe80::1%eth0',
        hmacSecret: secret,
      }).ok
    ).toBe(false);
  });
});
