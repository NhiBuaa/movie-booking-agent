import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  computeOtpHmacHex,
  generateSixDigitOtp,
  issueUniqueOtpForCycle,
  verifyOtpHmacConstantTime,
} from '../src/infrastructure/crypto/otp-crypto.ts';
import {
  decryptClaimCheckJson,
  encryptClaimCheckJson,
} from '../src/infrastructure/crypto/claim-check-cipher.ts';
import {
  hashResetGrantToken,
  issueResetGrantToken,
} from '../src/infrastructure/crypto/reset-token.ts';
import { redactTelemetryObject } from '../src/infrastructure/observability/logger.ts';
import { isIpInCidrList } from '../src/presentation/http/internal-auth.guard.ts';

describe('T011 & T017 — Crypto primitives, R7 OTP dedup, telemetry redactor & CIDR guard', () => {
  it('preserves leading-zero 6-digit OTPs, enforces R7 24h dedup, and verifies HMAC in constant time', () => {
    const keyRing = {
      'otp-k1': 'secret-otp-hmac-key-v1-min-32-characters',
      'otp-k2': 'secret-otp-hmac-key-v2-min-32-characters',
    };

    const generated = generateSixDigitOtp();
    expect(generated).toMatch(/^\d{6}$/);

    const oldDigest = computeOtpHmacHex(keyRing['otp-k1'], 'verif-1', '012345');
    let idx = 0;
    const draws = ['012345', '004209'];
    const issued = issueUniqueOtpForCycle({
      nextVerificationId: 'verif-2',
      activeKeyId: 'otp-k2',
      keyRing,
      historicalCyclesInWindow: [
        { verificationId: 'verif-1', otpHmacKeyId: 'otp-k1', otpHmacHex: oldDigest },
      ],
      drawCandidateOtp: () => draws[idx++] ?? '999999',
    });

    expect(issued.ok).toBe(true);
    if (issued.ok) {
      expect(issued.rawOtp).toBe('004209');
      expect(issued.nextOtpHmacKeyId).toBe('otp-k2');
      expect(
        verifyOtpHmacConstantTime({
          keyRing,
          otpHmacKeyId: 'otp-k2',
          verificationId: 'verif-2',
          candidateRawOtp: '004209',
          storedOtpHmacHex: issued.nextOtpHmacHex,
        })
      ).toEqual({ ok: true });
      expect(
        verifyOtpHmacConstantTime({
          keyRing,
          otpHmacKeyId: 'otp-k2',
          verificationId: 'verif-2',
          candidateRawOtp: '012345',
          storedOtpHmacHex: issued.nextOtpHmacHex,
        })
      ).toEqual({ ok: false, missingKey: false });
    }
  });

  it('encrypts/decrypts Claim Check AES-256-GCM with AAD binding and issues 256-bit reset grant tokens', () => {
    const keyBuf = crypto.randomBytes(32);
    const keyRing = { 'cc-v1': keyBuf };
    const ct = encryptClaimCheckJson({
      plaintextObject: { otpCode: '000007', recipientEmail: 'user@example.com' },
      keyVersion: 'cc-v1',
      keyRing,
      aadContext: 'PASSWORD_RESET:claim-1',
    });

    const pt = decryptClaimCheckJson<{ otpCode: string; recipientEmail: string }>({
      ciphertext: ct,
      keyRing,
      aadContext: 'PASSWORD_RESET:claim-1',
    });
    expect(pt).toEqual({ otpCode: '000007', recipientEmail: 'user@example.com' });

    expect(() =>
      decryptClaimCheckJson({
        ciphertext: ct,
        keyRing,
        aadContext: 'PASSWORD_RESET:wrong-claim',
      })
    ).toThrow();

    const grant = issueResetGrantToken();
    expect(grant.rawGrantToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashResetGrantToken(grant.rawGrantToken)).toBe(grant.grantTokenHash);
    expect(grant.grantTokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('redacts sensitive secrets/PII from logs and enforces IPv4/IPv6 CIDR bounds', () => {
    const safe = redactTelemetryObject({
      requestId: 'req-123',
      otpCode: '012345',
      resetGrantToken: 'secret_grant',
      email: 'user@example.com',
      note: 'failed sending to user@example.com with Bearer tok123',
    }) as Record<string, unknown>;

    expect(safe.requestId).toBe('req-123');
    expect(safe.otpCode).toBe('[REDACTED]');
    expect(safe.resetGrantToken).toBe('[REDACTED]');
    expect(safe.email).toBe('[REDACTED]');
    expect(safe.note).toBe('failed sending to [REDACTED_EMAIL] with [REDACTED_CREDENTIAL]');

    expect(isIpInCidrList('::ffff:127.0.0.1', ['127.0.0.0/8'])).toBe(true);
    expect(isIpInCidrList('203.0.113.9', ['172.16.0.0/12', '127.0.0.0/8'])).toBe(false);
    expect(isIpInCidrList('::1', ['::1/128'])).toBe(true);
  });
});
