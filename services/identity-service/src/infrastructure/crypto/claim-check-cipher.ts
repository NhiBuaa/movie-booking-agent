import crypto from 'node:crypto';
import type { ClaimCheckSenderIdentity } from '@platform/contracts';

export interface ClaimCheckPasswordResetPlaintextPayload {
  templateVersion: 'v1';
  senderIdentity: ClaimCheckSenderIdentity;
  recipientEmail: string;
  otpCode: string;
  userName: string;
  issuedAt: string;
  expiresAt: string;
}

const CIPHER_FORMAT_VERSION = 'aes256gcm-v1';

export function encryptClaimCheckJson<T>(params: {
  plaintextObject: T;
  keyVersion: string;
  keyRing: Record<string, Buffer>;
  aadContext: string;
}): string {
  const key = params.keyRing[params.keyVersion];
  if (!key || key.length !== 32) {
    throw new Error(`CLAIM_CHECK_KEY_UNAVAILABLE:${params.keyVersion}`);
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(params.aadContext, 'utf8'));
  const jsonText = JSON.stringify(params.plaintextObject);
  const encrypted = Buffer.concat([cipher.update(jsonText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    CIPHER_FORMAT_VERSION,
    params.keyVersion,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptClaimCheckJson<T>(params: {
  ciphertext: string;
  keyRing: Record<string, Buffer>;
  aadContext: string;
}): T {
  const parts = params.ciphertext.split(':');
  if (parts.length !== 5 || parts[0] !== CIPHER_FORMAT_VERSION) {
    throw new Error('CLAIM_CHECK_CIPHER_MALFORMED');
  }
  const [, keyVersion, ivB64, tagB64, ctB64] = parts;
  const key = keyVersion ? params.keyRing[keyVersion] : undefined;
  if (!key || key.length !== 32) {
    throw new Error(`CLAIM_CHECK_KEY_UNAVAILABLE:${keyVersion ?? 'unknown'}`);
  }
  const iv = Buffer.from(ivB64!, 'base64url');
  const tag = Buffer.from(tagB64!, 'base64url');
  const ct = Buffer.from(ctB64!, 'base64url');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(params.aadContext, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext) as T;
}
