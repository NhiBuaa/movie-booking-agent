import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { loadIdentityConfig } from '../src/config.ts';
import {
  checkOriginAndCsrf,
  extractClientIp,
  hasValidClaimCheckCredential,
  hasValidInternalBffCredential,
} from '../src/http-boundary.ts';
import { createVerificationLimiter } from '../src/verification-limiter.ts';

function baseTestEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_PORT: '0',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/identity',
    IDENTITY_REDIS_URL: 'redis://127.0.0.1:6379',
    BETTER_AUTH_SECRET: 'better-auth-secret-min-32-characters-ok!',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'hmac-secret-min-32-characters-long-ok!',
    OTP_HMAC_SECRET: 'otp-hmac-secret-min-32-characters-long!',
    CLAIM_CHECK_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
    IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
    INTERNAL_SERVICE_KEY: 'bff-internal-service-key-min-32-chars-ok',
    CLAIM_CHECK_SERVICE_KEY: 'claim-check-only-secret-min-32-characters!',
    ...overrides,
  };
}

describe('A-02 Identity Remediation Unit Checks (#3, #14, #15)', () => {
  it('isolates Claim Check credentials from BFF credentials and requires separate production key + paired TLS (#3)', () => {
    const config = loadIdentityConfig(baseTestEnv());

    const claimReq = new Request('http://127.0.0.1:4010/api/internal/claim-check/consume', {
      method: 'POST',
      headers: { 'x-claim-check-key': 'claim-check-only-secret-min-32-characters!' },
    });
    expect(hasValidClaimCheckCredential(claimReq, config)).toBe(true);
    expect(hasValidInternalBffCredential(claimReq, config)).toBe(false);

    const bffKeyOnClaimRoute = new Request('http://127.0.0.1:4010/api/internal/claim-check/consume', {
      method: 'POST',
      headers: { 'x-claim-check-key': 'bff-internal-service-key-min-32-chars-ok' },
    });
    expect(hasValidClaimCheckCredential(bffKeyOnClaimRoute, config)).toBe(false);

    const claimKeyOnBffRoute = new Request('http://127.0.0.1:4010/api/v1/identity/email-verification/request', {
      method: 'POST',
      headers: { 'x-internal-service-key': 'claim-check-only-secret-min-32-characters!' },
    });
    expect(hasValidInternalBffCredential(claimKeyOnBffRoute, config)).toBe(false);

    const fakeClaimIncoming = {
      headers: {
        'x-internal-service-key': 'bff-internal-service-key-min-32-chars-ok',
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '172.18.0.5' },
    } as unknown as IncomingMessage;
    expect(checkOriginAndCsrf(fakeClaimIncoming, 'internal_claim_check_consume', config).allowed).toBe(false);

    const validClaimIncoming = {
      headers: {
        'x-claim-check-key': 'claim-check-only-secret-min-32-characters!',
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '172.18.0.5' },
    } as unknown as IncomingMessage;
    expect(checkOriginAndCsrf(validClaimIncoming, 'internal_claim_check_consume', config).allowed).toBe(true);

    expect(() =>
      loadIdentityConfig(
        baseTestEnv({
          NODE_ENV: 'production',
          IDENTITY_BASE_URL: 'https://identity.cinora.local:4010',
          IDENTITY_DATABASE_URL: 'postgres://u:p@db:5432/identity',
          IDENTITY_REDIS_URL: 'rediss://cache:6379',
          IDENTITY_TRUSTED_WEB_ORIGINS: 'https://cinora.local',
          CLAIM_CHECK_SERVICE_KEY: undefined,
          IDENTITY_TLS_CERT_PEM: 'fixture-cert',
          IDENTITY_TLS_KEY_PEM: 'fixture-key',
          IDENTITY_TLS_CA_PEM: 'fixture-ca',
        })
      )
    ).toThrow(/CLAIM_CHECK_SERVICE_KEY/);

    expect(() =>
      loadIdentityConfig(
        baseTestEnv({
          NODE_ENV: 'production',
          IDENTITY_BASE_URL: 'https://cinora.local',
          IDENTITY_TRUSTED_WEB_ORIGINS: 'https://cinora.local',
        })
      )
    ).toThrow(/IDENTITY_TLS_CERT_FILE.*IDENTITY_TLS_KEY_FILE.*IDENTITY_TLS_CA_FILE/);

    expect(() =>
      loadIdentityConfig(
        baseTestEnv({
          CLAIM_CHECK_SERVICE_KEY: 'bff-internal-service-key-min-32-chars-ok',
        })
      )
    ).toThrow(/distinct/);

    expect(() =>
      loadIdentityConfig(
        baseTestEnv({
          IDENTITY_TLS_CERT_PEM: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----',
        })
      )
    ).toThrow(/IDENTITY_TLS.*must all be provided together/);
  });

  it('prevents IP spoofing from untrusted peers while honoring trusted proxy CIDRs (#14)', () => {
    const trustedConfig = loadIdentityConfig(baseTestEnv({ IDENTITY_TRUST_PROXY: 'true' }));
    const untrustedPeer = {
      headers: { 'x-real-ip': '10.99.99.99', 'x-forwarded-for': '203.0.113.99' },
      socket: { remoteAddress: '198.51.100.77' },
    } as unknown as IncomingMessage;
    expect(extractClientIp(untrustedPeer, trustedConfig)).toBe('198.51.100.77');

    const trustedProxyPeer = {
      headers: { 'x-real-ip': '203.0.113.55', 'x-forwarded-for': '203.0.113.10, 172.18.0.2' },
      socket: { remoteAddress: '172.18.0.5' },
    } as unknown as IncomingMessage;
    expect(extractClientIp(trustedProxyPeer, trustedConfig)).toBe('203.0.113.55');

    const trustedXffRightmost = {
      headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.88, 10.0.0.4' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;
    expect(extractClientIp(trustedXffRightmost, trustedConfig)).toBe('203.0.113.88');

    const disabledProxy = loadIdentityConfig(baseTestEnv({ IDENTITY_TRUST_PROXY: 'false' }));
    expect(extractClientIp(trustedProxyPeer, disabledProxy)).toBe('172.18.0.5');
  });

  it('preserves fixed 60s resend cooldown without sliding TTL extension (#15)', async () => {
    const limiter = createVerificationLimiter({
      hmacSecret: 'unit-test-otp-hmac-secret-minimum-32-chars',
      strictRedis: false,
    });
    const issuedAt = new Date('2026-11-30T10:00:00.000Z');
    const nowAt35s = new Date('2026-11-30T10:00:35.000Z');
    await limiter.setResendCooldownFromIssuedAt?.('cooldown@example.com', issuedAt, nowAt35s);
    const cd = await limiter.checkResendCooldown?.('cooldown@example.com');
    expect(cd?.enforced).toBe(true);
    expect(cd?.allowed).toBe(false);
    expect(cd?.remainingSeconds).toBeLessThanOrEqual(25);
  });
});
