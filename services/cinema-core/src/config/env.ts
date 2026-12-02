import { z } from 'zod';

const CinemaCoreEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CINEMA_CORE_DATABASE_URL: z.string().min(1),
  CINEMA_CORE_REDIS_URL: z.string().min(1),
  IDENTITY_INTERNAL_BASE_URL: z.string().url(),
  CINEMA_CORE_INTERNAL_SERVICE_KEY: z.string().min(24),
  CINEMA_CORE_SERVICE_PRINCIPAL: z.string().min(1).default('cinema-core'),
  CINEMA_CORE_CONSUMER_ID: z.string().min(1).default('cinema-core-revocation-projection'),
  CORE_ASSERTION_SIGNING_SECRET: z.string().min(32),
  CORE_ASSERTION_ISSUER: z.string().min(1).default('https://identity.internal'),
  CORE_ASSERTION_AUDIENCE: z.string().min(1).default('cinema-core'),
  CORE_INSTANCE_ID: z.string().min(1).default('core-instance-1'),
  CORE_EXPECTED_INSTANCE_COUNT: z.coerce.number().int().min(1).default(1),
  CORE_WATERMARK_POLL_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  CORE_HEARTBEAT_STALE_SECONDS: z.coerce.number().int().min(5).max(60).default(15),
  CORE_AUTHORIZE_TIMEOUT_MS: z.coerce.number().int().min(100).max(5000).default(1500),
});

export interface CinemaCoreConfig {
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  redisUrl: string;
  identityInternalBaseUrl: string;
  internalServiceKey: string;
  servicePrincipal: string;
  consumerId: string;
  coreAssertionSigningSecret: string;
  coreAssertionIssuer: string;
  coreAssertionAudience: string;
  instanceId: string;
  expectedInstanceCount: number;
  watermarkPollMs: number;
  heartbeatStaleSeconds: number;
  authorizeTimeoutMs: number;
}

export function loadCinemaCoreConfig(
  env: Record<string, string | undefined> = process.env
): CinemaCoreConfig {
  const parsed = CinemaCoreEnvSchema.parse(env);
  return {
    nodeEnv: parsed.NODE_ENV,
    databaseUrl: parsed.CINEMA_CORE_DATABASE_URL,
    redisUrl: parsed.CINEMA_CORE_REDIS_URL,
    identityInternalBaseUrl: parsed.IDENTITY_INTERNAL_BASE_URL.replace(/\/+$/, ''),
    internalServiceKey: parsed.CINEMA_CORE_INTERNAL_SERVICE_KEY,
    servicePrincipal: parsed.CINEMA_CORE_SERVICE_PRINCIPAL,
    consumerId: parsed.CINEMA_CORE_CONSUMER_ID,
    coreAssertionSigningSecret: parsed.CORE_ASSERTION_SIGNING_SECRET,
    coreAssertionIssuer: parsed.CORE_ASSERTION_ISSUER,
    coreAssertionAudience: parsed.CORE_ASSERTION_AUDIENCE,
    instanceId: parsed.CORE_INSTANCE_ID,
    expectedInstanceCount: parsed.CORE_EXPECTED_INSTANCE_COUNT,
    watermarkPollMs: parsed.CORE_WATERMARK_POLL_MS,
    heartbeatStaleSeconds: parsed.CORE_HEARTBEAT_STALE_SECONDS,
    authorizeTimeoutMs: parsed.CORE_AUTHORIZE_TIMEOUT_MS,
  };
}
