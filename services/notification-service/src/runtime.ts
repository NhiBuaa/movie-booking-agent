import crypto from 'node:crypto';
import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import {
  ClaimCheckEmailWorker,
  createHttpClaimCheckFetchClient,
} from './application/claim-check-email.worker.ts';
import { StaleLeaseReaperWorker } from './application/stale-lease-reaper.worker.ts';
import { WebhookReconciliationUseCase } from './application/webhook-reconciliation.usecase.ts';
import { loadNotificationConfig, type NotificationEnvConfig } from './config/env.ts';
import { createNotificationDb } from './infrastructure/db/client.ts';
import { createHttpResendMailer } from './infrastructure/resend-mailer.ts';
import { handleResendWebhookHttpRequest } from './presentation/http/resend-webhook.controller.ts';

const MAX_BODY_BYTES = 64 * 1024;

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    crypto.timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

async function readBodyText(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

export interface NotificationHttpDeps {
  config: NotificationEnvConfig;
  reconcileUseCase: WebhookReconciliationUseCase;
  ingestDispatchEvent: (rawEvent: unknown) => Promise<{ inserted: boolean; intentId: string | null }>;
}

export function createNotificationRequestListener(deps: NotificationHttpDeps): RequestListener {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { status: 'ok', service: 'notification-service' });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/notifications/webhooks/resend') {
      const rawBody = await readBodyText(req);
      if (rawBody === null) {
        sendJson(res, 413, { success: false, code: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      const normalizedHeaders: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        normalizedHeaders[k] = Array.isArray(v) ? v[0] : v;
      }
      const outcome = await handleResendWebhookHttpRequest({
        headers: normalizedHeaders,
        rawBody,
        config: deps.config,
        reconcileUseCase: deps.reconcileUseCase,
      });
      sendJson(res, outcome.status, outcome.body);
      return;
    }

    // Dev-only outbox dispatch ingest endpoint when Kafka/Debezium isn't running locally
    if (
      deps.config.nodeEnv !== 'production' &&
      method === 'POST' &&
      pathname === '/internal/dev/dispatch-events'
    ) {
      const suppliedKey =
        typeof req.headers['x-internal-service-key'] === 'string'
          ? req.headers['x-internal-service-key'].trim()
          : '';
      if (!suppliedKey || !timingSafeStringEqual(suppliedKey, deps.config.internalServiceKey)) {
        sendJson(res, 401, { success: false, code: 'UNAUTHORIZED_INTERNAL_CALL' });
        return;
      }

      const rawBody = await readBodyText(req);
      if (rawBody === null) {
        sendJson(res, 413, { success: false, code: 'PAYLOAD_TOO_LARGE' });
        return;
      }

      let parsedEvent: unknown;
      try {
        parsedEvent = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { success: false, code: 'MALFORMED_DISPATCH_JSON' });
        return;
      }

      const ingested = await deps.ingestDispatchEvent(parsedEvent);
      sendJson(res, 202, { accepted: true, ...ingested });
      return;
    }

    sendJson(res, 404, { success: false, code: 'NOT_FOUND' });
  };
}

export interface StartedNotificationRuntime {
  config: NotificationEnvConfig;
  pool: pg.Pool;
  server: http.Server;
  baseUrl: string;
  worker: ClaimCheckEmailWorker;
  staleReaper: StaleLeaseReaperWorker;
  close(): Promise<void>;
}

export async function startNotificationRuntime(
  env: Record<string, string | undefined> = process.env
): Promise<StartedNotificationRuntime> {
  const config = loadNotificationConfig(env);
  if (config.nodeEnv === 'production' && !config.resendApiKey) {
    throw new Error('RESEND_API_KEY is required in production for Notification Service.');
  }

  const port = Number.parseInt(env.NOTIFICATION_PORT ?? '4020', 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('NOTIFICATION_PORT must be an integer between 0 and 65535.');
  }
  const bindHost = env.NOTIFICATION_BIND_HOST?.trim() || '0.0.0.0';

  const { pool } = createNotificationDb(config.databaseUrl, 10);
  const claimCheckClient = createHttpClaimCheckFetchClient({
    identityInternalBaseUrl: config.identityInternalBaseUrl,
    internalServiceKey: config.internalServiceKey,
    servicePrincipal: config.servicePrincipal,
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
    onAlert: (alert) => {
      console.error(
        JSON.stringify({
          component: 'notification-service',
          step: 'worker_alert',
          severity: alert.severity,
          code: alert.code,
          intentId: alert.intentId,
        })
      );
    },
  });
  const staleReaper = new StaleLeaseReaperWorker(pool, 15_000);
  const reconcileUseCase = new WebhookReconciliationUseCase(pool);

  staleReaper.start();

  let stopped = false;
  let pollTimer: NodeJS.Timeout | null = null;
  const schedulePoll = (delayMs: number) => {
    if (stopped) return;
    pollTimer = setTimeout(async () => {
      try {
        const res = await worker.processNextDueIntent();
        if (res.processed && res.status && res.status !== 'SENT') {
          console.warn(
            JSON.stringify({
              component: 'notification-service',
              step: 'dispatch_intent',
              intentId: res.intentId,
              status: res.status,
            })
          );
        }
        schedulePoll(res.processed ? 50 : 400);
      } catch {
        schedulePoll(1000);
      }
    }, delayMs);
    pollTimer.unref();
  };
  schedulePoll(200);

  console.info(
    JSON.stringify({
      component: 'notification-service',
      step: 'mailer_configured',
      mode: config.resendApiKey ? 'resend_api_key' : 'dev_fallback',
      targetHost: new URL(config.resendApiBaseUrl).host,
      senderConfigured: Boolean(config.emailFrom),
    })
  );

  const server = http.createServer(
    createNotificationRequestListener({
      config,
      reconcileUseCase,
      ingestDispatchEvent: (raw) => worker.ingestDispatchEvent(raw),
    })
  );

  await new Promise<void>((resolve) => {
    server.listen(port, bindHost, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const displayHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost;

  return {
    config,
    pool,
    server,
    baseUrl: `http://${displayHost}:${addr.port}`,
    worker,
    staleReaper,
    async close() {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      staleReaper.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await pool.end();
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const runtime = await startNotificationRuntime(process.env);
  console.info(JSON.stringify({ component: 'notification-service', step: 'startup', baseUrl: runtime.baseUrl }));
}
