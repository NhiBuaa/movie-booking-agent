export interface IdentityConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  bindHost: '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0';
  baseUrl: string;
  databaseUrl: string;
  redisUrl: string;
  betterAuthSecret: string;
  rateLimitHmacSecret: string;
  emailQuotaHmacKey: string;
  mfaRecoveryHmacKey: string;
  claimCheckEncryptionKey: string;
  claimCheckInternalKey: string;
  internalServiceKey: string;
  internalNetworkCidrs: string[];
  trustedWebOrigins: string[];
  trustedNativeSchemes: string[];
  trustProxy: boolean;
  isTestMode: boolean;
  bodyLimitBytes: number;
  a03MaxLoginBodyBytes: number;
  a04MaxMutationBodyBytes: number;
  claimCheckRetentionAfterExpiryMinutes: number;
  auditCollectorUrl?: string;
  argon2MaxConcurrency: number;
  enableDiagnosticExport: boolean;
}

const MIN_SECRET_LENGTH = 32;
const FIXED_BODY_LIMIT_BYTES = 16 * 1024;
const FIXED_A04_BODY_LIMIT_BYTES = 320 * 1024;
const FIXED_ARGON2_MAX_CONCURRENCY = 2;
const DEFAULT_INTERNAL_NETWORK_CIDRS = ['127.0.0.1/32', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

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

function resolveOptionalTestSecret(
  env: NodeJS.ProcessEnv,
  primaryKey: string,
  aliasKey: string,
  isTestMode: boolean,
  testFallback: string
): string {
  const raw = env[primaryKey] ?? env[aliasKey];
  if (raw === undefined || raw.trim().length === 0) {
    if (isTestMode) {
      return testFallback;
    }
    throw new Error(`${primaryKey} (or ${aliasKey}) is required and must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  if (raw.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(`${primaryKey} must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  return raw;
}

function parseCidrList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [...DEFAULT_INTERNAL_NETWORK_CIDRS];
  }
  const cidrs = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (cidrs.length === 0) {
    throw new Error('IDENTITY_INTERNAL_NETWORK_CIDRS must not be empty when explicitly specified.');
  }
  for (const cidr of cidrs) {
    if (!/^([0-9.]{7,15}\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i.test(cidr)) {
      throw new Error(`Invalid CIDR entry in IDENTITY_INTERNAL_NETWORK_CIDRS: ${cidr}`);
    }
  }
  return Array.from(new Set(cidrs));
}

function parsePositiveIntInRange(raw: string | undefined, envName: string, fallback: number, min: number, max: number): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${envName} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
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
  const emailQuotaHmacKey = resolveOptionalTestSecret(
    env,
    'IDENTITY_EMAIL_QUOTA_HMAC_KEY',
    'EMAIL_QUOTA_HMAC_KEY',
    isTestMode,
    'test-only-email-quota-hmac-key-min-32-chars'
  );
  const mfaRecoveryHmacKey = resolveOptionalTestSecret(
    env,
    'IDENTITY_MFA_RECOVERY_HMAC_KEY',
    'MFA_RECOVERY_HMAC_KEY',
    isTestMode,
    'test-only-mfa-recovery-hmac-key-min-32-ch'
  );
  const claimCheckEncryptionKey = resolveOptionalTestSecret(
    env,
    'IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY',
    'CLAIM_CHECK_ENCRYPTION_KEY',
    isTestMode,
    'test-only-claim-check-encrypt-key-32-chars'
  );
  const claimCheckInternalKey = resolveOptionalTestSecret(
    env,
    'IDENTITY_CLAIM_CHECK_INTERNAL_KEY',
    'CLAIM_CHECK_INTERNAL_KEY',
    isTestMode,
    'test-only-claim-check-internal-key-32-chr'
  );
  const internalServiceKey = resolveOptionalTestSecret(
    env,
    'IDENTITY_INTERNAL_SERVICE_KEY',
    'INTERNAL_SERVICE_KEY',
    isTestMode,
    'test-only-internal-service-key-min-32-chars'
  );
  if (claimCheckInternalKey === betterAuthSecret || claimCheckInternalKey === internalServiceKey) {
    throw new Error(
      'IDENTITY_CLAIM_CHECK_INTERNAL_KEY must remain strictly separated from BETTER_AUTH_SECRET and IDENTITY_INTERNAL_SERVICE_KEY.'
    );
  }

  const internalNetworkCidrs = parseCidrList(env.IDENTITY_INTERNAL_NETWORK_CIDRS ?? env.INTERNAL_NETWORK_CIDRS);
  const a03MaxLoginBodyBytes = parsePositiveIntInRange(
    env.A03_MAX_LOGIN_BODY_BYTES,
    'A03_MAX_LOGIN_BODY_BYTES',
    FIXED_BODY_LIMIT_BYTES,
    FIXED_BODY_LIMIT_BYTES,
    FIXED_BODY_LIMIT_BYTES
  );
  const a04MaxMutationBodyBytes = parsePositiveIntInRange(
    env.A04_MAX_MUTATION_BODY_BYTES,
    'A04_MAX_MUTATION_BODY_BYTES',
    FIXED_A04_BODY_LIMIT_BYTES,
    294_972,
    1_048_576
  );
  const claimCheckRetentionAfterExpiryMinutes = parsePositiveIntInRange(
    env.CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES,
    'CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES',
    60,
    15,
    1440
  );
  const auditCollectorUrl =
    env.IDENTITY_AUDIT_COLLECTOR_URL && env.IDENTITY_AUDIT_COLLECTOR_URL.trim().length > 0
      ? requireUrl(env.IDENTITY_AUDIT_COLLECTOR_URL, 'IDENTITY_AUDIT_COLLECTOR_URL', ['http:', 'https:'])
      : undefined;
  const trustedWebOrigins = parseExactOrigins(env.IDENTITY_TRUSTED_WEB_ORIGINS, 'IDENTITY_TRUSTED_WEB_ORIGINS');
  const trustedNativeSchemes = parseNativeSchemes(env.IDENTITY_TRUSTED_NATIVE_SCHEMES);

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
    emailQuotaHmacKey,
    mfaRecoveryHmacKey,
    claimCheckEncryptionKey,
    claimCheckInternalKey,
    internalServiceKey,
    internalNetworkCidrs,
    trustedWebOrigins,
    trustedNativeSchemes,
    trustProxy: env.IDENTITY_TRUST_PROXY === 'true',
    isTestMode,
    bodyLimitBytes: a03MaxLoginBodyBytes,
    a03MaxLoginBodyBytes,
    a04MaxMutationBodyBytes,
    claimCheckRetentionAfterExpiryMinutes,
    ...(auditCollectorUrl ? { auditCollectorUrl } : {}),
    argon2MaxConcurrency: FIXED_ARGON2_MAX_CONCURRENCY,
    enableDiagnosticExport: false,
  };
}
