import crypto from 'node:crypto';
import {
  EMAIL_VERIFICATION_OTP_REGEX,
  type EMAIL_VERIFICATION_PURPOSE,
} from '@platform/contracts';

export interface ClaimCheckSecretPayload {
  toEmail: string;
  otp: string;
  userId: string;
  emailVersion: number;
  expiresAt: string;
}

const CLAIM_CIPHER_PREFIX = 'v1:';

function deriveAes256Key(rawKey: string): Buffer {
  if (/^[0-9a-f]{64}$/i.test(rawKey.trim())) {
    return Buffer.from(rawKey.trim(), 'hex');
  }
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest();
}

/**
 * Generates a cryptographically uniform 6-digit OTP preserving leading zeros (`000000`–`999999`).
 */
export function generateSixDigitOtp(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function computeOtpHmac(input: {
  secret: string;
  challengeId: string;
  purpose: typeof EMAIL_VERIFICATION_PURPOSE;
  userId: string;
  emailVersion: number;
  otp: string;
}): string {
  if (!input.secret || input.secret.length < 16) {
    throw new Error('OTP_HMAC_SECRET is missing or too short.');
  }
  const message = `${input.challengeId}:${input.purpose}:${input.userId}:${input.emailVersion}:${input.otp}`;
  return crypto.createHmac('sha256', input.secret).update(message, 'utf8').digest('hex');
}

export function verifyOtpHmacConstantTime(input: {
  secret: string;
  challengeId: string;
  purpose: typeof EMAIL_VERIFICATION_PURPOSE;
  userId: string;
  emailVersion: number;
  candidateOtp: string;
  expectedHmacHex: string;
}): boolean {
  if (!EMAIL_VERIFICATION_OTP_REGEX.test(input.candidateOtp)) {
    return false;
  }
  const candidateHex = computeOtpHmac({
    secret: input.secret,
    challengeId: input.challengeId,
    purpose: input.purpose,
    userId: input.userId,
    emailVersion: input.emailVersion,
    otp: input.candidateOtp,
  });
  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(input.expectedHmacHex, 'hex');
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Performs an equivalent constant-time HMAC comparison for non-existent or ineligible
 * accounts to help keep timing uniform across public anti-enumeration branches.
 */
export function runDummyOtpHmacCheck(secret: string, candidateOtp: string): boolean {
  const a = crypto
    .createHmac('sha256', secret || 'fallback-dummy-hmac-secret-material')
    .update(`dummy:${candidateOtp}`, 'utf8')
    .digest();
  const b = crypto
    .createHmac('sha256', secret || 'fallback-dummy-hmac-secret-material')
    .update('dummy:000000', 'utf8')
    .digest();
  return crypto.timingSafeEqual(a, b) && false;
}

export function encryptClaimCheckPayload(
  rawKey: string,
  payload: ClaimCheckSecretPayload
): string {
  if (!rawKey || rawKey.length < 16) {
    throw new Error('CLAIM_CHECK_ENCRYPTION_KEY is missing or too short.');
  }
  const key = deriveAes256Key(rawKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CLAIM_CIPHER_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptClaimCheckPayload(
  rawKey: string,
  encoded: string
): ClaimCheckSecretPayload {
  if (!rawKey || rawKey.length < 16) {
    throw new Error('CLAIM_CHECK_ENCRYPTION_KEY is missing or too short.');
  }
  if (!encoded.startsWith(CLAIM_CIPHER_PREFIX)) {
    throw new Error('Unsupported Claim Check payload cipher format.');
  }
  const parts = encoded.slice(CLAIM_CIPHER_PREFIX.length).split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed Claim Check ciphertext.');
  }
  const [ivB64, tagB64, cipherB64] = parts;
  const iv = Buffer.from(ivB64!, 'base64url');
  const tag = Buffer.from(tagB64!, 'base64url');
  const ciphertext = Buffer.from(cipherB64!, 'base64url');
  const key = deriveAes256Key(rawKey);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(plaintext) as ClaimCheckSecretPayload;
  if (
    !parsed ||
    typeof parsed.toEmail !== 'string' ||
    !EMAIL_VERIFICATION_OTP_REGEX.test(parsed.otp) ||
    typeof parsed.userId !== 'string' ||
    typeof parsed.emailVersion !== 'number' ||
    typeof parsed.expiresAt !== 'string'
  ) {
    throw new Error('Corrupted Claim Check payload structure.');
  }
  return parsed;
}

export function hmacAuditIdentifier(secret: string, scope: string, raw: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`audit:${scope}:${raw}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

export function safeEqualStrings(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
