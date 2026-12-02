import { pathToFileURL } from 'node:url';
import { createClaimCheckClient } from './claim-check-client.ts';
import { loadNotificationConfig, type NotificationConfig } from './config.ts';
import { createNotificationDb } from './db/client.ts';
import { runNotificationMigrations } from './db/migrate.ts';
import { createNotificationKafkaConsumer } from './kafka-consumer.ts';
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

export async function startNotificationRuntime(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ config: NotificationConfig; baseUrl: string; close: () => Promise<void> }> {
  const config = loadNotificationConfig(env);
  await runNotificationMigrations(config.databaseUrl);

  const { pool, db } = createNotificationDb(config.databaseUrl, 10);
  const claimCheckClient = createClaimCheckClient({
    identityInternalUrl: config.identityInternalUrl,
    claimCheckServiceKey: config.claimCheckServiceKey,
    caPem: config.identityInternalCaPem,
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

  const server = createNotificationHttpServer({
    pool,
    emailProvider,
    isConsumerReady: () => kafkaConsumer.isReady(),
    onLog: defaultStructuredLog,
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.bindHost, () => resolve());
  });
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
    baseUrl:
      config.bindHost === '0.0.0.0'
        ? `http://127.0.0.1:${addr.port}`
        : `http://${config.bindHost}:${addr.port}`,
    async close() {
      closed = true;
      await worker.stop();
      await kafkaConsumer.stop();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await pool.end();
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
