import { z } from 'zod';

function parseMacKeyRing(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const idx = part.indexOf(':');
    if (idx <= 0 || idx === part.length - 1) {
      throw new Error('NOTIFICATION_PAYLOAD_MAC_KEYS entry must use keyId:secret format.');
    }
    const keyId = part.slice(0, idx).trim();
    const secret = part.slice(idx + 1).trim();
    if (!keyId || secret.length < 32) {
      throw new Error(`NOTIFICATION_PAYLOAD_MAC_KEYS key "${keyId}" must be at least 32 characters.`);
    }
    result[keyId] = secret;
  }
  if (Object.keys(result).length === 0) {
    throw new Error('NOTIFICATION_PAYLOAD_MAC_KEYS must define at least one key.');
  }
  return result;
}

const NotificationEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  NOTIFICATION_DATABASE_URL: z.string().min(1),
  IDENTITY_INTERNAL_BASE_URL: z.string().url(),
  NOTIFICATION_INTERNAL_SERVICE_KEY: z.string().min(24),
  NOTIFICATION_SERVICE_PRINCIPAL: z.string().min(1).default('notification-service'),
  NOTIFICATION_PAYLOAD_MAC_KEYS: z.string().min(1),
  NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: z.string().min(1),
  RESEND_API_KEY: z.string().optional().transform((v) => v?.trim() ?? ''),
  RESEND_API_BASE_URL: z.string().optional(),
  RESEND_BASE_URL: z.string().optional(),
  DEV_MAILBOX_URL: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().min(16),
  PASSWORD_RESET_EMAIL_FROM: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  PASSWORD_RESET_EMAIL_REPLY_TO: z.string().optional(),
  PASSWORD_RESET_EMAIL_BRAND_NAME: z.string().optional(),
  NOTIFICATION_LEASE_MS: z.coerce.number().int().min(5000).max(120000).default(30000),
});

function parseHttpUrl(raw: string | undefined, envName: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${envName} must use http:// or https://.`);
  }
  return trimmed.replace(/\/+$/, '');
}

export interface NotificationEnvConfig {
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal: string;
  payloadMacKeys: Record<string, string>;
  activePayloadMacKeyId: string;
  resendApiKey: string;
  resendApiBaseUrl: string;
  resendWebhookSecret: string;
  emailFrom: string;
  emailReplyTo: string;
  brandName: string;
  leaseMs: number;
}

export function loadNotificationConfig(
  env: Record<string, string | undefined> = process.env
): NotificationEnvConfig {
  const parsed = NotificationEnvSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && !parsed.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is required in production.');
  }
  const payloadMacKeys = parseMacKeyRing(parsed.NOTIFICATION_PAYLOAD_MAC_KEYS);
  if (!payloadMacKeys[parsed.NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID]) {
    throw new Error(
      `NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID "${parsed.NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID}" missing from NOTIFICATION_PAYLOAD_MAC_KEYS.`
    );
  }

  const explicitBaseUrl =
    parseHttpUrl(parsed.RESEND_API_BASE_URL, 'RESEND_API_BASE_URL') ??
    parseHttpUrl(parsed.RESEND_BASE_URL, 'RESEND_BASE_URL');
  const devMailboxUrl =
    parsed.NODE_ENV !== 'production'
      ? parseHttpUrl(parsed.DEV_MAILBOX_URL, 'DEV_MAILBOX_URL')
      : undefined;

  const resolvedResendBaseUrl =
    explicitBaseUrl ??
    (parsed.RESEND_API_KEY.length > 0 ? 'https://api.resend.com' : devMailboxUrl ?? 'https://api.resend.com');

  const emailFrom =
    parsed.PASSWORD_RESET_EMAIL_FROM?.trim() ||
    parsed.RESEND_FROM_EMAIL?.trim() ||
    'Cinora <no-reply@cinora.vn>';
  const emailReplyTo = parsed.PASSWORD_RESET_EMAIL_REPLY_TO?.trim() || 'hotro@cinora.vn';
  const brandName = parsed.PASSWORD_RESET_EMAIL_BRAND_NAME?.trim() || 'CINORA';

  return {
    nodeEnv: parsed.NODE_ENV,
    databaseUrl: parsed.NOTIFICATION_DATABASE_URL,
    identityInternalBaseUrl: parsed.IDENTITY_INTERNAL_BASE_URL.replace(/\/+$/, ''),
    internalServiceKey: parsed.NOTIFICATION_INTERNAL_SERVICE_KEY,
    servicePrincipal: parsed.NOTIFICATION_SERVICE_PRINCIPAL,
    payloadMacKeys,
    activePayloadMacKeyId: parsed.NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID,
    resendApiKey: parsed.RESEND_API_KEY,
    resendApiBaseUrl: resolvedResendBaseUrl,
    resendWebhookSecret: parsed.RESEND_WEBHOOK_SECRET,
    emailFrom,
    emailReplyTo,
    brandName,
    leaseMs: parsed.NOTIFICATION_LEASE_MS,
  };
}
