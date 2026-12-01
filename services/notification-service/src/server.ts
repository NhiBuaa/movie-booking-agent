import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type pg from 'pg';
import { enqueueOperationalAlert } from './alert-relay.ts';
import type { EmailProvider, VerifiedResendWebhookEvent } from './providers/resend-client.ts';
import { mapWebhookDispatchStatus, nextWebhookDispatchStatus, webhookBounceErrorCode } from './webhook-status.ts';

const MAX_WEBHOOK_BYTES = 64 * 1024;

async function readBoundedUtf8Body(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;

  return new Promise<string>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        resolve(utf8.decode(Buffer.concat(chunks)));
      } catch {
        reject(new Error('INVALID_WEBHOOK_ENCODING'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function applyResendWebhookEvent(input: {
  pool: pg.Pool;
  event: VerifiedResendWebhookEvent;
  now?: Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): Promise<{ duplicate: boolean; applied: boolean; mappedStatus?: string }> {
  const { pool, event, now = new Date(), onLog } = input;
  const providerEventId = event.eventId;
  const occurredAt = Number.isNaN(Date.parse(event.createdAt)) ? now : new Date(event.createdAt);

  const mappedStatus = mapWebhookDispatchStatus(event.type);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('prov:' || $1))`, [event.emailId]);
    const dedupeRes = await client.query<{ provider_event_id: string }>(
      `INSERT INTO "notification_webhook_events" (
         "provider_event_id", "event_type", "provider_message_id", "occurred_at", "received_at", "applied"
       ) VALUES ($1, $2, $3, $4, $5, false)
       ON CONFLICT ("provider_event_id") DO NOTHING
       RETURNING "provider_event_id"`,
      [providerEventId, event.type, event.emailId, occurredAt, now]
    );

    if (dedupeRes.rows.length === 0) {
      await client.query('COMMIT');
      return { duplicate: true, applied: false };
    }

    const existing = await client.query<{ id: string; status: string }>(
      `SELECT "id", "status"
         FROM "email_dispatch_intents"
        WHERE "provider_message_id" = $1
        FOR UPDATE`,
      [event.emailId]
    );
    let intent = existing.rows[0];
    if (!intent && event.dispatchIntentId) {
      const correlated = await client.query<{ id: string; status: string }>(
        `UPDATE "email_dispatch_intents" intent
            SET "provider_message_id" = $1
          WHERE intent."id" = $2
            AND intent."provider_message_id" IS NULL
            AND EXISTS (
              SELECT 1 FROM "email_delivery_attempts" attempt
               WHERE attempt."intent_id" = intent."id" AND attempt."resend_correlation_enabled"
            )
         RETURNING intent."id", intent."status"`,
        [event.emailId, event.dispatchIntentId]
      );
      intent = correlated.rows[0];
    }
    const currentStatusBefore = intent?.status;
    const nextStatus = currentStatusBefore && nextWebhookDispatchStatus(currentStatusBefore, event.type);
    const applied = Boolean(nextStatus);
    if (intent && nextStatus) {
      await client.query(
        `UPDATE "email_dispatch_intents"
            SET "status" = $2,
                "updated_at" = $3
          WHERE "id" = $1`,
        [intent.id, nextStatus, now]
      );
      await client.query(
        `UPDATE "notification_webhook_events" SET "applied" = true WHERE "provider_event_id" = $1`,
        [providerEventId]
      );
    }
    const errorCode = webhookBounceErrorCode(event.type);
    if (intent && errorCode) {
      await enqueueOperationalAlert(client, {
        intentId: intent.id,
        alertType: 'DISPATCH_BOUNCED',
        errorCode,
        createdAt: now,
      });
    }

    await client.query('COMMIT');
    if (mappedStatus === 'BOUNCED' && (applied || currentStatusBefore === 'DELIVERED')) {
      onLog?.({
        level: 'warn',
        component: 'notification-webhook',
        event:
          currentStatusBefore === 'DELIVERED' && !applied
            ? 'EMAIL_LATE_BOUNCE_AFTER_DELIVERED'
            : 'EMAIL_BOUNCED_WEBHOOK',
        providerMessageId: event.emailId,
        eventType: event.type,
      });
    }
    return { duplicate: false, applied, mappedStatus };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function createNotificationRequestListener(options: {
  pool: pg.Pool;
  emailProvider: EmailProvider;
  isConsumerReady?: () => boolean;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): RequestListener {
  const { pool, emailProvider, isConsumerReady, now = () => new Date(), onLog } = options;

  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (method === 'GET' && pathname === '/health') {
      try {
        await pool.query('SELECT 1');
        const consumerReady = isConsumerReady ? isConsumerReady() : true;
        if (!consumerReady) {
          sendJson(res, 503, {
            status: 'degraded',
            service: 'notification-service',
            consumerReady: false,
            emailConfigured: emailProvider.isConfigured(),
          });
          return;
        }
        sendJson(res, 200, {
          status: 'ok',
          service: 'notification-service',
          consumerReady: true,
          emailConfigured: emailProvider.isConfigured(),
        });
      } catch {
        sendJson(res, 503, { status: 'degraded', service: 'notification-service' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/notifications/webhooks/resend') {
      let rawBody: string;
      try {
        rawBody = await readBoundedUtf8Body(req, MAX_WEBHOOK_BYTES);
      } catch (err) {
        if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { ok: false, errorCode: 'PAYLOAD_TOO_LARGE' });
        } else {
          sendJson(res, 400, { ok: false, errorCode: 'INVALID_WEBHOOK_BODY' });
        }
        return;
      }

      let verifiedEvent: VerifiedResendWebhookEvent | null;
      try {
        verifiedEvent = emailProvider.verifyWebhook({
          rawBody,
          headers: req.headers,
        });
      } catch {
        onLog?.({
          level: 'warn',
          component: 'notification-webhook',
          event: 'WEBHOOK_SIGNATURE_REJECTED',
        });
        sendJson(res, 400, { ok: false, errorCode: 'INVALID_WEBHOOK_SIGNATURE' });
        return;
      }

      if (!verifiedEvent) {
        sendJson(res, 200, { ok: true, applied: false });
        return;
      }

      try {
        const result = await applyResendWebhookEvent({
          pool,
          event: verifiedEvent,
          now: now(),
          onLog,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch {
        sendJson(res, 500, { ok: false, errorCode: 'WEBHOOK_PROCESSING_ERROR' });
      }
      return;
    }

    sendJson(res, 404, { ok: false, errorCode: 'ROUTE_NOT_FOUND' });
  };
}

export function createNotificationHttpServer(options: {
  pool: pg.Pool;
  emailProvider: EmailProvider;
  isConsumerReady?: () => boolean;
  now?: () => Date;
  onLog?: (entry: Record<string, unknown>) => void;
}): http.Server {
  return http.createServer(createNotificationRequestListener(options));
}
