import fs from 'node:fs';

export interface IdentityConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  bindHost: '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0';
  baseUrl: string;
  databaseUrl: string;
  redisUrl: string;
  betterAuthSecret: string;
  rateLimitHmacSecret: string;
  otpHmacSecret: string;
  claimCheckEncryptionKey: string;
  strictVerificationLimiter: boolean;
  trustedWebOrigins: string[];
  trustedNativeSchemes: string[];
  trustProxy: boolean;
  internalServiceKey?: string;
  claimCheckServiceKey?: string;
  tlsCertPem?: string;
  tlsKeyPem?: string;
  auditCollectorUrl?: string;
  isTestMode: boolean;
  bodyLimitBytes: number;
  argon2MaxConcurrency: number;
  enableDiagnosticExport: boolean;
}

const MIN_SECRET_LENGTH = 32;
const FIXED_BODY_LIMIT_BYTES = 16 * 1024;
const FIXED_ARGON2_MAX_CONCURRENCY = 2;

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]';
}

function parseExactOrigins(raw: string | undefined, envName: string): string[] {
  if (!raw || raw.trim().length === 0) {
    throw new Error(`${envName} is required and must contain at least one exact origin.`);
  }
  const items = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (items.length === 0) {
    throw new Error(`${envName} must not be empty.`);
  }

  const normalized: string[] = [];
  for (const item of items) {
    if (item.includes('*')) {
      throw new Error(`${envName} must not contain wildcard origins: ${item}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(item);
    } catch {
      throw new Error(`${envName} contains invalid URL origin: ${item}`);
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
      throw new Error(`${envName} requires https:// for non-loopback origins: ${item}`);
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error(`${envName} entries must be exact scheme://host[:port] origins without path/query: ${item}`);
    }
    normalized.push(parsed.origin);
  }
  return Array.from(new Set(normalized));
}

function parseNativeSchemes(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return ['cinora://', 'exp://'];
  }
  const schemes = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  for (const scheme of schemes) {
    if (scheme.includes('*') || !scheme.endsWith('://')) {
      throw new Error(`IDENTITY_TRUSTED_NATIVE_SCHEMES must be exact '<scheme>://' prefixes: ${scheme}`);
    }
  }
  return Array.from(new Set(schemes));
}

function requireUrl(raw: string | undefined, envName: string, allowedProtocols: string[]): string {
  if (!raw || raw.trim().length === 0) {
    throw new Error(`${envName} is required.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${envName} must be a valid URL.`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`${envName} has unsupported protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

function requireSecret(raw: string | undefined, envName: string): string {
  if (!raw || raw.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(`${envName} is required and must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  return raw;
}

function loadOptionalPem(pemEnv: string | undefined, fileEnv: string | undefined, label: string): string | undefined {
  if (pemEnv && pemEnv.trim().length > 0) {
    return pemEnv.trim();
  }
  if (fileEnv && fileEnv.trim().length > 0) {
    try {
      const content = fs.readFileSync(fileEnv.trim(), 'utf8').trim();
      if (!content) {
        throw new Error(`${label} file is empty.`);
      }
      return content;
    } catch (err) {
      throw new Error(
        `Unable to load ${label} from ${fileEnv.trim()}: ${err instanceof Error ? err.message : 'read error'}`
      );
    }
  }
  return undefined;
}

const ALLOWED_BIND_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '0.0.0.0'] as const);

function parseBindHost(raw: string | undefined): '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0' {
  const candidate = (raw ?? '127.0.0.1').trim();
  if (!ALLOWED_BIND_HOSTS.has(candidate as '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0')) {
    throw new Error('IDENTITY_BIND_HOST must be one of 127.0.0.1, ::1, localhost, or 0.0.0.0.');
  }
  return candidate as '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0';
}

