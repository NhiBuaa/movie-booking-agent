import { z } from 'zod';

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
