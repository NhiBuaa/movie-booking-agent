import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kafka, logLevel } from 'kafkajs';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchPendingOperationalAlerts } from '../src/alert-relay.ts';
import { createClaimCheckClient, type ClaimCheckClient } from '../src/claim-check-client.ts';
import { createNotificationDb, type NotificationDb } from '../src/db/client.ts';
import { runNotificationMigrations } from '../src/db/migrate.ts';
import { createNotificationKafkaConsumer, ingestClaimCheckEvent } from '../src/kafka-consumer.ts';
import { createResendEmailProvider } from '../src/providers/resend-client.ts';
import { applyResendWebhookEvent, createNotificationHttpServer } from '../src/server.ts';
import { processNextDispatchIntent, startNotificationWorkerLoop } from '../src/worker.ts';

function signWebhook(secret: string, id: string, timestamp: string, rawBody: string): string {
  const b64Key = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(b64Key, 'base64');
  const sig = crypto
    .createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

describe('A-02 Notification DB + Worker CAS + Resend + Webhook + Zero-PII integration', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let db: NotificationDb;
  let resendServer: http.Server;
  let resendBaseUrl: string;
  let webhookServer: http.Server;
  let webhookBaseUrl: string;
  let resendBehavior: 'ok' | 'rate_limit' | 'lose_ack' = 'ok';
  let resendBeforeLostAck: Promise<void> | undefined;
  const resendPayloads: Array<{ idempotencyKey?: string; body: string }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const WEBHOOK_SECRET = `whsec_${Buffer.from('integration-webhook-secret-32bytes!').toString('base64')}`;
  const RESEND_MESSAGE_ID = '01945000-0000-7000-8000-000000003001';

  async function submitSignedWebhook(eventId: string, type: string, data: Record<string, unknown>) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({ type, created_at: new Date().toISOString(), data });
    const response = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
      method: 'POST',
      headers: {
        'svix-id': eventId,
        'svix-timestamp': timestamp,
        'svix-signature': signWebhook(WEBHOOK_SECRET, eventId, timestamp, rawBody),
      },
      body: rawBody,
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('notification_test')
      .withUsername('notification_test')
      .withPassword('notification_pass')
      .start();

    const dbUrl = pgContainer.getConnectionUri();
    await runNotificationMigrations(dbUrl);
    const created = createNotificationDb(dbUrl, 8);
    pool = created.pool;
    db = created.db;

    resendServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resendPayloads.push({
          idempotencyKey:
            typeof req.headers['idempotency-key'] === 'string'
              ? req.headers['idempotency-key']
              : undefined,
          body,
        });
        if (resendBehavior === 'lose_ack') {
          void Promise.resolve(resendBeforeLostAck).then(() => res.destroy());
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        if (resendBehavior === 'rate_limit') {
          res.statusCode = 429;
          res.end(JSON.stringify({ name: 'rate_limit_exceeded', message: 'Rate limited' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ id: RESEND_MESSAGE_ID }));
      });
    });
    await new Promise<void>((resolve) => resendServer.listen(0, '127.0.0.1', () => resolve()));
    const rAddr = resendServer.address() as { port: number };
    resendBaseUrl = `http://127.0.0.1:${rAddr.port}`;

    const provider = createResendEmailProvider({
      apiKey: 're_integration_local',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: resendBaseUrl,
    });
    webhookServer = createNotificationHttpServer({
      pool,
      emailProvider: provider,
      onLog: (entry) => logs.push(entry),
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
    const wAddr = webhookServer.address() as { port: number };
    webhookBaseUrl = `http://127.0.0.1:${wAddr.port}`;
  });

  beforeEach(async () => {
    resendBehavior = 'ok';
    resendBeforeLostAck = undefined;
    resendPayloads.length = 0;
    logs.length = 0;
    await pool.query(
      'TRUNCATE TABLE "notification_operational_alerts", "kafka_poison_records", "notification_webhook_events", "email_delivery_attempts", "email_dispatch_intents", "inbox_consumer_dedupes" RESTART IDENTITY CASCADE'
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    await new Promise<void>((resolve) => resendServer.close(() => resolve()));
    await pool.end();
    await pgContainer.stop();
  });

  it('deduplicates Kafka events, resolves Claim Check freshly, sends via Resend, reconciles monotonic webhooks, and persists ZERO email/OTP in DB & logs', async () => {
    const secretEmail = 'sensitive.pii@example.com';
    const secretOtp = '019283';
    const claimId = '01945000-0000-7000-8000-000000000777';
    const eventId = '01945000-0000-7000-8000-000000000778';
    const eventPayload = JSON.stringify({
      schemaVersion: 1,
      eventId,
      claimId,
      purpose: 'EMAIL_VERIFICATION',
      emailVersion: 1,
      issuedAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-11-30T10:15:00.000Z',
    });

    const fixedNow = new Date('2026-11-30T10:00:10.000Z');
    const firstIngest = await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      rawValue: eventPayload,
      now: fixedNow,
    });
    const dupIngest = await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      rawValue: eventPayload,
      now: fixedNow,
    });
    expect(firstIngest.deduplicated).toBe(false);
    expect(dupIngest.deduplicated).toBe(true);

    const claimClient: ClaimCheckClient = {
      async consume() {
        return {
          status: 'READY',
          toEmail: secretEmail,
          otp: secretOtp,
          expiresAt: '2026-11-30T10:15:00.000Z',
        };
      },
    };
    const emailProvider = createResendEmailProvider({
      apiKey: 're_integration_local',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: resendBaseUrl,
    });

    const dispatchRes = await processNextDispatchIntent({
      pool,
      claimCheckClient: claimClient,
      emailProvider,
      now: () => fixedNow,
      onLog: (entry) => logs.push(entry),
    });
    expect(dispatchRes.outcome).toBe('SENT');
    expect(resendPayloads).toHaveLength(1);
    expect(resendPayloads[0]!.body).toContain(secretOtp);
    expect(resendPayloads[0]!.body).toContain(secretEmail);

    // Webhook: delivered -> SENT transitions to DELIVERED; replay/backward `email.sent` does NOT regress
    const deliveredRaw = JSON.stringify({
      type: 'email.delivered',
      created_at: '2026-11-30T10:02:00.000Z',
      data: { email_id: '01945000-0000-7000-8000-000000003001' },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const whOk = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_delivered_1',
        'svix-timestamp': ts,
        'svix-signature': signWebhook(WEBHOOK_SECRET, 'msg_delivered_1', ts, deliveredRaw),
      },
      body: deliveredRaw,
    });
    expect(whOk.status).toBe(200);
    expect(await whOk.json()).toMatchObject({ ok: true, duplicate: false, applied: true, mappedStatus: 'DELIVERED' });

    // Duplicate webhook -> ignored idempotently
    const whDup = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_delivered_1',
        'svix-timestamp': ts,
        'svix-signature': signWebhook(WEBHOOK_SECRET, 'msg_delivered_1', ts, deliveredRaw),
      },
      body: deliveredRaw,
    });
    expect(await whDup.json()).toMatchObject({ ok: true, duplicate: true });

    // Forged signature webhook -> 400
    const whBad = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_forged',
        'svix-timestamp': ts,
        'svix-signature': 'v1,ZmFrZQ==',
      },
      body: deliveredRaw,
    });
    expect(whBad.status).toBe(400);

    // Verify 0 bytes of plaintext email and OTP across ALL Notification DB tables and logs
    const intentDump = JSON.stringify((await pool.query('SELECT * FROM "email_dispatch_intents"')).rows);
    const attemptDump = JSON.stringify((await pool.query('SELECT * FROM "email_delivery_attempts"')).rows);
    const dedupeDump = JSON.stringify((await pool.query('SELECT * FROM "inbox_consumer_dedupes"')).rows);
    const webhookDump = JSON.stringify((await pool.query('SELECT * FROM "notification_webhook_events"')).rows);
    const logDump = JSON.stringify(logs);

    for (const haystack of [intentDump, attemptDump, dedupeDump, webhookDump, logDump]) {
      expect(haystack).not.toContain(secretEmail);
      expect(haystack).not.toContain(secretOtp);
    }
  });

  it('re-fetches Claim Check per attempt, never reuses cached PII when Identity is down, cancels on 410, and exhausts at maxAttempts emitting alert', async () => {
    const t0 = new Date('2026-11-30T10:00:00.000Z');
    const claimId = '01945000-0000-7000-8000-000000000888';
    const eventId = '01945000-0000-7000-8000-000000000889';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId,
        claimId,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:15:00.000Z',
      }),
    });

    await pool.query(`UPDATE "email_dispatch_intents" SET "max_attempts" = 2 WHERE "claim_id" = $1`, [claimId]);

    let claimCall = 0;
    const claimClient: ClaimCheckClient = {
      async consume() {
        claimCall += 1;
        if (claimCall === 1) {
          return {
            status: 'READY',
            toEmail: 'retry@example.com',
            otp: '554433',
            expiresAt: '2026-11-30T10:15:00.000Z',
          };
        }
        return { status: 'RETRYABLE_ERROR', errorCode: 'IDENTITY_UNREACHABLE' };
      },
    };
    const emailProvider = createResendEmailProvider({
      apiKey: 're_integration_local',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: resendBaseUrl,
    });

    // Attempt 1: Resend returns 429 retryable error
    resendBehavior = 'rate_limit';
    const r1 = await processNextDispatchIntent({
      pool,
      claimCheckClient: claimClient,
      emailProvider,
      now: () => new Date('2026-11-30T10:00:10.000Z'),
      onLog: (e) => logs.push(e),
    });
    expect(r1.outcome).toBe('FAILED_RETRYABLE');

    // Attempt 2: Identity is down -> must NOT reuse attempt 1's email/OTP; reaches max_attempts=2 -> EXHAUSTED + alert
    const r2 = await processNextDispatchIntent({
      pool,
      claimCheckClient: claimClient,
      emailProvider,
      now: () => new Date('2026-11-30T10:00:25.000Z'),
      onLog: (e) => logs.push(e),
    });
    expect(r2.outcome).toBe('EXHAUSTED');
    expect(resendPayloads).toHaveLength(1);
    expect(logs.some((l) => l.event === 'DISPATCH_EXHAUSTED')).toBe(true);

    // Fresh intent cancelled when Identity reports CHALLENGE_CONSUMED
    const claim2 = '01945000-0000-7000-8000-000000000999';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000000990',
        claimId: claim2,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:15:00.000Z',
      }),
    });
    const r3 = await processNextDispatchIntent({
      pool,
      claimCheckClient: {
        async consume() {
          return { status: 'CANCEL', reasonCode: 'CHALLENGE_CONSUMED' };
        },
      },
      emailProvider,
      now: () => new Date('2026-11-30T10:00:30.000Z'),
      onLog: (e) => logs.push(e),
    });
    expect(r3.outcome).toBe('CANCELLED');
  });

  it('reconciles early webhook arrival before worker CAS commit and blocks late DELIVERED -> BOUNCED regression (#6)', async () => {
    const t0 = new Date('2026-11-30T10:00:00.000Z');
    const claimId = '01945000-0000-7000-8000-000000001001';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001002',
        claimId,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:15:00.000Z',
      }),
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const earlyEmailProvider = {
      isConfigured: () => true,
      verifyWebhook: createResendEmailProvider({
        apiKey: 're_int',
        fromEmail: 'Cinora <no-reply@cinora.local>',
        webhookSecret: WEBHOOK_SECRET,
        baseUrl: resendBaseUrl,
      }).verifyWebhook,
      async sendVerificationOtp() {
        // Early `email.delivered` webhook arrives WHILE sendVerificationOtp response is still in flight (`#6`)
        const earlyBody = JSON.stringify({
          type: 'email.delivered',
          created_at: '2026-11-30T10:00:02.000Z',
          data: { email_id: '01945000-0000-7000-8000-000000003002' },
        });
        const earlyWh = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'svix-id': 'msg_early_delivered_1',
            'svix-timestamp': ts,
            'svix-signature': signWebhook(WEBHOOK_SECRET, 'msg_early_delivered_1', ts, earlyBody),
          },
          body: earlyBody,
        });
        expect(earlyWh.status).toBe(200);
        expect(await earlyWh.json()).toMatchObject({ ok: true, applied: false, mappedStatus: 'DELIVERED' });
        return { ok: true as const, providerMessageId: '01945000-0000-7000-8000-000000003002' };
      },
    };

    const res = await processNextDispatchIntent({
      pool,
      claimCheckClient: {
        async consume() {
          return {
            status: 'READY',
            toEmail: 'early-webhook@example.com',
            otp: '223344',
            expiresAt: '2026-11-30T10:15:00.000Z',
          };
        },
      },
      emailProvider: earlyEmailProvider,
      now: () => new Date('2026-11-30T10:00:05.000Z'),
      onLog: (e) => logs.push(e),
    });
    expect(res.outcome).toBe('SENT');

    const intentRow = await pool.query<{ status: string }>(
      `SELECT "status" FROM "email_dispatch_intents" WHERE "claim_id" = $1`,
      [claimId]
    );
    expect(intentRow.rows[0]!.status).toBe('DELIVERED');

    const whApplied = await pool.query<{ applied: boolean }>(
      `SELECT "applied" FROM "notification_webhook_events" WHERE "provider_event_id" = 'msg_early_delivered_1'`
    );
    expect(whApplied.rows[0]!.applied).toBe(true);

    // Late email.bounced after DELIVERED must NOT regress DELIVERED (`#6`)
    const lateBounceRaw = JSON.stringify({
      type: 'email.bounced',
      created_at: '2026-11-30T10:02:00.000Z',
      data: { email_id: '01945000-0000-7000-8000-000000003002' },
    });
    const lateBounceRes = await fetch(`${webhookBaseUrl}/api/v1/notifications/webhooks/resend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_late_bounce_1',
        'svix-timestamp': ts,
        'svix-signature': signWebhook(WEBHOOK_SECRET, 'msg_late_bounce_1', ts, lateBounceRaw),
      },
      body: lateBounceRaw,
    });
    expect(lateBounceRes.status).toBe(200);
    expect(await lateBounceRes.json()).toMatchObject({ ok: true, applied: false, mappedStatus: 'BOUNCED' });

    const afterBounceRow = await pool.query<{ status: string }>(
      `SELECT "status" FROM "email_dispatch_intents" WHERE "claim_id" = $1`,
      [claimId]
    );
    expect(afterBounceRow.rows[0]!.status).toBe('DELIVERED');
    expect(logs.some((l) => l.event === 'EMAIL_LATE_BOUNCE_AFTER_DELIVERED')).toBe(true);
  });

  it('quarantines permanent poison Kafka payloads with ZERO PII, leaves offset uncommitted on DB outage (#7), and reuses idempotencyKey after UNKNOWN_OUTCOME (#8)', async () => {
    const httpMod = await import('node:http');
    const { handleNotificationKafkaMessage } = await import('../src/kafka-consumer.ts');

    const committedOffsets: string[] = [];
    const badJsonRes = await handleNotificationKafkaMessage({
      db,
      expectedTopic: 'outbox.event.notification',
      topic: 'outbox.event.notification',
      partition: 0,
      offset: '10',
      rawValue: '{"corrupt_secret":"dont-log-secret@example.com"',
      commitOffset: async (o) => {
        committedOffsets.push(o);
      },
      onLog: (e) => logs.push(e),
    });
    expect(badJsonRes.status).toBe('QUARANTINED');
    expect(committedOffsets).toEqual(['11']);

    const poisonRows = await pool.query<{ error_code: string }>(
      `SELECT "error_code" FROM "kafka_poison_records" WHERE "topic" = 'outbox.event.notification' AND "partition" = 0 AND "offset" = '10'`
    );
    expect(poisonRows.rows[0]!.error_code).toBe('INVALID_JSON');
    expect(JSON.stringify(logs)).not.toContain('dont-log-secret@example.com');

    // Transient DB error during ingest must propagate without committing Kafka offset
    const failingDb = {
      transaction: async () => {
        throw new Error('PG_TRANSIENT_ECONNRESET');
      },
    } as unknown as typeof db;
    await expect(
      handleNotificationKafkaMessage({
        db: failingDb,
        expectedTopic: 'outbox.event.notification',
        topic: 'outbox.event.notification',
        partition: 0,
        offset: '11',
        rawValue: JSON.stringify({
          schemaVersion: 1,
          eventId: '01945000-0000-7000-8000-000000001020',
          claimId: '01945000-0000-7000-8000-000000001021',
          purpose: 'EMAIL_VERIFICATION',
          emailVersion: 1,
          issuedAt: '2026-11-30T10:00:00.000Z',
          expiresAt: '2026-11-30T10:15:00.000Z',
        }),
        commitOffset: async (o) => {
          committedOffsets.push(o);
        },
      })
    ).rejects.toThrow('PG_TRANSIENT_ECONNRESET');
    expect(committedOffsets).toEqual(['11']);

    // `#8` UNKNOWN_OUTCOME timeout reuses exact same Idempotency-Key across retry
    const t0 = new Date('2026-11-30T10:00:00.000Z');
    const claimUnknown = '01945000-0000-7000-8000-000000001030';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001031',
        claimId: claimUnknown,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:15:00.000Z',
      }),
    });

    const seenKeys: string[] = [];
    let delayMs = 350;
    const seenBodies: string[] = [];
    const flakyResendSrv = httpMod.createServer((req, res) => {
      const key = String(req.headers['idempotency-key'] ?? '');
      seenKeys.push(key);
      let requestBody = '';
      req.on('data', (chunk) => { requestBody += chunk; });
      req.on('end', () => { seenBodies.push(requestBody); });
      setTimeout(() => {
        if (!res.destroyed) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ id: '01945000-0000-7000-8000-000000003003' }));
        }
      }, delayMs);
    });
    await new Promise<void>((resolve) => flakyResendSrv.listen(0, '127.0.0.1', () => resolve()));
    const flakyPort = (flakyResendSrv.address() as { port: number }).port;
    const flakyProvider = createResendEmailProvider({
      apiKey: 're_flaky',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: `http://127.0.0.1:${flakyPort}`,
    });

    try {
      const rTimeout = await processNextDispatchIntent({
        pool,
        claimCheckClient: {
          async consume() {
            return {
              status: 'READY',
              toEmail: 'timeout@example.com',
              otp: '445566',
              expiresAt: '2026-11-30T10:15:00.000Z',
            };
          },
        },
        emailProvider: flakyProvider,
        leaseSeconds: 0.25,
        safetyMarginMs: 150,
        now: () => new Date('2026-11-30T10:00:01.000Z'),
      });
      expect(rTimeout.outcome).toBe('FAILED_RETRYABLE');

      const att1 = await pool.query<{ status: string; idempotency_key: string; error_code: string }>(
        `SELECT a."status", a."idempotency_key", a."error_code"
           FROM "email_delivery_attempts" a
           JOIN "email_dispatch_intents" i ON i."id" = a."intent_id"
          WHERE i."claim_id" = $1 AND a."attempt_number" = 1`,
        [claimUnknown]
      );
      expect(att1.rows[0]!.status).toBe('UNKNOWN_OUTCOME');
      expect(att1.rows[0]!.error_code).toBe('RESEND_ABORTED_OR_TIMEOUT');

      const rClaimCheckOutage = await processNextDispatchIntent({
        pool,
        claimCheckClient: {
          async consume() {
            return { status: 'RETRYABLE_ERROR', errorCode: 'IDENTITY_HTTP_503' };
          },
        },
        emailProvider: flakyProvider,
        now: () => new Date('2026-11-30T10:00:20.000Z'),
      });
      expect(rClaimCheckOutage.outcome).toBe('FAILED_RETRYABLE');
      expect(seenKeys).toHaveLength(1);

      delayMs = 0;
      const rRetry = await processNextDispatchIntent({
        pool,
        claimCheckClient: {
          async consume() {
            return {
              status: 'READY',
              toEmail: 'timeout@example.com',
              otp: '445566',
              expiresAt: '2026-11-30T10:15:00.000Z',
            };
          },
        },
        emailProvider: flakyProvider,
        now: () => new Date('2026-11-30T10:00:40.000Z'),
      });
      expect(rRetry.outcome).toBe('SENT');
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[1]).toBe(seenKeys[0]);
      expect(seenBodies[1]).toBe(seenBodies[0]);
    } finally {
      await new Promise<void>((resolve) => flakyResendSrv.close(() => resolve()));
    }
  });

  it('commits Kafka offsets only after durable writes and recovers a blocked partition through a real broker', async () => {
    // Kafka advertises a stable, per-test loopback forwarding port. Docker chooses the mapped port.
    let broker: StartedTestContainer | undefined;
    const connections = new Set<net.Socket>();
    const forward = net.createServer((socket) => {
      if (!broker) { socket.destroy(); return; }
      const upstream = net.connect(broker.getMappedPort(9092), broker.getHost());
      connections.add(socket);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => {
        upstream.destroy();
        connections.delete(socket);
      });
      upstream.on('close', () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve) => forward.listen(0, '127.0.0.1', resolve));
    const address = forward.address() as net.AddressInfo;
    const brokerAddress = `127.0.0.1:${address.port}`;
    const topic = 'outbox.event.notification.broker-regression';
    const groupId = 'a02-broker-regression';
    const brokerClient = new Kafka({ brokers: [brokerAddress], logLevel: logLevel.NOTHING });
    const producer = brokerClient.producer();
    const admin = brokerClient.admin();
    const consumer = createNotificationKafkaConsumer({
      db, brokers: [brokerAddress], clientId: groupId, groupId, topic,
      onLog: (entry) => logs.push(entry),
    });
    const healthServer = createNotificationHttpServer({
      pool,
      emailProvider: {
        isConfigured: () => false,
        verifyWebhook: () => null,
        sendVerificationOtp: async () => { throw new Error('unexpected provider call'); },
      },
      isConsumerReady: consumer.isReady,
    });
    await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
    const healthAddr = healthServer.address() as net.AddressInfo;
    const health = () => fetch(`http://127.0.0.1:${healthAddr.port}/health`);
    const committedOffset = async () => {
      const offsets = await admin.fetchOffsets({ groupId, topics: [topic] });
      return offsets[0]?.partitions[0]?.offset;
    };
    const validEvent = (claimId: string) => JSON.stringify({
      schemaVersion: 1,
      eventId: crypto.randomUUID(),
      claimId,
      purpose: 'EMAIL_VERIFICATION',
      emailVersion: 1,
      issuedAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-11-30T10:15:00.000Z',
    });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const poisonMarker = 'broker-fixture-marker@example.test';

    try {
      expect((await health()).status).toBe(503);
      broker = await new GenericContainer('apache/kafka:3.9.0')
        .withExposedPorts(9092)
        .withEnvironment({
          KAFKA_NODE_ID: '1',
          KAFKA_PROCESS_ROLES: 'broker,controller',
          KAFKA_LISTENERS: 'PLAINTEXT://:9092,CONTROLLER://:9093',
          KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT://' + brokerAddress,
          KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
          KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
          KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
          KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
          KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
          KAFKA_LOG_DIRS: '/tmp/kraft-test-logs',
          CLUSTER_ID: 'MkU3OEVBNTcwNTJENDM2Qk',
        })
        .withWaitStrategy(Wait.forLogMessage('Kafka Server started'))
        .withStartupTimeout(45_000)
        .start();
      await admin.connect();
      await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }] });
      await producer.connect();
      await consumer.start();
      await vi.waitFor(async () => expect((await health()).status).toBe(200), { timeout: 15_000 });

      await producer.send({ topic, messages: [{ partition: 0, value: validEvent(first) }] });
      await vi.waitFor(async () => expect(await committedOffset()).toBe('1'), { timeout: 10_000 });

      await pool.query('ALTER TABLE kafka_poison_records ADD CONSTRAINT broker_test_outage CHECK (false) NOT VALID');
      const poisonJson = JSON.stringify({ ...JSON.parse(validEvent(crypto.randomUUID())), extra: poisonMarker });
      await producer.send({ topic, messages: [
        { partition: 0, value: poisonJson },
        { partition: 0, value: validEvent(second) },
      ] });
      await vi.waitFor(async () => expect((await health()).status).toBe(503), { timeout: 10_000 });
      expect(await committedOffset()).toBe('1');
      expect((await pool.query('SELECT claim_id FROM email_dispatch_intents')).rows).toEqual([{ claim_id: first }]);

      await pool.query('ALTER TABLE kafka_poison_records DROP CONSTRAINT broker_test_outage');
      await vi.waitFor(async () => expect(await committedOffset()).toBe('3'), { timeout: 20_000 });
      await vi.waitFor(async () => expect((await health()).status).toBe(200), { timeout: 5_000 });
      const intents = await pool.query('SELECT claim_id FROM email_dispatch_intents ORDER BY claim_id');
      const poison = await pool.query('SELECT topic, partition, "offset", error_code FROM kafka_poison_records');
      expect(intents.rows).toEqual([first, second].sort().map((claim_id) => ({ claim_id })));
      expect(poison.rows).toEqual([{ topic, partition: 0, offset: '1', error_code: 'INVALID_CONTRACT_SCHEMA' }]);
      expect(JSON.stringify(logs)).not.toContain(poisonMarker);
    } finally {
      await pool.query('ALTER TABLE kafka_poison_records DROP CONSTRAINT IF EXISTS broker_test_outage');
      await Promise.allSettled([consumer.stop(), producer.disconnect(), admin.disconnect()]);
      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve) => forward.close(() => resolve()));
      await broker?.stop();
    }
  }, 90_000);

  it('retains an existing ambiguous attempt key across later preflight errors', async () => {
    const now = new Date('2026-11-30T10:00:40.000Z');
    const start = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:15:00.000Z';
    const claimId = crypto.randomUUID();
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: start,
      rawValue: JSON.stringify({
        schemaVersion: 1, eventId: crypto.randomUUID(), claimId, purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1, issuedAt: start.toISOString(), expiresAt,
      }),
    });
    const intent = await pool.query<{ id: string }>(
      "UPDATE email_dispatch_intents SET attempt_count = 2, status = 'FAILED_RETRYABLE' WHERE claim_id = $1 RETURNING id",
      [claimId]
    );
    const intentId = intent.rows[0]!.id;
    const usedKey = 'email-verification/' + intentId + '/attempt-1';
    await pool.query(
      "INSERT INTO email_delivery_attempts (id, intent_id, attempt_number, idempotency_key, status) VALUES ($1, $2, 1, $3, 'UNKNOWN_OUTCOME'), ($4, $2, 2, $5, 'RETRYABLE_ERROR')",
      [crypto.randomUUID(), intentId, usedKey, crypto.randomUUID(), 'email-verification/' + intentId + '/attempt-2']
    );

    await applyResendWebhookEvent({
      pool,
      now,
      event: {
        type: 'email.delivered',
        eventId: 'msg_legacy_tag',
        emailId: crypto.randomUUID(),
        createdAt: now.toISOString(),
        dispatchIntentId: intentId,
      },
    });
    expect((await pool.query(
      'SELECT status, provider_message_id FROM email_dispatch_intents WHERE id = $1', [intentId]
    )).rows).toEqual([{ status: 'FAILED_RETRYABLE', provider_message_id: null }]);

    const result = await processNextDispatchIntent({
      pool,
      now: () => now,
      claimCheckClient: {
        async consume() { return { status: 'READY', toEmail: 'legacy@example.test', otp: '012345', expiresAt }; },
      },
      emailProvider: createResendEmailProvider({
        apiKey: 're_legacy_fixture',
        fromEmail: 'Cinora <no-reply@cinora.local>',
        webhookSecret: WEBHOOK_SECRET,
        baseUrl: resendBaseUrl,
      }),
    });
    expect(result.outcome).toBe('SENT');
    expect(resendPayloads).toHaveLength(1);
    expect(resendPayloads[0]!.idempotencyKey).toBe(usedKey);
    expect(JSON.parse(resendPayloads[0]!.body)).not.toHaveProperty('tags');
  });

  it('does not send when the OTP expires while the final lease check is in flight', async () => {
    const start = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:00:10.000Z';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: start,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001071',
        claimId: '01945000-0000-7000-8000-000000001072',
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: start.toISOString(),
        expiresAt,
      }),
    });

    let now = start;
    let sends = 0;
    const delayFence = new Proxy(pool, {
      get(target, name) {
        if (name === 'query') {
          return async (sql: string, parameters: unknown[]) => {
            const result = await target.query(sql, parameters);
            if (sql.startsWith('SELECT "status", "lease_token"')) now = new Date(expiresAt);
            return result;
          };
        }
        const property = Reflect.get(target, name);
        return typeof property === 'function' ? property.bind(target) : property;
      },
    });
    const outcome = await processNextDispatchIntent({
      pool: delayFence,
      now: () => now,
      claimCheckClient: {
        async consume() {
          return { status: 'READY', toEmail: 'fence@example.test', otp: '012345', expiresAt };
        },
      },
      emailProvider: {
        isConfigured: () => true,
        verifyWebhook: () => null,
        async sendVerificationOtp() {
          sends += 1;
          return { ok: true, providerMessageId: '01945000-0000-7000-8000-000000003004' };
        },
      },
    });
    expect(outcome.outcome).toBe('CANCELLED');
    expect(sends).toBe(0);
  });

  it.each([
    ['email.bounced', 'email.delivered', 'BOUNCED', 'RESEND_EMAIL_BOUNCED'],
    ['email.complained', 'email.bounced', 'BOUNCED', 'RESEND_EMAIL_COMPLAINED'],
    ['email.delivered', 'email.bounced', 'DELIVERED', 'RESEND_EMAIL_BOUNCED'],
    ['email.delivered', 'email.complained', 'DELIVERED', 'RESEND_EMAIL_COMPLAINED'],
    ['email.delivered', 'email.sent', 'DELIVERED', null],
  ] as const)('applies %s then ignores %s for both buffered and direct webhook receipts', async (first, second, expected, alertErrorCode) => {
    for (const buffered of [true, false]) {
      const start = new Date('2026-11-30T10:00:00.000Z');
      const expiresAt = '2026-11-30T10:15:00.000Z';
      const claimId = crypto.randomUUID();
      const emailId = crypto.randomUUID();
      const firstId = 'msg_' + crypto.randomUUID();
      const secondId = 'msg_' + crypto.randomUUID();
      await ingestClaimCheckEvent(db, {
        topic: 'outbox.event.notification',
        now: start,
        rawValue: JSON.stringify({
          schemaVersion: 1, eventId: crypto.randomUUID(), claimId, purpose: 'EMAIL_VERIFICATION',
          emailVersion: 1, issuedAt: start.toISOString(), expiresAt,
        }),
      });
      const firstEvent = { eventId: firstId, type: first, createdAt: '2026-11-30T10:02:00.000Z', emailId };
      const receive = async (dispatchIntentId?: string) => {
        // The provider clocks are deliberately reversed. The serialized ingest order is authoritative.
        await applyResendWebhookEvent({
          pool, now: start, event: { ...firstEvent, ...(dispatchIntentId ? { dispatchIntentId } : {}) },
        });
        await applyResendWebhookEvent({ pool, now: start, event: {
          eventId: secondId, type: second, createdAt: '2026-11-30T10:01:00.000Z', emailId,
        } });
      };
      const outcome = await processNextDispatchIntent({
        pool,
        now: () => start,
        claimCheckClient: {
          async consume() {
            return { status: 'READY', toEmail: 'webhook@example.test', otp: '012345', expiresAt };
          },
        },
        emailProvider: {
          isConfigured: () => true,
          verifyWebhook: () => null,
          async sendVerificationOtp({ dispatchIntentId }) {
            if (buffered) await receive(dispatchIntentId);
            return { ok: true, providerMessageId: emailId };
          },
        },
      });
      expect(outcome.outcome).toBe('SENT');
      if (!buffered) await receive();
      expect(await applyResendWebhookEvent({ pool, now: start, event: firstEvent })).toEqual({
        duplicate: true,
        applied: false,
      });

      const intent = await pool.query<{ status: string }>('SELECT status FROM email_dispatch_intents WHERE claim_id = $1', [claimId]);
      const receipts = await pool.query<{ provider_event_id: string; applied: boolean }>(
        'SELECT provider_event_id, applied FROM notification_webhook_events WHERE provider_message_id = $1 ORDER BY receipt_order',
        [emailId]
      );
      expect(intent.rows).toEqual([{ status: expected }]);
      expect(receipts.rows).toEqual([
        { provider_event_id: firstId, applied: true },
        { provider_event_id: secondId, applied: false },
      ]);

      const alerts = await pool.query<{ id: string; created_at: Date }>(
        `SELECT alert.id, alert.intent_id, alert.alert_type, alert.error_code, alert.status, alert.created_at
           FROM notification_operational_alerts alert
           JOIN email_dispatch_intents intent ON intent.id = alert.intent_id
          WHERE intent.claim_id = $1`,
        [claimId]
      );
      if (!alertErrorCode) {
        expect(alerts.rows).toEqual([]);
        continue;
      }
      expect(alerts.rows).toEqual([{
        id: expect.any(String),
        intent_id: outcome.intentId,
        alert_type: 'DISPATCH_BOUNCED',
        error_code: alertErrorCode,
        status: 'PENDING',
        created_at: buffered ? expect.any(Date) : start,
      }]);
      const deliveredAlerts: unknown[] = [];
      expect(await dispatchPendingOperationalAlerts({
        pool,
        sender: async (payload) => { deliveredAlerts.push(payload); },
        now: () => new Date(expiresAt),
      })).toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(deliveredAlerts).toEqual([{
        alertId: alerts.rows[0]!.id,
        intentId: outcome.intentId,
        alertType: 'DISPATCH_BOUNCED',
        errorCode: alertErrorCode,
        createdAt: alerts.rows[0]!.created_at.toISOString(),
      }]);
      expect((await pool.query(
        `SELECT intent.operational_alert_emitted_at, alert.status
           FROM email_dispatch_intents intent
           JOIN notification_operational_alerts alert ON intent.id = alert.intent_id
          WHERE intent.claim_id = $1`,
        [claimId]
      )).rows).toEqual([{ operational_alert_emitted_at: null, status: 'SENT' }]);
    }
  });

  it('keeps a final ambiguous provider attempt distinct from an exhausted intent', async () => {
    const start = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:15:00.000Z';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: start,
      maxAttempts: 1,
      rawValue: JSON.stringify({
        schemaVersion: 1, eventId: crypto.randomUUID(), claimId: crypto.randomUUID(),
        purpose: 'EMAIL_VERIFICATION', emailVersion: 1, issuedAt: start.toISOString(), expiresAt,
      }),
    });
    let alertCalls = 0;
    const outcome = await processNextDispatchIntent({
      pool,
      now: () => start,
      claimCheckClient: {
        async consume() { return { status: 'READY', toEmail: 'alert@example.test', otp: '012345', expiresAt }; },
      },
      emailProvider: {
        isConfigured: () => true,
        verifyWebhook: () => null,
        async sendVerificationOtp() {
          return { ok: false, retryable: true, outcomeUnknown: true, errorCode: 'RESEND_ABORTED_OR_TIMEOUT' };
        },
      },
      alertSender: async () => { alertCalls += 1; },
    });
    expect(outcome.outcome).toBe('EXHAUSTED');
    expect(alertCalls).toBe(0);
    const attempts = await pool.query('SELECT status, attempt_number FROM email_delivery_attempts');
    const alerts = await pool.query('SELECT status, attempts FROM notification_operational_alerts');
    expect(attempts.rows).toEqual([{ status: 'UNKNOWN_OUTCOME', attempt_number: 1 }]);
    expect(alerts.rows).toEqual([{ status: 'PENDING', attempts: 0 }]);
  });

  it.each([
    { timing: 'before the send loses its ACK', early: true, expectedStatus: 'CANCELLED', type: 'email.complained', errorCode: 'RESEND_EMAIL_COMPLAINED' },
    { timing: 'after Identity cancels a retry', early: false, expectedStatus: 'CANCELLED', type: 'email.bounced', errorCode: 'RESEND_EMAIL_BOUNCED' },
    { timing: 'after the final send loses its ACK', early: false, expectedStatus: 'EXHAUSTED', type: 'email.bounced', errorCode: 'RESEND_EMAIL_BOUNCED' },
  ] as const)('correlates a signed webhook $timing while preserving $expectedStatus', async ({ early, expectedStatus, type, errorCode }) => {
    const startedAt = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:15:00.000Z';
    const recipient = 'lost-ack@example.test';
    const otp = '987654';
    const claimId = crypto.randomUUID();
    const providerId = crypto.randomUUID();
    const cancelled = expectedStatus === 'CANCELLED';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: startedAt,
      maxAttempts: cancelled ? 2 : 1,
      rawValue: JSON.stringify({
        schemaVersion: 1, eventId: crypto.randomUUID(), claimId,
        purpose: 'EMAIL_VERIFICATION', emailVersion: 1, issuedAt: startedAt.toISOString(), expiresAt,
      }),
    });
    const intentId = (await pool.query<{ id: string }>(
      'SELECT id FROM email_dispatch_intents WHERE claim_id = $1', [claimId]
    )).rows[0]!.id;
    const provider = createResendEmailProvider({
      apiKey: 're_lost_ack_fixture',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: resendBaseUrl,
    });
    const submitWebhook = (eventId: string, emailId: string, tag: string) => submitSignedWebhook(eventId, type, {
      email_id: emailId,
      to: [recipient],
      bounce: { message: recipient + ' ' + otp },
      tags: { cinora_dispatch_intent: tag, extra: recipient + ' ' + otp },
    });

    resendBehavior = 'lose_ack';
    const ack = Promise.withResolvers<void>();
    if (early) resendBeforeLostAck = ack.promise;
    const sending = processNextDispatchIntent({
      pool,
      now: () => startedAt,
      claimCheckClient: {
        async consume() { return { status: 'READY', toEmail: recipient, otp, expiresAt }; },
      },
      emailProvider: provider,
    });
    const webhookId = 'msg_lost_ack_' + crypto.randomUUID();
    try {
      if (early) {
        await vi.waitFor(() => expect(resendPayloads).toHaveLength(1));
        expect(await submitWebhook(webhookId, providerId, intentId)).toMatchObject({ applied: false });
        expect((await pool.query(
          'SELECT status, provider_message_id, lease_token FROM email_dispatch_intents WHERE id = $1', [intentId]
        )).rows).toEqual([{ status: 'SENDING', provider_message_id: providerId, lease_token: expect.any(String) }]);
      }
    } finally {
      ack.resolve();
      await sending;
    }
    expect((await sending).outcome).toBe(cancelled ? 'FAILED_RETRYABLE' : 'EXHAUSTED');
    if (cancelled) {
      const retry = await processNextDispatchIntent({
        pool,
        now: () => new Date('2026-11-30T10:00:10.000Z'),
        claimCheckClient: {
          async consume() { return { status: 'CANCEL', reasonCode: 'CHALLENGE_CONSUMED' }; },
        },
        emailProvider: provider,
      });
      expect(retry.outcome).toBe('CANCELLED');
    }
    if (!early) {
      expect((await pool.query(
        'SELECT status, provider_message_id FROM email_dispatch_intents WHERE id = $1', [intentId]
      )).rows).toEqual([{ status: expectedStatus, provider_message_id: null }]);
      expect(await submitWebhook(webhookId, providerId, intentId)).toMatchObject({ applied: false });
    }

    expect(await submitWebhook(webhookId, providerId, intentId)).toEqual({
      ok: true, applied: false, duplicate: true,
    });
    expect(await submitWebhook('msg_conflicting_' + crypto.randomUUID(), crypto.randomUUID(), intentId))
      .toMatchObject({ applied: false });
    expect(resendPayloads).toHaveLength(1);
    expect(resendPayloads[0]!.idempotencyKey).toBe(`email-verification/${intentId}`);
    expect(JSON.parse(resendPayloads[0]!.body).tags).toEqual([{ name: 'cinora_dispatch_intent', value: intentId }]);
    const persisted = await pool.query(
      `SELECT intent.status, intent.provider_message_id, receipt.event_type, receipt.applied,
              alert.alert_type, alert.error_code
         FROM email_dispatch_intents intent
         JOIN notification_webhook_events receipt ON receipt.provider_message_id = intent.provider_message_id
         JOIN notification_operational_alerts alert ON alert.intent_id = intent.id
        WHERE intent.id = $1 AND alert.alert_type = 'DISPATCH_BOUNCED'`,
      [intentId]
    );
    expect(persisted.rows).toEqual([{
      status: expectedStatus, provider_message_id: providerId, event_type: type, applied: false,
      alert_type: 'DISPATCH_BOUNCED', error_code: errorCode,
    }]);
    expect((await pool.query('SELECT status FROM email_delivery_attempts WHERE intent_id = $1 ORDER BY attempt_number', [intentId])).rows)
      .toEqual(cancelled ? [{ status: 'UNKNOWN_OUTCOME' }, { status: 'CANCELLED' }] : [{ status: 'UNKNOWN_OUTCOME' }]);
    expect((await pool.query(
      'SELECT alert_type FROM notification_operational_alerts WHERE intent_id = $1 ORDER BY alert_type', [intentId]
    )).rows).toEqual(cancelled
      ? [{ alert_type: 'DISPATCH_BOUNCED' }]
      : [{ alert_type: 'DISPATCH_BOUNCED' }, { alert_type: 'DISPATCH_EXHAUSTED' }]
    );
    const receiptDump = JSON.stringify((await pool.query('SELECT * FROM notification_webhook_events')).rows);
    for (const secret of [recipient, otp]) {
      expect(receiptDump).not.toContain(secret);
      expect(JSON.stringify(logs)).not.toContain(secret);
    }
  });

  it('reconciles signed delivery before late bounce when one receipt arrives during a retry delay', async () => {
    const startedAt = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:15:00.000Z';
    const claimId = crypto.randomUUID();
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: startedAt,
      rawValue: JSON.stringify({
        schemaVersion: 1, eventId: crypto.randomUUID(), claimId,
        purpose: 'EMAIL_VERIFICATION', emailVersion: 1, issuedAt: startedAt.toISOString(), expiresAt,
      }),
    });
    const intentId = (await pool.query<{ id: string }>(
      'SELECT id FROM email_dispatch_intents WHERE claim_id = $1', [claimId]
    )).rows[0]!.id;
    const deps = {
      pool,
      claimCheckClient: {
        async consume() {
          return { status: 'READY' as const, toEmail: 'receipt-order@example.test', otp: '987654', expiresAt };
        },
      },
      emailProvider: createResendEmailProvider({
        apiKey: 're_receipt_order_fixture',
        fromEmail: 'Cinora <no-reply@cinora.local>',
        webhookSecret: WEBHOOK_SECRET,
        baseUrl: resendBaseUrl,
      }),
    };
    const metadata = { email_id: RESEND_MESSAGE_ID, tags: { cinora_dispatch_intent: intentId } };
    const disconnect = Promise.withResolvers<void>();
    resendBehavior = 'lose_ack';
    resendBeforeLostAck = disconnect.promise;
    const send = processNextDispatchIntent({ ...deps, now: () => startedAt });
    try {
      await vi.waitFor(() => expect(resendPayloads).toHaveLength(1));
      expect(await submitSignedWebhook('msg_delivered_before_lost_ack', 'email.delivered', metadata))
        .toMatchObject({ applied: false });
    } finally {
      disconnect.resolve();
      await send;
    }
    expect((await send).outcome).toBe('FAILED_RETRYABLE');
    const bounce = await submitSignedWebhook('msg_bounce_during_retry_delay', 'email.bounced', metadata);
    resendBehavior = 'ok';
    const retry = await processNextDispatchIntent({ ...deps, now: () => new Date('2026-11-30T10:00:10.000Z') });
    expect(retry.outcome).toBe('SENT');
    expect(bounce).toMatchObject({ applied: false });
    expect(resendPayloads).toHaveLength(2);
    expect(resendPayloads[0]!.idempotencyKey).toBe(`email-verification/${intentId}`);
    expect(resendPayloads[1]).toEqual(resendPayloads[0]);
    expect((await pool.query('SELECT status FROM email_dispatch_intents')).rows).toEqual([{ status: 'DELIVERED' }]);
    expect((await pool.query('SELECT status FROM email_delivery_attempts ORDER BY attempt_number')).rows)
      .toEqual([{ status: 'UNKNOWN_OUTCOME' }, { status: 'SENT' }]);
    expect((await pool.query('SELECT event_type, applied FROM notification_webhook_events ORDER BY receipt_order')).rows)
      .toEqual([{ event_type: 'email.delivered', applied: true }, { event_type: 'email.bounced', applied: false }]);
    expect((await pool.query('SELECT alert_type, error_code FROM notification_operational_alerts')).rows)
      .toEqual([{ alert_type: 'DISPATCH_BOUNCED', error_code: 'RESEND_EMAIL_BOUNCED' }]);
  });

  it('relays an alert independently while the mail worker waits for Claim Check', async () => {
    const start = new Date('2026-11-30T10:00:00.000Z');
    const expiresAt = '2026-11-30T10:15:00.000Z';
    const exhausted = crypto.randomUUID();
    for (const [index, claimId] of [exhausted, crypto.randomUUID()].entries()) {
      await ingestClaimCheckEvent(db, {
        topic: 'outbox.event.notification',
        now: new Date(start.getTime() + (index - 1) * 1000),
        rawValue: JSON.stringify({
          schemaVersion: 1, eventId: crypto.randomUUID(), claimId, purpose: 'EMAIL_VERIFICATION',
          emailVersion: 1, issuedAt: start.toISOString(), expiresAt,
        }),
      });
      if (index === 0) {
        await pool.query('UPDATE email_dispatch_intents SET attempt_count = max_attempts WHERE claim_id = $1', [claimId]);
      }
    }
    const claimStarted = Promise.withResolvers<void>();
    const resumeClaim = Promise.withResolvers<void>();
    const worker = startNotificationWorkerLoop({
      pool,
      pollIntervalMs: 10,
      now: () => start,
      alertSender: async () => { await claimStarted.promise; },
      claimCheckClient: {
        async consume() {
          claimStarted.resolve();
          await resumeClaim.promise;
          return { status: 'CANCEL', reasonCode: 'CHALLENGE_CONSUMED' };
        },
      },
      emailProvider: {
        isConfigured: () => false,
        verifyWebhook: () => null,
        sendVerificationOtp: async () => { throw new Error('unexpected provider call'); },
      },
    });
    try {
      await vi.waitFor(async () => {
        const alerts = await pool.query('SELECT status FROM notification_operational_alerts');
        expect(alerts.rows).toEqual([{ status: 'SENT' }]);
      }, { timeout: 5_000 });
      const pending = await pool.query("SELECT status FROM email_dispatch_intents WHERE status = 'SENDING'");
      expect(pending.rows).toEqual([{ status: 'SENDING' }]);
    } finally {
      resumeClaim.resolve();
      await worker.stop();
    }
  });

  it('caps stale lease recovery at maxAttempts with durable operational alert retry (#16) and aborts mid-flight expired OTP before Resend (#8)', async () => {
    const { dispatchPendingOperationalAlerts } = await import('../src/worker.ts');

    const t0 = new Date('2026-11-30T10:00:00.000Z');
    const claimStale = '01945000-0000-7000-8000-000000001050';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      maxAttempts: 2,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001051',
        claimId: claimStale,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:10:00.000Z',
      }),
    });

    // Simulate a worker crash at the attempt limit, with both the lease and challenge expired.
    await pool.query(
      `UPDATE "email_dispatch_intents"
          SET "status" = 'SENDING',
              "attempt_count" = 2,
              "lease_token" = '01945000-0000-7000-8000-000000009999',
              "lease_expires_at" = '2026-11-30T10:00:30.000Z'
        WHERE "claim_id" = $1`,
      [claimStale]
    );
    await pool.query(
      `INSERT INTO "email_delivery_attempts" ("id", "intent_id", "attempt_number", "idempotency_key", "status", "attempted_at")
       SELECT '01945000-0000-7000-8000-000000008881', "id", 2, 'email-verification/stale-try-2', 'CLAIMED', '2026-11-30T10:00:00.000Z'
         FROM "email_dispatch_intents" WHERE "claim_id" = $1`,
      [claimStale]
    );

    const earlyStaleClaim = '01945000-0000-7000-8000-000000001052';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      maxAttempts: 2,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001053',
        claimId: earlyStaleClaim,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: t0.toISOString(),
        expiresAt: '2026-11-30T10:10:00.000Z',
      }),
    });
    await pool.query(
      `UPDATE email_dispatch_intents
          SET status = 'SENDING', attempt_count = 1, lease_token = $2, lease_expires_at = $3
        WHERE claim_id = $1`,
      [earlyStaleClaim, crypto.randomUUID(), '2026-11-30T10:00:30.000Z']
    );
    await pool.query(
      `INSERT INTO email_delivery_attempts (id, intent_id, attempt_number, idempotency_key, status)
       SELECT $2, id, 1, 'email-verification/stale-try-1', 'CLAIMED'
         FROM email_dispatch_intents WHERE claim_id = $1`,
      [earlyStaleClaim, crypto.randomUUID()]
    );

    // Mid-flight expired OTP fence on a second intent (`#8`)
    const claimMidExpiry = '01945000-0000-7000-8000-000000001060';
    await ingestClaimCheckEvent(db, {
      topic: 'outbox.event.notification',
      now: t0,
      rawValue: JSON.stringify({
        schemaVersion: 1,
        eventId: '01945000-0000-7000-8000-000000001061',
        claimId: claimMidExpiry,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-11-30T10:15:00.000Z',
      }),
    });

    let currentTickNow = new Date('2026-11-30T10:14:55.000Z');
    let sendCalled = 0;
    const midRes = await processNextDispatchIntent({
      pool,
      claimCheckClient: {
        async consume() {
          // Simulate clock crossing OTP expires_at during Claim Check RPC
          currentTickNow = new Date('2026-11-30T10:15:01.000Z');
          return {
            status: 'READY',
            toEmail: 'mid-expiry@example.com',
            otp: '778899',
            expiresAt: '2026-11-30T10:15:00.000Z',
          };
        },
      },
      emailProvider: {
        isConfigured: () => true,
        verifyWebhook: () => {
          throw new Error('unused');
        },
        async sendVerificationOtp() {
          sendCalled += 1;
          return { ok: true, providerMessageId: 'never' };
        },
      },
      now: () => currentTickNow,
    });
    expect(midRes.outcome).toBe('CANCELLED');
    expect(sendCalled).toBe(0);

    // Stale intent transitioned directly to EXHAUSTED keeping attempt_count = 2 (NEVER 3!) and queued PENDING alert
    const staleRow = await pool.query<{
      status: string;
      attempt_count: number;
      operational_alert_emitted_at: Date | null;
    }>(
      `SELECT "status", "attempt_count", "operational_alert_emitted_at" FROM "email_dispatch_intents" WHERE "claim_id" = $1`,
      [claimStale]
    );
    expect(staleRow.rows[0]!.status).toBe('EXHAUSTED');
    expect(staleRow.rows[0]!.attempt_count).toBe(2);
    expect(staleRow.rows[0]!.operational_alert_emitted_at).toBeNull();

    const staleAttempts = await pool.query<{ claim_id: string; status: string; attempt_status: string }>(
      `SELECT intent.claim_id, intent.status, attempt.status AS attempt_status
         FROM email_dispatch_intents intent
         JOIN email_delivery_attempts attempt ON attempt.intent_id = intent.id
        WHERE intent.claim_id = ANY($1::uuid[])
        ORDER BY intent.claim_id`,
      [[claimStale, earlyStaleClaim]]
    );
    expect(staleAttempts.rows).toEqual([
      { claim_id: claimStale, status: 'EXHAUSTED', attempt_status: 'UNKNOWN_OUTCOME' },
      { claim_id: earlyStaleClaim, status: 'CANCELLED', attempt_status: 'UNKNOWN_OUTCOME' },
    ]);

    const attemptedAlertIds: string[] = [];
    // Failed alert webhook leaves alert in FAILED without marking operational_alert_emitted_at
    const failAlert = await dispatchPendingOperationalAlerts({
      pool,
      sender: async (payload) => {
        attemptedAlertIds.push(payload.alertId);
        throw new Error('synthetic-upstream-marker@example.test');
      },
      now: () => new Date('2026-11-30T10:15:10.000Z'),
    });
    expect(failAlert).toMatchObject({ attempted: 1, sent: 0, failed: 1 });

    const failedRow = await pool.query<{ status: string; last_error: string }>(
      'SELECT "status", "last_error" FROM "notification_operational_alerts"'
    );
    expect(failedRow.rows).toEqual([{ status: 'FAILED', last_error: 'ALERT_DELIVERY_ERROR' }]);
    const tooEarly = await dispatchPendingOperationalAlerts({
      pool,
      sender: async () => { throw new Error('Unexpected early relay'); },
      now: () => new Date('2026-11-30T10:15:11.000Z'),
    });
    expect(tooEarly.attempted).toBe(0);

    // Alert retry succeeds after webhook recovers -> SENT + operational_alert_emitted_at stamped
    const deliveredAlerts: unknown[] = [];
    const okAlert = await dispatchPendingOperationalAlerts({
      pool,
      sender: async (payload) => {
        attemptedAlertIds.push(payload.alertId);
        deliveredAlerts.push(payload);
      },
      now: () => new Date('2026-11-30T10:15:20.000Z'),
    });
    expect(okAlert).toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(deliveredAlerts).toHaveLength(1);
    expect(attemptedAlertIds).toEqual([attemptedAlertIds[0], attemptedAlertIds[0]]);
    expect(JSON.stringify(deliveredAlerts)).not.toContain('@');

    const staleAfterAck = await pool.query<{ operational_alert_emitted_at: Date | null }>(
      `SELECT "operational_alert_emitted_at" FROM "email_dispatch_intents" WHERE "claim_id" = $1`,
      [claimStale]
    );
    expect(staleAfterAck.rows[0]!.operational_alert_emitted_at).not.toBeNull();
  });
});
