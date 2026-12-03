import { A03_MAX_LOGIN_BODY_BYTES, A04_MAX_MUTATION_BODY_BYTES } from '@platform/contracts';
import { z } from 'zod';

export interface CustomerWebEnvConfig {
  identityBaseUrl: string | null;
  trustedWebOrigins: string[];
  a03MaxLoginBodyBytes: number;
  a04MaxMutationBodyBytes: number;
  identityTimeoutMs: number;
  emailChangeV2Enabled: boolean;
}

const DEFAULT_IDENTITY_TIMEOUT_MS = 8_000;

export function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.includes('*')) continue;
    try {
      origins.push(new URL(trimmed).origin);
    } catch {
      // Ignore malformed origin entries
    }
  }
  return Array.from(new Set(origins));
}

function parsePositiveBodyCap(raw: string | undefined, fallback: number, minBytes: number): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < minBytes) {
    return fallback;
  }
  return parsed;
}

export function resolveCustomerWebIdentityBaseUrl(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = explicit ?? env.IDENTITY_SERVICE_URL ?? env.IDENTITY_INTERNAL_BASE_URL ?? '';
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function loadCustomerWebEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: { identityBaseUrl?: string; trustedWebOrigins?: string[]; timeoutMs?: number }
): CustomerWebEnvConfig {
  return {
    identityBaseUrl: resolveCustomerWebIdentityBaseUrl(explicit?.identityBaseUrl, env),
    trustedWebOrigins:
      explicit?.trustedWebOrigins && explicit.trustedWebOrigins.length > 0
        ? explicit.trustedWebOrigins
        : parseOriginList(env.WEB_ALLOWED_ORIGINS ?? env.IDENTITY_TRUSTED_WEB_ORIGINS),
    a03MaxLoginBodyBytes: parsePositiveBodyCap(
      env.A03_MAX_LOGIN_BODY_BYTES,
      A03_MAX_LOGIN_BODY_BYTES,
      1024
    ),
    a04MaxMutationBodyBytes: parsePositiveBodyCap(
      env.A04_MAX_MUTATION_BODY_BYTES,
      A04_MAX_MUTATION_BODY_BYTES,
      294_972
    ),
    identityTimeoutMs: explicit?.timeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS,
    emailChangeV2Enabled: env.WEB_ENABLE_EMAIL_CHANGE_V2 === 'true',
  };
}

const CustomerWebServerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  IDENTITY_SERVICE_URL: z.string().url().optional(),
  IDENTITY_INTERNAL_BASE_URL: z.string().url().optional(),
  WEB_BFF_INTERNAL_SERVICE_KEY: z.string().min(24).optional(),
  EDGE_PROXY_HMAC_SECRET: z.string().min(32).optional(),
  EDGE_SIGNER_REQUIRED: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  IDENTITY_MTLS_REQUIRED: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
});

export interface CustomerWebRecoveryEnv {
  nodeEnv: 'development' | 'test' | 'production';
  identityBaseUrl: string;
  internalServiceKey?: string;
  edgeProxyHmacSecret?: string;
  edgeSignerRequired: boolean;
  identityMtlsRequired: boolean;
}

export function loadCustomerWebRecoveryEnv(
  env: Record<string, string | undefined> = process.env
): CustomerWebRecoveryEnv {
  const parsed = CustomerWebServerEnvSchema.parse(env);
  const identityBaseUrl = (
    parsed.IDENTITY_INTERNAL_BASE_URL ??
    parsed.IDENTITY_SERVICE_URL ??
    'http://127.0.0.1:4010'
  ).replace(/\/+$/, '');

  if (parsed.NODE_ENV === 'production' && parsed.EDGE_SIGNER_REQUIRED === false) {
    throw new Error('EDGE_SIGNER_REQUIRED cannot be disabled in production.');
  }
  const edgeSignerRequired = parsed.EDGE_SIGNER_REQUIRED ?? parsed.NODE_ENV === 'production';
  if (edgeSignerRequired && (!parsed.WEB_BFF_INTERNAL_SERVICE_KEY || !parsed.EDGE_PROXY_HMAC_SECRET)) {
    throw new Error('WEB_BFF_INTERNAL_SERVICE_KEY and EDGE_PROXY_HMAC_SECRET are required when EDGE_SIGNER_REQUIRED is active.');
  }

  let isLoopback = false;
  try {
    const host = new URL(identityBaseUrl).hostname.toLowerCase();
    isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    isLoopback = false;
  }
  const identityMtlsRequired =
    parsed.IDENTITY_MTLS_REQUIRED ?? (parsed.NODE_ENV === 'production' && !isLoopback);

  return {
    nodeEnv: parsed.NODE_ENV,
    identityBaseUrl,
    internalServiceKey: parsed.WEB_BFF_INTERNAL_SERVICE_KEY,
    edgeProxyHmacSecret: parsed.EDGE_PROXY_HMAC_SECRET,
    edgeSignerRequired,
    identityMtlsRequired,
  };
}
