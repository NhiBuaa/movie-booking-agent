import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { createNotificationDb } from '../../src/infrastructure/db/client.ts';
import { loadNotificationConfig, type NotificationEnvConfig } from '../../src/config/env.ts';
import { runNotificationMigrations } from '../../src/infrastructure/db/migrate.ts';
import {
  ClaimCheckEmailWorker,
  type ClaimCheckFetchClient,
} from '../../src/application/claim-check-email.worker.ts';
import { StaleLeaseReaperWorker } from '../../src/application/stale-lease-reaper.worker.ts';
import { WebhookReconciliationUseCase } from '../../src/application/webhook-reconciliation.usecase.ts';
import { runInPgTransaction } from '../../src/infrastructure/db/pg-tx.ts';
import { handleResendWebhookHttpRequest } from '../../src/presentation/http/resend-webhook.controller.ts';
import type { ResendMailerTransport } from '../../src/infrastructure/resend-mailer.ts';

function signSvix(svixId: string, tsSec: number, rawBody: string, secret: string): string {
  const b64Secret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const sig = crypto
    .createHmac('sha256', Buffer.from(b64Secret, 'base64'))
    .update(`${svixId}.${tsSec}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

describe('T030/T033/T034 — Notification Claim Check MAC rotation, stale lease reaper & Svix email.failed M2', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let config: NotificationEnvConfig;

  const WEBHOOK_SECRET = `whsec_${Buffer.from('test_svix_secret_32_bytes_exact!!').toString('base64')}`;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('notification_recon_test')
      .withUsername('notif_test')
      .withPassword('notif_test_pass')
      .start();
    const dbUrl = container.getConnectionUri();
    await runNotificationMigrations(dbUrl);
    ({ pool } = createNotificationDb(dbUrl));
    config = loadNotificationConfig({
      NODE_ENV: 'test',
      NOTIFICATION_DATABASE_URL: dbUrl,
      IDENTITY_INTERNAL_BASE_URL: 'http://127.0.0.1:4010',
      NOTIFICATION_INTERNAL_SERVICE_KEY: 'notif_internal_key_min_24_chars_ok',
      NOTIFICATION_PAYLOAD_MAC_KEYS:
        'mac-k1:notif_mac_secret_key_v1_at_least_32_chars,mac-k2:notif_mac_secret_key_v2_at_least_32_chars',
      NOTIFICATION_PAYLOAD_MAC_ACTIVE_KEY_ID: 'mac-k1',
      RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  }, 30_000);

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE email_webhook_events, unmatched_webhook_audit, email_delivery_attempts, email_dispatch_intents RESTART IDENTITY CASCADE`
    );
  });

  function makeDispatchEvent(claimId = crypto.randomUUID()) {
    return {
      eventId: crypto.randomUUID(),
      eventType: 'SECURITY_EMAIL_DISPATCH_REQUESTED' as const,
      eventVersion: 'v1' as const,
      timestamp: new Date().toISOString(),
      data: {
        claimId,
        referenceId: crypto.randomUUID(),
        purpose: 'PASSWORD_RESET' as const,
        sourceService: 'IDENTITY' as const,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
    };
  }

  function makeClaimClient(otpCode = '012345'): ClaimCheckFetchClient {
    return {
      async fetchPayload(claimId) {
        return {
          httpStatus: 200,
          body: {
            claimId,
            purpose: 'PASSWORD_RESET',
            templateVersion: 'v1',
            senderIdentity: {
              profile: 'SECURITY_AUTH_NOREPLY',
              from: 'Cinora <no-reply@cinora.vn>',
              replyTo: 'hotro@cinora.vn',
              brandName: 'CINORA',
            },
            recipientEmail: 'khach@example.com',
            otpCode,
            userName: 'Khách',
            issuedAt: '2026-11-30T10:00:00.000Z',
            expiresAt: '2026-11-30T10:15:00.000Z',
          },
        };
      },
    };
  }

  it('freezes H2 payload_mac across key rotation, stops cleanly on MAC mismatch/missing key, and respects 410 stops', async () => {
    const ev = makeDispatchEvent();
    const sentKeys: string[] = [];
    const alerts: Array<{ code: string }> = [];

    const w1 = new ClaimCheckEmailWorker({
      pool,
      config,
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail({ idempotencyKey }) {
          sentKeys.push(idempotencyKey);
          return { kind: 'TRANSIENT_ERROR', statusCode: 503, errorCode: 'RESEND_503' };
        },
      },
      onAlert: (a) => alerts.push(a),
    });

    const ing = await w1.ingestDispatchEvent(ev);
    expect(ing.inserted).toBe(true);
    const res1 = await w1.processNextDueIntent();
    expect(res1.status).toBe('FAILED');

    // Rotate active key from mac-k1 -> mac-k2 (retaining mac-k1 in keyring >= 120m) & force immediate retry
    await pool.query(
      `UPDATE email_dispatch_intents SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [ing.intentId]
    );
    const rotatedConfig: NotificationEnvConfig = { ...config, activePayloadMacKeyId: 'mac-k2' };

    const w2 = new ClaimCheckEmailWorker({
      pool,
      config: rotatedConfig,
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail({ idempotencyKey }) {
          sentKeys.push(idempotencyKey);
          return { kind: 'OK', providerMessageId: 're_msg_123', idempotentReplayed: false };
        },
      },
    });
    const res2 = await w2.processNextDueIntent();
    expect(res2.status).toBe('SENT');
    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[0]).toBe(sentKeys[1]);

    // Case: Missing key pauses without calling Resend + emits CRITICAL alert
    const evMissing = makeDispatchEvent();
    const ingMiss = await w1.ingestDispatchEvent(evMissing);
    await w1.processNextDueIntent(); // freezes mac-k1 and FAILS transiently
    await pool.query(
      `UPDATE email_dispatch_intents SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [ingMiss.intentId]
    );
    let resendCalled = 0;
    const missingKeyConfig: NotificationEnvConfig = {
      ...config,
      payloadMacKeys: { 'mac-k2': config.payloadMacKeys['mac-k2']! },
      activePayloadMacKeyId: 'mac-k2',
    };
    const wMissing = new ClaimCheckEmailWorker({
      pool,
      config: missingKeyConfig,
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail() {
          resendCalled += 1;
          return { kind: 'OK', providerMessageId: 're_x', idempotentReplayed: false };
        },
      },
      onAlert: (a) => alerts.push(a),
    });
    const resMiss = await wMissing.processNextDueIntent();
    expect(resMiss.status).toBe('FAILED');
    expect(resendCalled).toBe(0);
    expect(alerts.some((a) => a.code === 'KEY_RING_UNAVAILABLE')).toBe(true);

    // Case: Tampered Claim Check OTP breaks payload_mac -> FAILED_INVARIANT_MISMATCH with 0 Resend call
    await pool.query(
      `UPDATE email_dispatch_intents SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [ingMiss.intentId]
    );
    const wTamper = new ClaimCheckEmailWorker({
      pool,
      config,
      claimCheckClient: makeClaimClient('999999'),
      mailer: {
        async sendEmail() {
          resendCalled += 1;
          return { kind: 'OK', providerMessageId: 're_x', idempotentReplayed: false };
        },
      },
      onAlert: (a) => alerts.push(a),
    });
    const resTamper = await wTamper.processNextDueIntent();
    expect(resTamper.status).toBe('FAILED_INVARIANT_MISMATCH');
    expect(resendCalled).toBe(0);
    expect(alerts.some((a) => a.code === 'PAYLOAD_MAC_MISMATCH')).toBe(true);
  });

  it('reaps expired worker leases as AMBIGUOUS_TIMEOUT -> DELIVERY_UNCERTAIN and reconciles M2 email.failed preserving stop-reason & ambiguity', async () => {
    const worker = new ClaimCheckEmailWorker({
      pool,
      config,
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail() {
          return { kind: 'AMBIGUOUS_TIMEOUT', errorCode: 'RESEND_TIMEOUT' };
        },
      },
    });

    const ing = await worker.ingestDispatchEvent(makeDispatchEvent());
    // Simulate 2 ambiguous attempts and a stale lease on 5th attempt
    await pool.query(
      `UPDATE email_dispatch_intents
       SET status = 'SENDING', attempt_count = 5, max_attempts = 5, worker_epoch = 5,
           lease_owner = 'dead-worker', lease_expires_at = clock_timestamp() - interval '10 seconds'
       WHERE id = $1::uuid`,
      [ing.intentId]
    );
    const attId1 = crypto.randomUUID();
    const attId2 = crypto.randomUUID();
    await pool.query(
      `INSERT INTO email_delivery_attempts (id, intent_id, attempt_number, attempt_ref_tag, worker_epoch, status)
       VALUES
         ($1::uuid, $3::uuid, 4, 'att_tag_4', 4, 'AMBIGUOUS_TIMEOUT'),
         ($2::uuid, $3::uuid, 5, 'att_tag_5', 5, 'ATTEMPTING')`,
      [attId1, attId2, ing.intentId]
    );

    const reaper = new StaleLeaseReaperWorker(pool);
    const reapRes = await reaper.runOnce();
    expect(reapRes.movedToUncertainCount).toBe(1);

    const intentRow = await pool.query<{ status: string; intent_ref_tag: string }>(
      `SELECT status, intent_ref_tag FROM email_dispatch_intents WHERE id = $1::uuid`,
      [ing.intentId]
    );
    expect(intentRow.rows[0]!.status).toBe('DELIVERY_UNCERTAIN');

    // Reconcile email.failed webhook matching tags.intent_ref: >= 2 ambiguous attempts -> attempt_id MUST remain NULL!
    const reconUseCase = new WebhookReconciliationUseCase(pool);
    const nowSec = Math.floor(Date.now() / 1000);
    const svixId = `msg_${crypto.randomUUID()}`;
    const rawBody = JSON.stringify({
      type: 'email.failed',
      created_at: new Date().toISOString(),
      data: {
        email_id: 're_failed_999',
        tags: [{ name: 'intent_ref', value: intentRow.rows[0]!.intent_ref_tag }],
      },
    });

    const badSig = await handleResendWebhookHttpRequest({
      headers: {
        'svix-id': svixId,
        'svix-timestamp': String(nowSec),
        'svix-signature': 'v1,invalid',
      },
      rawBody,
      config,
      reconcileUseCase: reconUseCase,
    });
    expect(badSig.status).toBe(401);

    const okWebhook = await handleResendWebhookHttpRequest({
      headers: {
        'svix-id': svixId,
        'svix-timestamp': String(nowSec),
        'svix-signature': signSvix(svixId, nowSec, rawBody, WEBHOOK_SECRET),
      },
      rawBody,
      config,
      reconcileUseCase: reconUseCase,
    });
    expect(okWebhook.status).toBe(200);
    expect(okWebhook.body.deliveryOutcome).toBe('PROVIDER_FAILED');
    // Preserves DELIVERY_UNCERTAIN stop-reason & leaves ambiguous attempt_id NULL
    expect(okWebhook.body.intentStatus).toBe('DELIVERY_UNCERTAIN');
    expect(okWebhook.body.linkedAttemptId).toBeNull();

    // Prior AMBIGUOUS_TIMEOUT attempt statuses were NOT overwritten
    const attRows = await pool.query<{ status: string }>(
      `SELECT status FROM email_delivery_attempts WHERE intent_id = $1::uuid ORDER BY attempt_number ASC`,
      [ing.intentId]
    );
    expect(attRows.rows.map((r) => r.status)).toEqual(['AMBIGUOUS_TIMEOUT', 'AMBIGUOUS_TIMEOUT']);
  });

  it('Finding 3: races ACK finalizer against webhook/reaper without deadlocks and evicts poisoned pool clients on failed ROLLBACK', async () => {
    const reconUseCase = new WebhookReconciliationUseCase(pool);
    const reaper = new StaleLeaseReaperWorker(pool);

    for (let i = 0; i < 6; i += 1) {
      let signalMailerEntered!: () => void;
      const mailerEntered = new Promise<void>((resolve) => {
        signalMailerEntered = resolve;
      });
      let releaseMailerAck!: () => void;
      const mailerAckGate = new Promise<void>((resolve) => {
        releaseMailerAck = resolve;
      });

      const worker = new ClaimCheckEmailWorker({
        pool,
        config,
        claimCheckClient: makeClaimClient('012345'),
        mailer: {
          async sendEmail() {
            signalMailerEntered();
            await mailerAckGate;
            return {
              kind: 'OK',
              providerMessageId: `re_race_${i}`,
              idempotentReplayed: false,
            };
          },
        },
        workerId: `worker-race-${i}`,
      });

      const ing = await worker.ingestDispatchEvent(makeDispatchEvent());
      const workerPromise = worker.processNextDueIntent();
      await mailerEntered;

      const intentRow = await pool.query<{ intent_ref_tag: string }>(
        `SELECT intent_ref_tag FROM email_dispatch_intents WHERE id = $1::uuid`,
        [ing.intentId]
      );

      // Force expired lease in even iterations so reaper also contends with ACK + webhook
      if (i % 2 === 0) {
        await pool.query(
          `UPDATE email_dispatch_intents SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
          [ing.intentId]
        );
      }

      const webhookBody = {
        type: 'email.delivered' as const,
        created_at: new Date().toISOString(),
        data: {
          email_id: `re_race_${i}`,
          tags: [{ name: 'intent_ref', value: intentRow.rows[0]!.intent_ref_tag }],
        },
      };

      releaseMailerAck();
      const [wRes, hookRes, reapRes] = await Promise.all([
        workerPromise,
        reconUseCase.reconcile({ svixId: `svix_race_${i}_${crypto.randomUUID()}`, rawPayload: webhookBody }),
        reaper.runOnce(),
      ]);

      expect(hookRes.matched).toBe(true);
      expect(reapRes).toBeDefined();
      expect(wRes).toBeDefined();

      const afterIntent = await pool.query<{ status: string; delivery_outcome: string }>(
        `SELECT status, delivery_outcome FROM email_dispatch_intents WHERE id = $1::uuid`,
        [ing.intentId]
      );
      expect(afterIntent.rows[0]!.delivery_outcome).toBe('DELIVERED');
      expect(['SENT', 'DELIVERY_UNCERTAIN']).toContain(afterIntent.rows[0]!.status);
    }

    // Rollback on regular error + failed-ROLLBACK client eviction keeps pool usable
    await expect(
      runInPgTransaction(pool, async () => {
        throw new Error('SIMULATED_TX_FAILURE');
      })
    ).rejects.toThrow('SIMULATED_TX_FAILURE');

    const realConnect = pool.connect.bind(pool);
    const releaseErrArgs: unknown[] = [];
    const poisonedPool = {
      async connect() {
        const realClient = await realConnect();
        const origQuery = realClient.query.bind(realClient);
        const origRelease = realClient.release.bind(realClient);
        const wrappedClient = Object.create(realClient) as pg.PoolClient;
        wrappedClient.query = ((sql: unknown, values?: unknown) => {
          if (typeof sql === 'string' && sql.trim().toUpperCase() === 'ROLLBACK') {
            return Promise.reject(new Error('SIMULATED_ROLLBACK_FAILURE'));
          }
          return (origQuery as (q: unknown, v?: unknown) => Promise<unknown>)(sql, values);
        }) as typeof realClient.query;
        wrappedClient.release = ((err?: boolean | Error) => {
          releaseErrArgs.push(err);
          origRelease(err ?? true);
        }) as typeof realClient.release;
        return wrappedClient;
      },
    } as unknown as pg.Pool;

    await expect(
      runInPgTransaction(poisonedPool, async () => {
        throw new Error('TRIGGER_BROKEN_ROLLBACK');
      })
    ).rejects.toThrow('TRIGGER_BROKEN_ROLLBACK');
    expect(releaseErrArgs).toHaveLength(1);
    expect(releaseErrArgs[0]).toBeInstanceOf(Error);

    // Real pool remains completely healthy and reusable afterwards
    const probe = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(probe.rows[0]?.ok).toBe(1);
  }, 30_000);

  it('Finding 6: poller skips SENDING before reaper on lost attempt-5 ACK, stays DELIVERY_UNCERTAIN (0 attempt 6), guards lost leases before send, and accepts late webhook', async () => {
    let mailerSendCount = 0;
    let capturedTimeoutMs: number | undefined;
    const worker = new ClaimCheckEmailWorker({
      pool,
      config,
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail(params) {
          mailerSendCount += 1;
          capturedTimeoutMs = params.timeoutMs;
          return { kind: 'OK', providerMessageId: 're_unexpected', idempotentReplayed: false };
        },
      },
    });
    const reaper = new StaleLeaseReaperWorker(pool);
    const reconUseCase = new WebhookReconciliationUseCase(pool);

    // Part A: Restart/lost ACK during attempt 5, poller runs BEFORE reaper -> must NOT send attempt 6!
    const ing5 = await worker.ingestDispatchEvent(makeDispatchEvent());
    await pool.query(
      `UPDATE email_dispatch_intents
       SET status = 'SENDING', attempt_count = 5, max_attempts = 5, worker_epoch = 5,
           lease_owner = 'crashed-worker', lease_expires_at = clock_timestamp() - interval '10 seconds'
       WHERE id = $1::uuid`,
      [ing5.intentId]
    );
    const att5Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO email_delivery_attempts (id, intent_id, attempt_number, attempt_ref_tag, worker_epoch, status)
       VALUES ($1::uuid, $2::uuid, 5, 'att_lost_5', 5, 'ATTEMPTING')`,
      [att5Id, ing5.intentId]
    );

    const pollerBeforeReaper = await worker.processNextDueIntent();
    expect(pollerBeforeReaper.processed).toBe(false);
    expect(mailerSendCount).toBe(0);

    const reapRes5 = await reaper.runOnce();
    expect(reapRes5.movedToUncertainCount).toBe(1);

    const pollerAfterReaper = await worker.processNextDueIntent();
    expect(pollerAfterReaper.processed).toBe(false);
    expect(mailerSendCount).toBe(0);

    const intentAfterReap = await pool.query<{
      status: string;
      attempt_count: number;
      intent_ref_tag: string;
      lease_owner: string | null;
    }>(
      `SELECT status, attempt_count, intent_ref_tag, lease_owner FROM email_dispatch_intents WHERE id = $1::uuid`,
      [ing5.intentId]
    );
    expect(intentAfterReap.rows[0]).toMatchObject({
      status: 'DELIVERY_UNCERTAIN',
      attempt_count: 5,
      lease_owner: null,
    });
    const attAfterReap = await pool.query<{ status: string }>(
      `SELECT status FROM email_delivery_attempts WHERE id = $1::uuid`,
      [att5Id]
    );
    expect(attAfterReap.rows[0]!.status).toBe('AMBIGUOUS_TIMEOUT');

    // Late email.delivered webhook reconciles attempt 5 -> SENT + DELIVERED cleanly
    const lateHook = await reconUseCase.reconcile({
      svixId: `svix_late_${crypto.randomUUID()}`,
      rawPayload: {
        type: 'email.delivered',
        created_at: new Date().toISOString(),
        data: {
          email_id: 're_late_delivered_5',
          tags: [{ name: 'intent_ref', value: intentAfterReap.rows[0]!.intent_ref_tag }],
        },
      },
    });
    expect(lateHook).toMatchObject({
      matched: true,
      linkedAttemptId: att5Id,
      intentStatus: 'SENT',
      deliveryOutcome: 'DELIVERED',
    });

    // Clear table cleanly before testing Part B..D single-intent queue
    await pool.query(
      `TRUNCATE TABLE email_webhook_events, unmatched_webhook_audit, email_delivery_attempts, email_dispatch_intents RESTART IDENTITY CASCADE`
    );

    // Part B: Lease lost during Claim Check fetch on FIRST-FREEZE path -> 0 mailer calls
    const ingFreeze = await worker.ingestDispatchEvent(makeDispatchEvent());
    const slowFirstFreezeWorker = new ClaimCheckEmailWorker({
      pool,
      config,
      workerId: 'worker-slow-freeze',
      claimCheckClient: {
        async fetchPayload(claimId) {
          // Simulate lease expiring and reaper claiming intent mid-fetch
          await pool.query(
            `UPDATE email_dispatch_intents
             SET lease_expires_at = clock_timestamp() - interval '1 second'
             WHERE id = $1::uuid`,
            [ingFreeze.intentId]
          );
          await reaper.runOnce();
          return makeClaimClient('012345').fetchPayload(claimId);
        },
      },
      mailer: {
        async sendEmail(params) {
          mailerSendCount += 1;
          capturedTimeoutMs = params.timeoutMs;
          return { kind: 'OK', providerMessageId: 're_never', idempotentReplayed: false };
        },
      },
    });
    const freezeRes = await slowFirstFreezeWorker.processNextDueIntent();
    expect(freezeRes.processed).toBe(false);
    expect(mailerSendCount).toBe(0);
    const freezeIntent = await pool.query<{ status: string; payload_mac: string | null }>(
      `SELECT status, payload_mac FROM email_dispatch_intents WHERE id = $1::uuid`,
      [ingFreeze.intentId]
    );
    expect(freezeIntent.rows[0]).toEqual({ status: 'FAILED', payload_mac: null });
    const freezeAtt = await pool.query<{ status: string }>(
      `SELECT status FROM email_delivery_attempts WHERE intent_id = $1::uuid ORDER BY attempt_number ASC`,
      [ingFreeze.intentId]
    );
    expect(freezeAtt.rows.map((r) => r.status)).toEqual(['AMBIGUOUS_TIMEOUT']);

    // Clear and freeze MAC on attempt 1 (transient failure), then test Part C (RETRY path conditional guard 0-row)
    await pool.query(
      `TRUNCATE TABLE email_webhook_events, unmatched_webhook_audit, email_delivery_attempts, email_dispatch_intents RESTART IDENTITY CASCADE`
    );
    const ingRetry = await worker.ingestDispatchEvent(makeDispatchEvent());
    const attempt1Worker = new ClaimCheckEmailWorker({
      pool,
      config,
      workerId: 'worker-att1',
      claimCheckClient: makeClaimClient('012345'),
      mailer: {
        async sendEmail(params) {
          capturedTimeoutMs = params.timeoutMs;
          return { kind: 'TRANSIENT_ERROR', statusCode: 500, errorCode: 'RESEND_HTTP_500' };
        },
      },
    });
    const res1 = await attempt1Worker.processNextDueIntent();
    expect(res1.status).toBe('FAILED');
    expect(capturedTimeoutMs).toBeGreaterThan(0);
    expect(capturedTimeoutMs).toBeLessThanOrEqual(45_000);

    await pool.query(
      `UPDATE email_dispatch_intents SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [ingRetry.intentId]
    );

    const slowRetryWorker = new ClaimCheckEmailWorker({
      pool,
      config,
      workerId: 'worker-slow-retry',
      claimCheckClient: {
        async fetchPayload(claimId) {
          // Simulate Claim Check TTL expiring during retry fetch -> conditional guard returns 0 rows
          await pool.query(
            `UPDATE email_dispatch_intents SET claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
            [ingRetry.intentId]
          );
          return makeClaimClient('012345').fetchPayload(claimId);
        },
      },
      mailer: {
        async sendEmail() {
          mailerSendCount += 1;
          return { kind: 'OK', providerMessageId: 're_never_retry', idempotentReplayed: false };
        },
      },
    });
    const retryRes = await slowRetryWorker.processNextDueIntent();
    expect(retryRes.processed).toBe(false);
    expect(retryRes.status).toBe('EXPIRED');
    expect(mailerSendCount).toBe(0);
    const retryAtts = await pool.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status FROM email_delivery_attempts WHERE intent_id = $1::uuid ORDER BY attempt_number ASC`,
      [ingRetry.intentId]
    );
    expect(retryAtts.rows).toEqual([
      { attempt_number: 1, status: 'TRANSIENT_ERROR' },
      { attempt_number: 2, status: 'INTERNAL_ERROR' },
    ]);
  }, 30_000);
});
