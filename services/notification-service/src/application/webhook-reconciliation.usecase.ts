import crypto from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { runInPgTransaction } from '../infrastructure/db/pg-tx.ts';
import { DELIVERY_OUTCOME_ORDER } from './claim-check-email.worker.ts';

export const ResendWebhookEventTypeSchema = z.enum([
  'email.sent',
  'email.delivery_delayed',
  'email.delivered',
  'email.bounced',
  'email.failed',
]);

export const ResendWebhookPayloadSchema = z.object({
  type: ResendWebhookEventTypeSchema,
  created_at: z.string().min(1),
  data: z.object({
    email_id: z.string().min(1),
    tags: z
      .union([
        z.record(z.string(), z.string()),
        z.array(z.object({ name: z.string(), value: z.string() })),
      ])
      .optional(),
  }),
});

export function extractIntentRefTagFromWebhook(
  tags: z.infer<typeof ResendWebhookPayloadSchema>['data']['tags']
): string | null {
  if (!tags) return null;
  if (Array.isArray(tags)) {
    const found = tags.find((t) => t.name === 'intent_ref');
    return found?.value ?? null;
  }
  return typeof tags.intent_ref === 'string' ? tags.intent_ref : null;
}

export function verifySvixWebhookSignature(params: {
  svixId: string | null;
  svixTimestamp: string | null;
  svixSignature: string | null;
  rawBody: string;
  webhookSecret: string;
  nowUtcSeconds?: number;
  toleranceSeconds?: number;
}): boolean {
  const { svixId, svixTimestamp, svixSignature, rawBody, webhookSecret } = params;
  if (!svixId || !svixTimestamp || !svixSignature || !webhookSecret) return false;
  if (!/^\d+$/.test(svixTimestamp)) return false;

  const tsSec = Number.parseInt(svixTimestamp, 10);
  const nowSec = params.nowUtcSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? 300;
  if (Math.abs(nowSec - tsSec) > tolerance) {
    return false;
  }

  const secretBase64 = webhookSecret.startsWith('whsec_')
    ? webhookSecret.slice('whsec_'.length)
    : webhookSecret;
  const keyBytes = Buffer.from(secretBase64, 'base64');
  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expectedSigBytes = crypto
    .createHmac('sha256', keyBytes)
    .update(signedContent, 'utf8')
    .digest();

  const signatures = svixSignature.split(' ').map((s) => s.trim()).filter(Boolean);
  for (const token of signatures) {
    const [version, b64] = token.split(',', 2);
    if (version !== 'v1' || !b64) continue;
    const supplied = Buffer.from(b64, 'base64');
    if (
      supplied.length === expectedSigBytes.length &&
      crypto.timingSafeEqual(supplied, expectedSigBytes)
    ) {
      return true;
    }
  }
  return false;
}

const EVENT_TO_DELIVERY_OUTCOME: Record<z.infer<typeof ResendWebhookEventTypeSchema>, string> = {
  'email.sent': 'ACCEPTED_BY_PROVIDER',
  'email.delivery_delayed': 'DELAYED',
  'email.delivered': 'DELIVERED',
  'email.bounced': 'BOUNCED',
  'email.failed': 'PROVIDER_FAILED',
};

const PRESERVED_STOP_STATUSES = new Set([
  'CANCELLED_BY_SOURCE',
  'EXPIRED',
  'FAILED_INVARIANT_MISMATCH',
  'DELIVERY_UNCERTAIN',
  'EXHAUSTED',
  'SENT',
]);

export class WebhookReconciliationUseCase {
  private readonly pool: pg.Pool;
  private readonly onAnomaly?: (info: { code: string; intentId: string }) => void;

  constructor(
    pool: pg.Pool,
    onAnomaly?: (info: { code: string; intentId: string }) => void
  ) {
    this.pool = pool;
    this.onAnomaly = onAnomaly;
  }

