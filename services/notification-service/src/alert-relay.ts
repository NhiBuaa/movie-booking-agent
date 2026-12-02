import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { safeNotificationErrorCode } from './error-codes.ts';

type OperationalAlertType = 'DISPATCH_EXHAUSTED' | 'DISPATCH_BOUNCED';

interface OperationalAlertPayload {
  alertId: string;
  intentId: string;
  alertType: OperationalAlertType;
  errorCode: string;
  createdAt: string;
}

interface ClaimedAlertRow {
  id: string;
  intent_id: string;
  alert_type: OperationalAlertType;
  error_code: string;
  created_at: Date;
  attempts: number;
}

export type OperationalAlertSender = (payload: OperationalAlertPayload) => Promise<void>;

const DEFAULT_ALERT_TIMEOUT_MS = 4_000;
const ALERT_LEASE_INTERVAL = '30 seconds';

export async function enqueueOperationalAlert(
  client: pg.PoolClient,
  alert: { intentId: string; alertType: OperationalAlertType; errorCode: string; createdAt: Date }
): Promise<void> {
  await client.query(
    `INSERT INTO "notification_operational_alerts" (
       "id", "intent_id", "alert_type", "error_code", "created_at"
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ("intent_id", "alert_type") DO NOTHING`,
    [randomUUID(), alert.intentId, alert.alertType, safeNotificationErrorCode(alert.errorCode), alert.createdAt]
  );
}

export function createHttpAlertWebhookSender(
  endpoint: string,
  timeoutMs = DEFAULT_ALERT_TIMEOUT_MS
): OperationalAlertSender {
  return async (payload) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': payload.alertId,
      },
      body: JSON.stringify(payload),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error('ALERT_DELIVERY_ERROR');
  };
}

export async function dispatchPendingOperationalAlerts(input: {
  pool: pg.Pool;
  sender?: OperationalAlertSender;
  now?: () => Date;
  batchSize?: number;
  onLog?: (entry: Record<string, unknown>) => void;
}): Promise<{ attempted: number; sent: number; failed: number }> {
  const { pool, sender, now, batchSize = 20, onLog } = input;
  const counts = { attempted: 0, sent: 0, failed: 0 };
  if (!sender) return counts;

  for (let i = 0; i < batchSize; i++) {
    const token = randomUUID();
    const selected = await pool.query<ClaimedAlertRow>(
      `WITH instant AS (SELECT COALESCE($1::timestamptz, clock_timestamp()) AS at),
            due AS (
              SELECT alert.id
                FROM notification_operational_alerts alert, instant
               WHERE alert.status IN ('PENDING', 'FAILED')
                 AND alert.alert_type IN ('DISPATCH_EXHAUSTED', 'DISPATCH_BOUNCED')
                 AND COALESCE(alert.next_attempt_at, alert.created_at) <= instant.at
                 AND (alert.lease_expires_at IS NULL OR alert.lease_expires_at <= instant.at)
               ORDER BY COALESCE(alert.next_attempt_at, alert.created_at), alert.created_at, alert.id
               LIMIT 1
               FOR UPDATE OF alert SKIP LOCKED
            )
       UPDATE notification_operational_alerts alert
          SET lease_token = $2, lease_expires_at = instant.at + $3::interval, attempts = alert.attempts + 1
         FROM due, instant
        WHERE alert.id = due.id
       RETURNING alert.id, alert.intent_id, alert.alert_type, alert.error_code, alert.created_at, alert.attempts`,
      [now?.() ?? null, token, ALERT_LEASE_INTERVAL]
    );
    const row = selected.rows[0];
    if (!row) break;
    counts.attempted += 1;
    const errorCode = safeNotificationErrorCode(row.error_code);

    let delivered = false;
    try {
      await sender({
        alertId: row.id,
        intentId: row.intent_id,
        alertType: row.alert_type,
        errorCode,
        createdAt: row.created_at.toISOString(),
      });
      delivered = true;
    } catch {
      // The original transport or upstream error can include response content.
    }

    if (delivered) {
      const ack = await pool.query(
        `WITH instant AS (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS at),
              acknowledged AS (
                UPDATE notification_operational_alerts alert
                   SET status = 'SENT', sent_at = instant.at, last_error = NULL,
                       lease_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
                  FROM instant
                 WHERE alert.id = $1 AND alert.lease_token = $2 AND alert.lease_expires_at > instant.at
                RETURNING alert.intent_id, alert.sent_at, alert.alert_type
              ),
              stamped AS (
                UPDATE email_dispatch_intents intent
                   SET operational_alert_emitted_at = COALESCE(intent.operational_alert_emitted_at, acknowledged.sent_at),
                       updated_at = acknowledged.sent_at
                  FROM acknowledged
                 WHERE intent.id = acknowledged.intent_id AND acknowledged.alert_type = 'DISPATCH_EXHAUSTED'
              )
         SELECT 1 FROM acknowledged`,
        [row.id, token, now?.() ?? null]
      );
      counts.sent += ack.rowCount ?? 0;
    } else {
      const reason = 'ALERT_DELIVERY_ERROR';
      const retrySeconds = Math.min(300, 5 * 2 ** Math.min(6, row.attempts - 1));
      const failure = await pool.query(
        `WITH instant AS (SELECT COALESCE($3::timestamptz, clock_timestamp()) AS at)
         UPDATE notification_operational_alerts alert
            SET status = 'FAILED', last_error = $4, lease_token = NULL, lease_expires_at = NULL,
                next_attempt_at = instant.at + make_interval(secs => $5)
           FROM instant
          WHERE alert.id = $1 AND alert.lease_token = $2 AND alert.lease_expires_at > instant.at`,
        [row.id, token, now?.() ?? null, reason, retrySeconds]
      );
      counts.failed += failure.rowCount ?? 0;
      onLog?.({
        level: 'error',
        component: 'notification-alert-relay',
        event: 'OPERATIONAL_ALERT_DELIVERY_FAILED',
        alertId: row.id,
        intentId: row.intent_id,
        errorCode: reason,
      });
    }
  }
  return counts;
}
