import crypto from 'node:crypto';
import {
  selectUniqueOtpWithDedup,
  type HistoricalOtpCycleDigest,
} from '@platform/contracts';

const OTP_HMAC_DOMAIN_PREFIX = 'pwd-reset-otp-v1';

export function generateSixDigitOtp(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function buildOtpHmacMessage(verificationId: string, rawOtp: string): string {
  return `${OTP_HMAC_DOMAIN_PREFIX}:${verificationId}:${rawOtp}`;
}

export function computeOtpHmacHex(secretKey: string, verificationId: string, rawOtp: string): string {
  return crypto
    .createHmac('sha256', secretKey)
    .update(buildOtpHmacMessage(verificationId, rawOtp), 'utf8')
    .digest('hex');
}

export function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex) || aHex.length !== bHex.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(aHex.toLowerCase(), 'hex'), Buffer.from(bHex.toLowerCase(), 'hex'));
}

export function verifyOtpHmacConstantTime(params: {
  keyRing: Record<string, string | undefined>;
  otpHmacKeyId: string | null | undefined;
  verificationId: string;
  candidateRawOtp: string;
  storedOtpHmacHex: string | null | undefined;
}): { ok: true } | { ok: false; missingKey: boolean } {
  const secretKey = params.otpHmacKeyId ? params.keyRing[params.otpHmacKeyId] : undefined;
  if (!secretKey || !params.storedOtpHmacHex || !/^[0-9a-f]{64}$/i.test(params.storedOtpHmacHex)) {
    // Perform a dummy constant-time HMAC computation to normalize timing on missing key/dummy branch
    const dummySecret = Object.values(params.keyRing).find((v): v is string => typeof v === 'string' && v.length > 0) ?? '0'.repeat(32);
    const dummyHex = computeOtpHmacHex(dummySecret, params.verificationId, params.candidateRawOtp);
    timingSafeHexEqual(dummyHex, '0'.repeat(64));
    return { ok: false, missingKey: !secretKey };
  }

  const computedHex = computeOtpHmacHex(secretKey, params.verificationId, params.candidateRawOtp);
  const matched = timingSafeHexEqual(computedHex, params.storedOtpHmacHex);
  return matched ? { ok: true } : { ok: false, missingKey: false };
}

export function computeEmailHmacHex(emailHmacKey: string, canonicalEmail: string): string {
  return crypto
    .createHmac('sha256', emailHmacKey)
    .update(`ident-email-v1:${canonicalEmail.trim().toLowerCase()}`, 'utf8')
    .digest('hex');
}

export function computeIpHmacHex(hmacKey: string, canonicalIp: string): string {
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`ident-ip-v1:${canonicalIp}`, 'utf8')
    .digest('hex');
}

export function issueUniqueOtpForCycle(params: {
  nextVerificationId: string;
  activeKeyId: string;
  keyRing: Record<string, string>;
  historicalCyclesInWindow: readonly HistoricalOtpCycleDigest[];
  maxAttempts?: number;
  drawCandidateOtp?: () => string;
}) {
  return selectUniqueOtpWithDedup({
    nextVerificationId: params.nextVerificationId,
    activeKeyId: params.activeKeyId,
    keyRing: params.keyRing,
    historicalCyclesInWindow: params.historicalCyclesInWindow,
    drawCandidateOtp: params.drawCandidateOtp ?? generateSixDigitOtp,
    computeOtpHmacHex,
    timingSafeHexEqual,
    maxAttempts: params.maxAttempts,
  });
}