export function loadIdentityConfig(env: NodeJS.ProcessEnv = process.env): IdentityConfig {
  const nodeEnv =
    env.NODE_ENV === 'production' || env.NODE_ENV === 'test' || env.NODE_ENV === 'development'
      ? env.NODE_ENV
      : 'development';

  const isTestMode = env.IDENTITY_TEST_MODE === 'true' || nodeEnv === 'test';
  const baseUrlRaw = requireUrl(env.IDENTITY_BASE_URL, 'IDENTITY_BASE_URL', ['http:', 'https:']);
  const parsedBase = new URL(baseUrlRaw);

  if (parsedBase.protocol === 'http:') {
    if (nodeEnv === 'production' || !isLoopbackHostname(parsedBase.hostname)) {
      throw new Error('IDENTITY_BASE_URL may use http:// only on loopback hosts in non-production environments.');
    }
  }

  const databaseUrl = requireUrl(env.IDENTITY_DATABASE_URL, 'IDENTITY_DATABASE_URL', ['postgres:', 'postgresql:']);
  const redisUrl = requireUrl(env.IDENTITY_REDIS_URL, 'IDENTITY_REDIS_URL', ['redis:', 'rediss:']);
  const betterAuthSecret = requireSecret(env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET');
  const rateLimitHmacSecret = requireSecret(env.IDENTITY_RATE_LIMIT_HMAC_SECRET, 'IDENTITY_RATE_LIMIT_HMAC_SECRET');
  const rawOtpHmacSecret = env.OTP_HMAC_SECRET?.trim();
  const otpHmacSecret =
    rawOtpHmacSecret && rawOtpHmacSecret.length > 0
      ? requireSecret(rawOtpHmacSecret, 'OTP_HMAC_SECRET')
      : nodeEnv === 'production'
        ? requireSecret(undefined, 'OTP_HMAC_SECRET')
        : `${betterAuthSecret}:dev-otp-hmac-key`;
  const rawClaimCheckKey = env.CLAIM_CHECK_ENCRYPTION_KEY?.trim();
  const claimCheckEncryptionKey =
    rawClaimCheckKey && rawClaimCheckKey.length > 0
      ? requireSecret(rawClaimCheckKey, 'CLAIM_CHECK_ENCRYPTION_KEY')
      : nodeEnv === 'production'
        ? requireSecret(undefined, 'CLAIM_CHECK_ENCRYPTION_KEY')
        : `${betterAuthSecret}:dev-claim-check-aes`;
  const strictVerificationLimiter =
    env.EMAIL_VERIFICATION_STRICT_LIMITER !== undefined
      ? env.EMAIL_VERIFICATION_STRICT_LIMITER === 'true'
      : true;
  const trustedWebOrigins = parseExactOrigins(env.IDENTITY_TRUSTED_WEB_ORIGINS, 'IDENTITY_TRUSTED_WEB_ORIGINS');
  const trustedNativeSchemes = parseNativeSchemes(env.IDENTITY_TRUSTED_NATIVE_SCHEMES);

  const rawInternalKey = env.IDENTITY_INTERNAL_SERVICE_KEY ?? env.INTERNAL_SERVICE_KEY;
  const internalServiceKey =
    rawInternalKey !== undefined && rawInternalKey.trim().length > 0
      ? requireSecret(rawInternalKey, 'INTERNAL_SERVICE_KEY')
      : undefined;

  // Separate dedicated Claim Check credential (`#3`) — NEVER falls back to INTERNAL_SERVICE_KEY.
  const rawClaimCheckServiceKey = env.CLAIM_CHECK_SERVICE_KEY;
  const claimCheckServiceKey =
    rawClaimCheckServiceKey !== undefined && rawClaimCheckServiceKey.trim().length > 0
      ? requireSecret(rawClaimCheckServiceKey, 'CLAIM_CHECK_SERVICE_KEY')
      : nodeEnv === 'production'
        ? requireSecret(undefined, 'CLAIM_CHECK_SERVICE_KEY')
        : undefined;

  if (internalServiceKey && claimCheckServiceKey && internalServiceKey === claimCheckServiceKey) {
    throw new Error('CLAIM_CHECK_SERVICE_KEY must be distinct from INTERNAL_SERVICE_KEY.');
  }

  const tlsCertPem = loadOptionalPem(env.IDENTITY_TLS_CERT_PEM, env.IDENTITY_TLS_CERT_FILE, 'IDENTITY_TLS_CERT');
  const tlsKeyPem = loadOptionalPem(env.IDENTITY_TLS_KEY_PEM, env.IDENTITY_TLS_KEY_FILE, 'IDENTITY_TLS_KEY');
  if ((nodeEnv === 'production' || tlsCertPem || tlsKeyPem) && (!tlsCertPem || !tlsKeyPem)) {
    throw new Error('Both IDENTITY_TLS_CERT_FILE and IDENTITY_TLS_KEY_FILE must be provided together.');
  }

  const auditCollectorUrl =
    env.IDENTITY_AUDIT_COLLECTOR_URL && env.IDENTITY_AUDIT_COLLECTOR_URL.trim().length > 0
      ? requireUrl(
          env.IDENTITY_AUDIT_COLLECTOR_URL,
          'IDENTITY_AUDIT_COLLECTOR_URL',
          nodeEnv === 'production' ? ['https:'] : ['http:', 'https:']
        )
      : undefined;
  if (auditCollectorUrl) {
    const parsedAuditUrl = new URL(auditCollectorUrl);
    if (parsedAuditUrl.protocol === 'http:' && !isLoopbackHostname(parsedAuditUrl.hostname)) {
      throw new Error('IDENTITY_AUDIT_COLLECTOR_URL may use http:// only on loopback hosts.');
    }
  }

  const bindHost = parseBindHost(env.IDENTITY_BIND_HOST);
  const port = Number.parseInt(env.IDENTITY_PORT ?? (parsedBase.port || '4010'), 10);
  if (!Number.isInteger(port) || port < (isTestMode ? 0 : 1) || port > 65535) {
    throw new Error('IDENTITY_PORT must be a valid TCP port (1-65535).');
  }

  if (env.IDENTITY_ENABLE_DIAGNOSTIC_EXPORT === 'true') {
    throw new Error(
      'IDENTITY_ENABLE_DIAGNOSTIC_EXPORT cannot be enabled without configured NFR-PRIV-01 auto-expiry storage and access controls.'
    );
  }

  return {
    nodeEnv,
    port,
    bindHost,
    baseUrl: parsedBase.origin,
    databaseUrl,
    redisUrl,
    betterAuthSecret,
    rateLimitHmacSecret,
    otpHmacSecret,
    claimCheckEncryptionKey,
    strictVerificationLimiter,
    trustedWebOrigins,
    trustedNativeSchemes,
    trustProxy: env.IDENTITY_TRUST_PROXY === 'true',
    internalServiceKey,
    claimCheckServiceKey,
    tlsCertPem,
    tlsKeyPem,
    auditCollectorUrl,
    isTestMode,
    bodyLimitBytes: FIXED_BODY_LIMIT_BYTES,
    argon2MaxConcurrency: FIXED_ARGON2_MAX_CONCURRENCY,
    enableDiagnosticExport: false,
  };
}
