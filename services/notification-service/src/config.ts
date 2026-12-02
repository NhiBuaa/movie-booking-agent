import fs from 'node:fs';
import type { TlsCertificateBundle } from '@platform/contracts/server/mtls-transport';

export interface NotificationConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  bindHost: '127.0.0.1' | '::1' | 'localhost' | '0.0.0.0';
  databaseUrl: string;
  identityInternalUrl: string;
  identityInternalCaPem?: string;
  identityInternalClientTls?: TlsCertificateBundle;
  claimCheckServiceKey: string;
  resendApiKey: string;
  resendFromEmail: string;
  resendWebhookSecret: string;
  resendBaseUrl?: string;
  alertWebhookUrl?: string;
  kafkaBrokers: string[];
  kafkaClientId: string;
  kafkaGroupId: string;
  kafkaOutboxTopic: string;
  workerPollIntervalMs: number;
  workerLeaseSeconds: number;
  maxDeliveryAttempts: number;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function parseBindHost(raw: string | undefined): NotificationConfig['bindHost'] {
  const candidate = (raw ?? '0.0.0.0').trim();
  if (
    candidate === '127.0.0.1' ||
    candidate === '::1' ||
    candidate === 'localhost' ||
    candidate === '0.0.0.0'
  ) {
    return candidate;
  }
  throw new Error('NOTIFICATION_BIND_HOST must be one of 127.0.0.1, ::1, localhost, or 0.0.0.0.');
}

function requireNonEmpty(value: string | undefined, name: string): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${name} is required.`);
  }
  return value.trim();
}

export function resolveNotificationDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const explicitUrl = env.NOTIFICATION_DATABASE_URL?.trim() || env.DATABASE_URL?.trim();
  if (explicitUrl) return explicitUrl;

  const host = requireNonEmpty(env.PGHOST, 'PGHOST or NOTIFICATION_DATABASE_URL');
  const user = encodeURIComponent(requireNonEmpty(env.PGUSER, 'PGUSER'));
  const password = env.PGPASSWORD;
  if (!password) throw new Error('PGPASSWORD is required.');
  const database = encodeURIComponent(requireNonEmpty(env.PGDATABASE, 'PGDATABASE'));
  return `postgresql://${user}:${encodeURIComponent(password)}@${host}:5432/${database}`;
}

