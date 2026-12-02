import { pathToFileURL } from 'node:url';
import { ClaimCheckEmailWorker, createHttpClaimCheckFetchClient } from './application/claim-check-email.worker.ts';
import { StaleLeaseReaperWorker } from './application/stale-lease-reaper.worker.ts';
import { WebhookReconciliationUseCase } from './application/webhook-reconciliation.usecase.ts';
import { createClaimCheckClient } from './claim-check-client.ts';
import { loadNotificationConfig, type NotificationConfig } from './config.ts';
import { loadNotificationConfig as loadRecoveryConfig, type NotificationEnvConfig } from './config/env.ts';
import { createNotificationDb } from './db/client.ts';
import { runNotificationMigrations } from './db/migrate.ts';
import { createNotificationKafkaConsumer } from './kafka-consumer.ts';
import { createNotificationDb as createRecoveryDb } from './infrastructure/db/client.ts';
import { createHttpResendMailer } from './infrastructure/resend-mailer.ts';
import { createResendEmailProvider } from './providers/resend-client.ts';
import { createNotificationHttpServer } from './server.ts';
import { createHttpAlertWebhookSender, startNotificationWorkerLoop } from './worker.ts';

function defaultStructuredLog(entry: Record<string, unknown>): void {
  const serialized = JSON.stringify({ timestamp: new Date().toISOString(), ...entry });
  if (entry.level === 'error') {
    console.error(serialized);
  } else {
    console.info(serialized);
  }
}

function createPasswordRecoveryDispatch(config: NotificationEnvConfig, identityTls?: NotificationConfig['identityInternalClientTls']) {
  const { pool } = createRecoveryDb(config.databaseUrl);
  const claimCheckClient = createHttpClaimCheckFetchClient({
    identityInternalBaseUrl: config.identityInternalBaseUrl,
    internalServiceKey: config.internalServiceKey,
    servicePrincipal: config.servicePrincipal,
    tls: identityTls,
  });
  const mailer = createHttpResendMailer({
    apiKey: config.resendApiKey || 'dev_local_resend_key',
    baseUrl: config.resendApiBaseUrl,
  });
  const worker = new ClaimCheckEmailWorker({
    pool,
    config,
    claimCheckClient,
    mailer,
    onAlert: (alert) => defaultStructuredLog({
      level: 'error',
      component: 'password-recovery-worker',
      event: 'WORKER_ALERT',
      ...alert,
    }),
  });
  const staleReaper = new StaleLeaseReaperWorker(pool);
  const reconcileUseCase = new WebhookReconciliationUseCase(pool);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let processing: Promise<void> | undefined;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      processing = worker.processNextDueIntent().then(
        (result) => schedule(result.processed ? 50 : 400),
        () => schedule(1_000)
      );
    }, delay);
    timer.unref();
  };
  return {
    internalServiceKey: config.internalServiceKey,
    reconcileUseCase,
    ingestDispatchEvent: (rawEvent: unknown) => worker.ingestDispatchEvent(rawEvent),
    start() {
      staleReaper.start();
      schedule(200);
    },
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      staleReaper.stop();
      await processing;
      await pool.end();
    },
  };
}

export async function startNotificationRuntime(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ config: NotificationConfig; baseUrl: string; close: () => Promise<void> }> {
  const config = loadNotificationConfig(env);
  const recoveryConfig = config.nodeEnv !== 'production' && env.NOTIFICATION_INTERNAL_SERVICE_KEY
    ? loadRecoveryConfig({
        ...env,
        NOTIFICATION_DATABASE_URL: config.databaseUrl,
        IDENTITY_INTERNAL_BASE_URL: env.IDENTITY_INTERNAL_BASE_URL || config.identityInternalUrl,
      })
    : undefined;
  await runNotificationMigrations(config.databaseUrl);

  const { pool, db } = createNotificationDb(config.databaseUrl, 10);
  const claimCheckClient = createClaimCheckClient({
    identityInternalUrl: config.identityInternalUrl,
    claimCheckServiceKey: config.claimCheckServiceKey,
    caPem: config.identityInternalCaPem,
    clientTls: config.identityInternalClientTls,
  });
  const emailProvider = createResendEmailProvider({
    apiKey: config.resendApiKey,
    fromEmail: config.resendFromEmail,
    webhookSecret: config.resendWebhookSecret,
    baseUrl: config.resendBaseUrl,
  });

  const kafkaConsumer = createNotificationKafkaConsumer({
    db,
    brokers: config.kafkaBrokers,
    clientId: config.kafkaClientId,
    groupId: config.kafkaGroupId,
    topic: config.kafkaOutboxTopic,
    maxAttempts: config.maxDeliveryAttempts,
    onLog: defaultStructuredLog,
  });

  const passwordRecovery = recoveryConfig
    ? createPasswordRecoveryDispatch(recoveryConfig, config.identityInternalClientTls)
    : undefined;
  const server = createNotificationHttpServer({
    pool,
    emailProvider,
    passwordRecovery,
    isConsumerReady: () => kafkaConsumer.isReady(),
    onLog: defaultStructuredLog,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.bindHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await Promise.allSettled([pool.end(), passwordRecovery?.close()]);
    throw error;
  }
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Notification HTTP server did not bind to an expected TCP port.');
  }

  const alertSender = config.alertWebhookUrl
    ? createHttpAlertWebhookSender(config.alertWebhookUrl)
    : undefined;

  const worker = startNotificationWorkerLoop({
    pool,
    claimCheckClient,
    emailProvider,
    leaseSeconds: config.workerLeaseSeconds,
    pollIntervalMs: config.workerPollIntervalMs,
    ...(alertSender ? { alertSender } : {}),
    onLog: defaultStructuredLog,
  });
  passwordRecovery?.start();

  // Connect Kafka with non-fatal initial retry loop so container starts cleanly while Kafka/Debezium stabilize.
  let closed = false;
  void (async () => {
    while (!closed) {
      try {
        await kafkaConsumer.start();
        break;
      } catch {
        defaultStructuredLog({
          level: 'warn',
          component: 'notification-runtime',
          event: 'KAFKA_CONNECT_RETRY',
          errorCode: 'KAFKA_CONNECT_ERROR',
        });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  })();

  return {
    config,
    baseUrl: `http://${config.bindHost === '0.0.0.0' ? '127.0.0.1' : config.bindHost === '::1' ? '[::1]' : config.bindHost}:${addr.port}`,
    async close() {
      closed = true;
      try {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      } finally {
        await Promise.all([worker.stop(), kafkaConsumer.stop(), passwordRecovery?.close()]);
        await pool.end();
      }
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  try {
    const runtime = await startNotificationRuntime();
    defaultStructuredLog({
      level: 'info',
      component: 'notification-service',
      event: 'STARTUP',
      baseUrl: runtime.baseUrl,
    });
  } catch {
    defaultStructuredLog({
      level: 'error',
      component: 'notification-service',
      event: 'STARTUP_FAILED',
      errorCode: 'STARTUP_FAILED',
    });
    process.exit(1);
  }
}
