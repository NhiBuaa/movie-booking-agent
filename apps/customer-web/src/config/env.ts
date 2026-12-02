import { A03_MAX_LOGIN_BODY_BYTES, A04_MAX_MUTATION_BODY_BYTES } from '@platform/contracts';

export interface CustomerWebEnvConfig {
  identityBaseUrl: string | null;
  trustedWebOrigins: string[];
  a03MaxLoginBodyBytes: number;
  a04MaxMutationBodyBytes: number;
  identityTimeoutMs: number;
}

const DEFAULT_IDENTITY_TIMEOUT_MS = 8_000;

function parseOriginList(raw: string | undefined): string[] {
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
  const raw = explicit ?? env.IDENTITY_SERVICE_URL ?? '';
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
  };
}