  async reconcile(params: {
    svixId: string;
    rawPayload: unknown;
    auditUnmatched?: boolean;
  }): Promise<{
    duplicate: boolean;
    matched: boolean;
    intentId: string | null;
    linkedAttemptId: string | null;
    deliveryOutcome?: string;
    intentStatus?: string;
  }> {
    const parsed = ResendWebhookPayloadSchema.safeParse(params.rawPayload);
    if (!parsed.success) {
      throw new Error('INVALID_WEBHOOK_PAYLOAD');
    }

    const ev = parsed.data;
    const providerMessageId = ev.data.email_id;
    const intentRefTag = extractIntentRefTagFromWebhook(ev.data.tags);
    const targetOutcome = EVENT_TO_DELIVERY_OUTCOME[ev.type];

    return await runInPgTransaction(this.pool, async (client) => {
      // Check dedup first via email_webhook_events
      const dupCheck = await client.query<{ svix_id: string }>(
        `SELECT svix_id FROM email_webhook_events WHERE svix_id = $1::varchar FOR UPDATE`,
        [params.svixId]
      );
      if (dupCheck.rows.length > 0) {
        return { duplicate: true, matched: true, intentId: null, linkedAttemptId: null };
      }

      // Unified lock order: intent FOR UPDATE -> attempt FOR UPDATE
      const intentRes = await client.query<{
        id: string;
        status: string;
        delivery_outcome: string;
        attempt_count: number;
        max_attempts: number;
        provider_message_id: string | null;
      }>(
        `SELECT id, status, delivery_outcome, attempt_count, max_attempts, provider_message_id
         FROM email_dispatch_intents
         WHERE ($1::varchar IS NOT NULL AND intent_ref_tag = $1::varchar)
            OR provider_message_id = $2::varchar
         LIMIT 1
         FOR UPDATE`,
        [intentRefTag, providerMessageId]
      );
      const intent = intentRes.rows[0];

      if (!intent) {
        if (params.auditUnmatched !== false) {
          await client.query(
            `INSERT INTO unmatched_webhook_audit (id, svix_id, provider_message_id, event_type)
             VALUES ($1::uuid, $2::varchar, $3::varchar, $4::varchar)
             ON CONFLICT (svix_id) DO NOTHING`,
            [crypto.randomUUID(), params.svixId, providerMessageId, ev.type]
          );
        }
        return { duplicate: false, matched: false, intentId: null, linkedAttemptId: null };
      }

      // Ambiguity-safe attempt_id resolution: assign ONLY if exactly 1 unambiguous candidate exists
      const attemptsRes = await client.query<{
        id: string;
        status: string;
        provider_message_id: string | null;
      }>(
        `SELECT id, status, provider_message_id
         FROM email_delivery_attempts
         WHERE intent_id = $1::uuid
         ORDER BY attempt_number ASC
         FOR UPDATE`,
        [intent.id]
      );

      const directMatches = attemptsRes.rows.filter(
        (a) => a.provider_message_id === providerMessageId
      );
      const ambiguousCandidates = attemptsRes.rows.filter(
        (a) => a.status === 'AMBIGUOUS_TIMEOUT' || a.status === 'ATTEMPTING'
      );

      let linkedAttemptId: string | null = null;
      if (directMatches.length === 1) {
        linkedAttemptId = directMatches[0]!.id;
      } else if (directMatches.length === 0 && ambiguousCandidates.length === 1) {
        linkedAttemptId = ambiguousCandidates[0]!.id;
      }

      // Monotonic delivery_outcome transition (M2: DELIVERED/BOUNCED terminal preserved if email.failed arrives)
      const currentRank = DELIVERY_OUTCOME_ORDER[intent.delivery_outcome] ?? 0;
      const incomingRank = DELIVERY_OUTCOME_ORDER[targetOutcome] ?? 0;

      let nextOutcome = intent.delivery_outcome;
      if (ev.type === 'email.failed') {
        if (currentRank < 3) {
          nextOutcome = 'PROVIDER_FAILED';
        } else {
          this.onAnomaly?.({ code: 'TERMINAL_OUTCOME_IGNORED_EMAIL_FAILED', intentId: intent.id });
        }
      } else if (incomingRank > currentRank) {
        nextOutcome = targetOutcome;
      }

      // Status transitions preserve stop-reasons & existing HTTP attempt records
      let nextStatus = intent.status;
      if (ev.type === 'email.sent' || ev.type === 'email.delivered') {
        if (!PRESERVED_STOP_STATUSES.has(intent.status) || intent.status === 'DELIVERY_UNCERTAIN') {
          nextStatus = 'SENT';
        }
      } else if (ev.type === 'email.failed') {
        if (!PRESERVED_STOP_STATUSES.has(intent.status)) {
          if (intent.attempt_count >= intent.max_attempts && ambiguousCandidates.length === 0) {
            nextStatus = 'EXHAUSTED';
          }
        }
      }

      const clearLease = nextStatus !== 'SENDING';
      await client.query(
        `UPDATE email_dispatch_intents
         SET delivery_outcome = $2::varchar,
             status = $3::varchar,
             provider_message_id = COALESCE(provider_message_id, $4::varchar),
             lease_owner = CASE WHEN $5::boolean THEN NULL ELSE lease_owner END,
             lease_expires_at = CASE WHEN $5::boolean THEN NULL ELSE lease_expires_at END,
             updated_at = clock_timestamp()
         WHERE id = $1::uuid`,
        [intent.id, nextOutcome, nextStatus, providerMessageId, clearLease]
      );

      await client.query(
        `INSERT INTO email_webhook_events (
           svix_id, intent_id, attempt_id, provider_message_id, event_type, event_created_at
         )
         VALUES ($1::varchar, $2::uuid, $3::uuid, $4::varchar, $5::varchar, $6::timestamptz)
         ON CONFLICT (svix_id) DO NOTHING`,
        [params.svixId, intent.id, linkedAttemptId, providerMessageId, ev.type, ev.created_at]
      );

      return {
        duplicate: false,
        matched: true,
        intentId: intent.id,
        linkedAttemptId,
        deliveryOutcome: nextOutcome,
        intentStatus: nextStatus,
      };
    });
  }
}
