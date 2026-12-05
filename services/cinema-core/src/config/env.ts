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
  CORE_BOOKING_HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  CORE_BOOKING_HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(4010),
  CORE_BOOKING_PUBLIC_ENABLED: z.enum(['true', 'false']).default('false'),
  CORE_ASSERTION_VERIFICATION_MODE: z.enum(['HS256_TEST_ONLY', 'JWKS']).default('HS256_TEST_ONLY'),
  BOOKING_OUTBOX_RELAY_MODE: z.enum(['DEBEZIUM_KAFKA', 'ISOLATED_POLLING_RELAY']).default('DEBEZIUM_KAFKA'),
  BOOKING_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(20).max(5000).default(100),
  KAFKA_BROKERS: z.string().optional(),
  BOOKING_OUTBOX_KAFKA_TOPIC: z.string().min(1).default('cinema_core.outbox.SHOWTIME'),
  BOOKING_OUTBOX_KAFKA_GROUP_ID: z.string().min(1).default('cinema-core-booking-outbox-sse'),
  BOOKING_OUTBOX_KAFKA_CLIENT_ID: z.string().min(1).default('cinema-core-booking-outbox'),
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
  coreBookingHttpHost: string;
  coreBookingHttpPort: number;
  coreBookingPublicEnabled: boolean;
  coreAssertionVerificationMode: 'HS256_TEST_ONLY' | 'JWKS';
  bookingOutboxRelayMode: 'DEBEZIUM_KAFKA' | 'ISOLATED_POLLING_RELAY';
  bookingOutboxPollIntervalMs: number;
  kafkaBrokers: string[];
  bookingOutboxKafkaTopic: string;
  bookingOutboxKafkaGroupId: string;
  bookingOutboxKafkaClientId: string;
}

export function loadCinemaCoreConfig(
  env: Record<string, string | undefined> = process.env
): CinemaCoreConfig {
  const parsed = CinemaCoreEnvSchema.parse(env);
  const kafkaBrokers = parsed.KAFKA_BROKERS
    ? parsed.KAFKA_BROKERS.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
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
    coreBookingHttpHost: parsed.CORE_BOOKING_HTTP_HOST,
    coreBookingHttpPort: parsed.CORE_BOOKING_HTTP_PORT,
    coreBookingPublicEnabled: parsed.CORE_BOOKING_PUBLIC_ENABLED === 'true',
    coreAssertionVerificationMode: parsed.CORE_ASSERTION_VERIFICATION_MODE,
    bookingOutboxRelayMode: parsed.BOOKING_OUTBOX_RELAY_MODE,
    bookingOutboxPollIntervalMs: parsed.BOOKING_OUTBOX_POLL_INTERVAL_MS,
    kafkaBrokers,
    bookingOutboxKafkaTopic: parsed.BOOKING_OUTBOX_KAFKA_TOPIC,
    bookingOutboxKafkaGroupId: parsed.BOOKING_OUTBOX_KAFKA_GROUP_ID,
    bookingOutboxKafkaClientId: parsed.BOOKING_OUTBOX_KAFKA_CLIENT_ID,
  };
}
