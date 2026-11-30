import type { ClaimCheckSenderIdentity } from '@platform/contracts';
import { z } from 'zod';

const KEY_ENTRY_SEPARATOR = ',';

export function parseKeyRingCsv(raw: string, envName: string, minSecretLen = 32): Record<string, string> {
  const result: Record<string, string> = {};
  const entries = raw
    .split(KEY_ENTRY_SEPARATOR)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (entries.length === 0) {
    throw new Error(`${envName} must configure at least one keyId:secret entry.`);
  }

  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0 || colonIdx === entry.length - 1) {
      throw new Error(`${envName} entry must use keyId:secret syntax.`);
    }
    const keyId = entry.slice(0, colonIdx).trim();
    const secret = entry.slice(colonIdx + 1).trim();
    if (!keyId || secret.length < minSecretLen) {
      throw new Error(`${envName} key "${keyId || '(empty)'}" must be at least ${minSecretLen} characters.`);
    }
    result[keyId] = secret;
  }

  return result;
}

const IdentityRecoveryEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PASSWORD_RECOVERY_OTP_HMAC_KEYS: z.string().min(1),
  PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: z.string().min(1),
  CLAIM_CHECK_ENCRYPTION_KEYS: z.string().min(1),
  CLAIM_CHECK_ACTIVE_KEY_VERSION: z.string().min(1),
  IDENTITY_EMAIL_HMAC_KEY: z.string().min(32),
  IDENTITY_GRANT_HMAC_KEY: z.string().min(32),
  EDGE_PROXY_HMAC_SECRET: z.string().min(32),
  INTERNAL_SERVICE_KEYS: z.string().min(1),
  INTERNAL_NETWORK_CIDRS: z
    .string()
    .default('127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16'),
  TRUSTED_MOBILE_GATEWAY_CIDRS: z.string().default(''),
  IDENTITY_REQUIRE_MTLS: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  CORE_ASSERTION_SIGNING_SECRET: z.string().min(32),
  CORE_ASSERTION_ISSUER: z.string().min(1).default('https://identity.internal'),
  CORE_ASSERTION_AUDIENCE: z.string().min(1).default('cinema-core'),
  CORE_ASSERTION_TTL_SECONDS: z.coerce.number().int().min(15).max(120).default(90),
  IDENTITY_BLOCKLIST_DIR: z.string().optional(),
  ARGON2_PARALLELISM: z.coerce.number().int().refine((v) => v === 1 || v === 4, {
    message: 'ARGON2_PARALLELISM must be 1 or 4 per 008 benchmark',
  }).default(1),
  OTP_DEDUP_WINDOW_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  CLAIM_CHECK_METADATA_RETENTION_AFTER_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(60).default(60),
  PASSWORD_RESET_EMAIL_FROM: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  PASSWORD_RESET_EMAIL_REPLY_TO: z.string().optional(),
  PASSWORD_RESET_EMAIL_BRAND_NAME: z.string().optional(),
});

export interface IdentityRecoveryConfig {
  nodeEnv: 'development' | 'test' | 'production';
  otpHmacKeys: Record<string, string>;
  otpActiveKeyId: string;
  claimCheckEncryptionKeys: Record<string, Buffer>;
  claimCheckActiveKeyVersion: string;
  emailHmacKey: string;
  grantHmacKey: string;
  edgeProxyHmacSecret: string;
  internalServiceKeys: Record<string, string>;
  internalNetworkCidrs: string[];
  trustedMobileGatewayCidrs: string[];
  requireMtls: boolean;
  coreAssertionSigningSecret: string;
  coreAssertionIssuer: string;
  coreAssertionAudience: string;
  coreAssertionTtlSeconds: number;
  blocklistDir?: string;
  argon2Parallelism: 1 | 4;
  otpDedupWindowHours: number;
  claimCheckMetadataRetentionAfterExpiryMinutes: number;
  senderIdentity: ClaimCheckSenderIdentity;
}

