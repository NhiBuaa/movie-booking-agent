import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { WebhookReconciliationUseCase } from '../src/application/webhook-reconciliation.usecase.ts';
import { runNotificationMigrations } from '../src/db/migrate.ts';
import { createNotificationDb as createRecoveryDb } from '../src/infrastructure/db/client.ts';
import { createResendEmailProvider } from '../src/providers/resend-client.ts';
import { createNotificationHttpServer } from '../src/server.ts';

describe('T009 — Notification DB migration 0003 & MAC/Outcome invariants', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  const legacyIntentId = randomUUID();
  const legacyAttemptId = randomUUID();

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('notification_mig_test')
      .withUsername('notif_test')
      .withPassword('notif_test_pass')
      .start();
    const url = container.getConnectionUri();
    pool = new pg.Pool({ connectionString: url });
    const legacyMigration = await readFile(
      new URL('../src/infrastructure/db/migrations/0003_recovery_email_delivery.sql', import.meta.url),
      'utf8'
    );
    await pool.query(legacyMigration);
    await pool.query(
      `INSERT INTO public.email_dispatch_intents
        (id, source_event_id, idempotency_key, intent_ref_tag, claim_check_id, claim_expires_at)
        VALUES ($1, $2, 'legacy-delivery', 'legacy-ref-tag', $3, now() + interval '10 minutes')`,
      [legacyIntentId, randomUUID(), randomUUID()]
    );
    await pool.query(
      `INSERT INTO public.email_delivery_attempts
        (id, intent_id, attempt_number, attempt_ref_tag, worker_epoch, status)
        VALUES ($1, $2, 1, 'legacy-attempt-tag', 1, 'ATTEMPTING')`,
      [legacyAttemptId, legacyIntentId]
    );
    await runNotificationMigrations(url);
    await runNotificationMigrations(url);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  }, 30_000);

  it('creates intent/attempt/webhook tables without payload_sha256 and enforces check constraints', async () => {
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'password_recovery' AND table_name = 'email_dispatch_intents'`
    );
    const colNames = cols.rows.map((r) => r.column_name);
    expect(colNames).toContain('payload_mac_version');
    expect(colNames).toContain('payload_mac_key_id');
    expect(colNames).toContain('payload_mac');
    expect(colNames).toContain('delivery_outcome');
    expect(colNames).not.toContain('payload_sha256');
  });

  it('preserves existing A-05 delivery records while provisioning independent A-02 tables', async () => {
    const recovery = await pool.query(
      `SELECT intent.id, attempt.status
       FROM password_recovery.email_dispatch_intents intent
       JOIN password_recovery.email_delivery_attempts attempt ON attempt.intent_id = intent.id
       WHERE attempt.id = $1`,
      [legacyAttemptId]
    );
    expect(recovery.rows).toEqual([{ id: legacyIntentId, status: 'ATTEMPTING' }]);
    const verification = await pool.query('SELECT claim_id FROM public.email_dispatch_intents');
    expect(verification.rows).toEqual([]);
    expect(verification.fields.map((field) => field.name)).toEqual(['claim_id']);
  });

  it('reconciles signed webhooks in their own pipeline over the shared route', async () => {
    const secret = Buffer.from('notification-test-webhook-secret');
    const recoveryPool = createRecoveryDb(container.getConnectionUri()).pool;
    const server = createNotificationHttpServer({
      pool,
      emailProvider: createResendEmailProvider({
        apiKey: '',
        fromEmail: '',
        webhookSecret: `whsec_${secret.toString('base64')}`,
      }),
      passwordRecovery: {
        internalServiceKey: 'unused-test-key',
        reconcileUseCase: new WebhookReconciliationUseCase(recoveryPool),
        ingestDispatchEvent: async () => ({ inserted: false, intentId: null }),
      },
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      const webhookUrl = `http://127.0.0.1:${address.port}/api/v1/notifications/webhooks/resend`;
      const submit = async (id: string, type: string, emailId: string, tags?: unknown) => {
        const now = new Date();
        const timestamp = Math.floor(now.getTime() / 1000).toString();
        const body = JSON.stringify({ type, created_at: now.toISOString(), data: { email_id: emailId, tags } });
        const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64');
        const response = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` },
          body,
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const recoveryProviderId = randomUUID();
      await expect(submit('msg_recovery_tagged', 'email.sent', recoveryProviderId, [
        { name: 'intent_ref', value: 'legacy-ref-tag' },
      ])).resolves.toMatchObject({ success: true, matched: true, intentId: legacyIntentId });
      await expect(submit('msg_recovery_untagged', 'email.delivered', recoveryProviderId))
        .resolves.toMatchObject({ success: true, matched: true, deliveryOutcome: 'DELIVERED' });
      await expect(submit('msg_verification', 'email.delivered', randomUUID(), [
        { name: 'cinora_dispatch_intent', value: randomUUID() },
      ])).resolves.toMatchObject({ ok: true, applied: false });

      const verification = await pool.query('SELECT provider_event_id FROM public.notification_webhook_events');
      expect(verification.rows).toEqual([{ provider_event_id: 'msg_verification' }]);
      const recovery = await recoveryPool.query(
        'SELECT svix_id FROM email_webhook_events ORDER BY svix_id'
      );
      expect(recovery.rows).toEqual([{ svix_id: 'msg_recovery_tagged' }, { svix_id: 'msg_recovery_untagged' }]);
      expect((await recoveryPool.query('SELECT svix_id FROM unmatched_webhook_audit')).rows).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await recoveryPool.end();
    }
  });
});