function loadOptionalPem(
  pemEnv: string | undefined,
  fileEnv: string | undefined,
  label: string
): string | undefined {
  if (pemEnv && pemEnv.trim().length > 0) {
    return pemEnv.trim().replace(/\\n/g, '\n');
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

function validateServiceUrl(
  rawUrl: string,
  envName: string,
  nodeEnv: NotificationConfig['nodeEnv'],
  { allowDevHttp = false, preserveRequestTarget = false } = {}
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${envName} must be a valid URL.`);
  }
  if (parsed.protocol === 'http:') {
    if (nodeEnv === 'production') {
      throw new Error(`${envName} must use https:// in production.`);
    }
    if (!isLoopbackHostname(parsed.hostname) && !allowDevHttp) {
      throw new Error(
        `${envName} may use http:// only on loopback hosts (or when IDENTITY_INTERNAL_ALLOW_DEV_HTTP=true in non-production).`
      );
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error(`${envName} must use https:// or http:// protocol.`);
  }

  const requestTarget = preserveRequestTarget
    ? parsed.pathname + parsed.search
    : parsed.pathname.replace(/\/+$/, '');
  return parsed.origin + requestTarget;
}

export function loadNotificationConfig(env: NodeJS.ProcessEnv = process.env): NotificationConfig {
  const nodeEnv =
    env.NODE_ENV === 'production' || env.NODE_ENV === 'test' || env.NODE_ENV === 'development'
      ? env.NODE_ENV
      : 'development';

  const port = Number.parseInt(env.NOTIFICATION_PORT ?? '4020', 10);
  if (!Number.isInteger(port) || port < (nodeEnv === 'test' ? 0 : 1) || port > 65535) {
    throw new Error('NOTIFICATION_PORT must be a valid TCP port.');
  }

  const databaseUrl = resolveNotificationDatabaseUrl(env);
  const rawIdentityUrl = requireNonEmpty(
    env.IDENTITY_INTERNAL_URL ?? (nodeEnv === 'production' ? undefined : 'http://127.0.0.1:4010'),
    'IDENTITY_INTERNAL_URL'
  );
  const allowDevHttp = env.IDENTITY_INTERNAL_ALLOW_DEV_HTTP === 'true';
  const identityInternalUrl = validateServiceUrl(
    rawIdentityUrl,
    'IDENTITY_INTERNAL_URL',
    nodeEnv,
    { allowDevHttp }
  );

  const identityInternalCaPem = loadOptionalPem(
    env.NOTIFICATION_MTLS_CA_PEM,
    env.NOTIFICATION_MTLS_CA_FILE,
    'NOTIFICATION_MTLS_CA'
  ) ?? loadOptionalPem(
    env.IDENTITY_INTERNAL_CA_PEM,
    env.IDENTITY_INTERNAL_CA_FILE,
    'IDENTITY_INTERNAL_CA'
  );
  if (nodeEnv === 'production' && !identityInternalCaPem) {
    throw new Error('NOTIFICATION_MTLS_CA_FILE or IDENTITY_INTERNAL_CA_FILE (or inline PEM) is required in production.');
  }
  const cert = loadOptionalPem(env.NOTIFICATION_MTLS_CERT_PEM, env.NOTIFICATION_MTLS_CERT_FILE, 'NOTIFICATION_MTLS_CERT');
  const key = loadOptionalPem(env.NOTIFICATION_MTLS_KEY_PEM, env.NOTIFICATION_MTLS_KEY_FILE, 'NOTIFICATION_MTLS_KEY');
  if ((nodeEnv === 'production' || cert || key) && (!cert || !key || !identityInternalCaPem)) {
    throw new Error('Paired NOTIFICATION_MTLS_CERT and NOTIFICATION_MTLS_KEY plus a CA are required for mTLS.');
  }
  const identityInternalClientTls = cert && key && identityInternalCaPem
    ? { cert, key, ca: identityInternalCaPem }
    : undefined;
  if (identityInternalClientTls && !identityInternalUrl.startsWith('https://')) {
    throw new Error('IDENTITY_INTERNAL_URL must use https:// when mTLS is configured.');
  }

  // Dedicated Claim Check credential (`#3`) — never falls back to BFF INTERNAL_SERVICE_KEY.
  const claimCheckServiceKey = requireNonEmpty(
    env.CLAIM_CHECK_SERVICE_KEY,
    'CLAIM_CHECK_SERVICE_KEY'
  );
  if (claimCheckServiceKey.length < 32) {
    throw new Error('CLAIM_CHECK_SERVICE_KEY must be at least 32 characters.');
  }

  const brokersRaw = (env.KAFKA_BROKERS ?? 'localhost:9092').trim();
  const kafkaBrokers = brokersRaw
    .split(',')
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  if (kafkaBrokers.length === 0) {
    throw new Error('KAFKA_BROKERS must contain at least one broker address.');
  }

  const resendBaseUrlRaw = env.RESEND_BASE_URL?.trim();
  const resendBaseUrl = resendBaseUrlRaw
    ? validateServiceUrl(resendBaseUrlRaw, 'RESEND_BASE_URL', nodeEnv)
    : undefined;

  const alertWebhookRaw = (env.NOTIFICATION_ALERT_WEBHOOK_URL ?? env.ALERT_WEBHOOK_URL)?.trim();
  const alertWebhookUrl = alertWebhookRaw
    ? validateServiceUrl(alertWebhookRaw, 'NOTIFICATION_ALERT_WEBHOOK_URL', nodeEnv, { preserveRequestTarget: true })
    : undefined;

  return {
    nodeEnv,
    port,
    bindHost: parseBindHost(env.NOTIFICATION_BIND_HOST),
    databaseUrl,
    identityInternalUrl,
    ...(identityInternalCaPem ? { identityInternalCaPem } : {}),
    ...(identityInternalClientTls ? { identityInternalClientTls } : {}),
    claimCheckServiceKey,
    resendApiKey: env.RESEND_API_KEY?.trim() ?? '',
    resendFromEmail: env.RESEND_FROM_EMAIL?.trim() ?? '',
    resendWebhookSecret: env.RESEND_WEBHOOK_SECRET?.trim() ?? '',
    ...(resendBaseUrl ? { resendBaseUrl } : {}),
    ...(alertWebhookUrl ? { alertWebhookUrl } : {}),
    kafkaBrokers,
    kafkaClientId: env.KAFKA_CLIENT_ID?.trim() || 'notification-service',
    kafkaGroupId: env.KAFKA_GROUP_ID?.trim() || 'notification-service-email-dispatcher',
    kafkaOutboxTopic: env.KAFKA_OUTBOX_TOPIC?.trim() || 'outbox.event.notification',
    workerPollIntervalMs: Math.max(100, Number.parseInt(env.WORKER_POLL_INTERVAL_MS ?? '500', 10) || 500),
    workerLeaseSeconds: Math.max(5, Number.parseInt(env.WORKER_LEASE_SECONDS ?? '30', 10) || 30),
    maxDeliveryAttempts: Math.max(1, Number.parseInt(env.MAX_DELIVERY_ATTEMPTS ?? '5', 10) || 5),
  };
}