export function loadIdentityRecoveryConfig(
  env: Record<string, string | undefined> = process.env
): IdentityRecoveryConfig {
  const parsed = IdentityRecoveryEnvSchema.parse(env);

  const otpHmacKeys = parseKeyRingCsv(
    parsed.PASSWORD_RECOVERY_OTP_HMAC_KEYS,
    'PASSWORD_RECOVERY_OTP_HMAC_KEYS',
    32
  );
  if (!otpHmacKeys[parsed.PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID]) {
    throw new Error(
      `PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID "${parsed.PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID}" missing from PASSWORD_RECOVERY_OTP_HMAC_KEYS.`
    );
  }

  const rawAesKeys = parseKeyRingCsv(
    parsed.CLAIM_CHECK_ENCRYPTION_KEYS,
    'CLAIM_CHECK_ENCRYPTION_KEYS',
    32
  );
  const claimCheckEncryptionKeys: Record<string, Buffer> = {};
  for (const [ver, encoded] of Object.entries(rawAesKeys)) {
    const buf =
      /^[0-9a-f]{64}$/i.test(encoded)
        ? Buffer.from(encoded, 'hex')
        : Buffer.from(encoded, 'base64');
    if (buf.length !== 32) {
      throw new Error(`CLAIM_CHECK_ENCRYPTION_KEYS version "${ver}" must decode to exactly 32 bytes (AES-256).`);
    }
    claimCheckEncryptionKeys[ver] = buf;
  }
  if (!claimCheckEncryptionKeys[parsed.CLAIM_CHECK_ACTIVE_KEY_VERSION]) {
    throw new Error(
      `CLAIM_CHECK_ACTIVE_KEY_VERSION "${parsed.CLAIM_CHECK_ACTIVE_KEY_VERSION}" missing from CLAIM_CHECK_ENCRYPTION_KEYS.`
    );
  }

  const internalServiceKeys = parseKeyRingCsv(
    parsed.INTERNAL_SERVICE_KEYS,
    'INTERNAL_SERVICE_KEYS',
    24
  );

  const internalNetworkCidrs = parsed.INTERNAL_NETWORK_CIDRS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const trustedMobileGatewayCidrs = parsed.TRUSTED_MOBILE_GATEWAY_CIDRS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const fromEmail =
    parsed.PASSWORD_RESET_EMAIL_FROM?.trim() ||
    parsed.RESEND_FROM_EMAIL?.trim() ||
    'Cinora <no-reply@cinora.vn>';
  const replyToEmail = parsed.PASSWORD_RESET_EMAIL_REPLY_TO?.trim() || 'hotro@cinora.vn';
  const brandName = parsed.PASSWORD_RESET_EMAIL_BRAND_NAME?.trim() || 'CINORA';

  return {
    nodeEnv: parsed.NODE_ENV,
    otpHmacKeys,
    otpActiveKeyId: parsed.PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID,
    claimCheckEncryptionKeys,
    claimCheckActiveKeyVersion: parsed.CLAIM_CHECK_ACTIVE_KEY_VERSION,
    emailHmacKey: parsed.IDENTITY_EMAIL_HMAC_KEY,
    grantHmacKey: parsed.IDENTITY_GRANT_HMAC_KEY,
    edgeProxyHmacSecret: parsed.EDGE_PROXY_HMAC_SECRET,
    internalServiceKeys,
    internalNetworkCidrs,
    trustedMobileGatewayCidrs,
    requireMtls: parsed.IDENTITY_REQUIRE_MTLS ?? parsed.NODE_ENV === 'production',
    coreAssertionSigningSecret: parsed.CORE_ASSERTION_SIGNING_SECRET,
    coreAssertionIssuer: parsed.CORE_ASSERTION_ISSUER,
    coreAssertionAudience: parsed.CORE_ASSERTION_AUDIENCE,
    coreAssertionTtlSeconds: parsed.CORE_ASSERTION_TTL_SECONDS,
    blocklistDir: parsed.IDENTITY_BLOCKLIST_DIR,
    argon2Parallelism: parsed.ARGON2_PARALLELISM as 1 | 4,
    otpDedupWindowHours: parsed.OTP_DEDUP_WINDOW_HOURS,
    claimCheckMetadataRetentionAfterExpiryMinutes:
      parsed.CLAIM_CHECK_METADATA_RETENTION_AFTER_EXPIRY_MINUTES,
    senderIdentity: {
      profile: 'SECURITY_AUTH_NOREPLY',
      from: fromEmail,
      replyTo: replyToEmail,
      brandName,
    },
  };
}
