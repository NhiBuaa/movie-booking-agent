import { describe, expect, it } from 'vitest';
import {
  computeOtpHmac,
  decryptClaimCheckPayload,
  encryptClaimCheckPayload,
  generateSixDigitOtp,
  hmacAuditIdentifier,
  runDummyOtpHmacCheck,
  verifyOtpHmacConstantTime,
} from '../src/verification-crypto.ts';
import { createVerificationLimiter } from '../src/verification-limiter.ts';

describe('A-02 Email Verification unit crypto and fail-closed limiter', () => {
  const hmacSecret = 'unit-test-otp-hmac-secret-minimum-32-chars';
  const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  it('generates 6-digit OTP strings preserving leading zeros', () => {
    for (let i = 0; i < 40; i++) {
      const otp = generateSixDigitOtp();
      expect(otp).toMatch(/^\d{6}$/);
      expect(otp.length).toBe(6);
    }
  });

  it('binds OTP HMAC to challengeId, purpose, userId, and emailVersion with constant-time verify', () => {
    const challengeId = '01945000-0000-7000-8000-000000000010';
    const userId = '01945000-0000-7000-8000-000000000020';
    const otp = '004819';

    const expected = computeOtpHmac({
      secret: hmacSecret,
      challengeId,
      purpose: 'EMAIL_VERIFICATION',
      userId,
      emailVersion: 1,
      otp,
    });

    expect(
      verifyOtpHmacConstantTime({
        secret: hmacSecret,
        challengeId,
        purpose: 'EMAIL_VERIFICATION',
        userId,
        emailVersion: 1,
        candidateOtp: '004819',
        expectedHmacHex: expected,
      })
    ).toBe(true);

    // Leading-zero sensitivity & emailVersion binding (A-04 change invalidates old HMAC)
    expect(
      verifyOtpHmacConstantTime({
        secret: hmacSecret,
        challengeId,
        purpose: 'EMAIL_VERIFICATION',
        userId,
        emailVersion: 1,
        candidateOtp: '4819',
        expectedHmacHex: expected,
      })
    ).toBe(false);

    expect(
      verifyOtpHmacConstantTime({
        secret: hmacSecret,
        challengeId,
        purpose: 'EMAIL_VERIFICATION',
        userId,
        emailVersion: 2,
        candidateOtp: '004819',
        expectedHmacHex: expected,
      })
    ).toBe(false);

    expect(runDummyOtpHmacCheck(hmacSecret, '004819')).toBe(false);
  });

  it('encrypts and decrypts Claim Check payloads via AES-256-GCM without storing plaintext', () => {
    const payload = {
      toEmail: 'an.nguyen@example.com',
      otp: '012345',
      userId: '01945000-0000-7000-8000-000000000020',
      emailVersion: 1,
      expiresAt: '2026-11-30T10:15:00.000Z',
    };
    const encoded = encryptClaimCheckPayload(encKey, payload);
    expect(encoded.startsWith('v1:')).toBe(true);
    expect(encoded).not.toContain('an.nguyen@example.com');
    expect(encoded).not.toContain('012345');

    const decoded = decryptClaimCheckPayload(encKey, encoded);
    expect(decoded).toEqual(payload);

    expect(() => decryptClaimCheckPayload('wrong-key-secret-min-32-characters!!', encoded)).toThrow();
  });

  it('redacts audit actor identifiers via HMAC without exposing raw PII', () => {
    const actorDigest = hmacAuditIdentifier(hmacSecret, 'email', 'an.nguyen@example.com');
    expect(actorDigest).toHaveLength(32);
    expect(actorDigest).not.toContain('an.nguyen');
  });

  it('fails closed when strict Redis limiter cannot connect to Redis', async () => {
    const strictLimiter = createVerificationLimiter({
      hmacSecret,
      strictRedis: true,
    });

    const reqRes = await strictLimiter.consumeRequestQuota('user@example.com', '198.51.100.1');
    expect(reqRes.allowed).toBe(false);
    expect(reqRes.enforced).toBe(false);
    expect(reqRes.degraded).toBe(true);

    const verRes = await strictLimiter.consumeVerifyQuota('user@example.com', '198.51.100.1');
    expect(verRes.allowed).toBe(false);
    expect(verRes.enforced).toBe(false);
    expect(verRes.degraded).toBe(true);
  });

  it('enforces dual quotas and cooldown when explicit non-strict mode runs locally', async () => {
    const localLimiter = createVerificationLimiter({
      hmacSecret,
      strictRedis: false,
      requestIdentityLimit: 2,
      verifyIdentityLimit: 2,
      cooldownSeconds: 60,
    });

    expect((await localLimiter.consumeRequestQuota('a@b.vn', '1.1.1.1')).allowed).toBe(true);
    expect((await localLimiter.consumeRequestQuota('a@b.vn', '1.1.1.2')).allowed).toBe(true);
    expect((await localLimiter.consumeRequestQuota('a@b.vn', '1.1.1.3')).allowed).toBe(false);

    const cd1 = await localLimiter.acquireResendCooldown('a@b.vn');
    expect(cd1.allowed).toBe(true);
    const cd2 = await localLimiter.acquireResendCooldown('a@b.vn');
    expect(cd2.allowed).toBe(false);

    expect((await localLimiter.consumeVerifyQuota('v@b.vn', '2.2.2.2')).allowed).toBe(true);
    expect((await localLimiter.consumeVerifyQuota('v@b.vn', '2.2.2.3')).allowed).toBe(true);
    expect((await localLimiter.consumeVerifyQuota('v@b.vn', '2.2.2.4')).allowed).toBe(false);
  });

  it.each(['consumeRequestQuota', 'consumeVerifyQuota'] as const)(
    'keeps the identity budget intact after an IP denial in local %s',
    async (consumeQuota) => {
      const limiter = createVerificationLimiter({
        hmacSecret,
        strictRedis: false,
        requestIpLimit: 1,
        requestIdentityLimit: 1,
        verifyIpLimit: 1,
        verifyIdentityLimit: 1,
      });

      expect((await limiter[consumeQuota]('other@example.com', '192.0.2.1')).allowed).toBe(true);
      expect(await limiter[consumeQuota]('target@example.com', '192.0.2.1')).toMatchObject({
        allowed: false,
        enforced: true,
        retryAfterSeconds: expect.any(Number),
      });
      expect((await limiter[consumeQuota]('target@example.com', '192.0.2.2')).allowed).toBe(true);
      expect((await limiter[consumeQuota]('target@example.com', '192.0.2.3')).allowed).toBe(false);
    }
  );
});
