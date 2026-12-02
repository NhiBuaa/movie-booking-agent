import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestIdentityCertificate } from '../../identity-service/tests/helpers/tls-certificate.ts';
import { createHttpAlertWebhookSender } from '../src/alert-relay.ts';
import { createClaimCheckClient } from '../src/claim-check-client.ts';
import { loadNotificationConfig } from '../src/config.ts';
import { parseClaimCheckKafkaMessage } from '../src/kafka-consumer.ts';
import {
  createResendEmailProvider,
  renderVerificationEmailContent,
} from '../src/providers/resend-client.ts';

function signStandardWebhook(secret: string, id: string, timestamp: string, rawBody: string): string {
  const b64Key = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(b64Key, 'base64');
  const sig = crypto
    .createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

describe('A-02 Notification delivery unit tests (Resend SDK local wire, Svix webhook, Claim Check, Kafka parser)', () => {
  const servers: http.Server[] = [];

  afterAll(async () => {
    await Promise.all(
      servers.map(
        (srv) => new Promise<void>((resolve) => srv.close(() => resolve()))
      )
    );
  });

  it('validates config loading and renders OTP email without URL token or OTP query leaks', () => {
    const cfg = loadNotificationConfig({
      NODE_ENV: 'test',
      NOTIFICATION_PORT: '0',
      NOTIFICATION_DATABASE_URL: 'postgres://user:pass@localhost:5432/notification_test',
      IDENTITY_INTERNAL_URL: 'http://127.0.0.1:4010/',
      CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-min-32-chars!',
      KAFKA_BROKERS: '127.0.0.1:9092',
    });
    expect(cfg.identityInternalUrl).toBe('http://127.0.0.1:4010');
    expect(cfg.claimCheckServiceKey).toBe('test-claim-check-service-key-min-32-chars!');
    expect(cfg.kafkaOutboxTopic).toBe('outbox.event.notification');

    const content = renderVerificationEmailContent('004819', '2026-11-30T10:15:00.000Z');
    expect(content.html).toContain('004819');
    expect(content.text).toContain('004819');
    expect(content.html).not.toContain('?token=');
    expect(content.html).not.toContain('?otp=');
  });

  it('preserves database credentials from Compose and honors an explicit DSN', () => {
    const env = {
      NODE_ENV: 'test',
      PGHOST: 'notification-db',
      PGUSER: 'notification',
      PGPASSWORD: 'dummy?password#/%2F+ ',
      PGDATABASE: 'notification',
      CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-min-32-chars!',
      KAFKA_BROKERS: '127.0.0.1:9092',
    };
    const { databaseUrl } = loadNotificationConfig(env);
    const connection = new URL(databaseUrl);
    expect(connection.hostname).toBe('notification-db');
    expect(connection.pathname).toBe('/notification');
    expect(decodeURIComponent(connection.password)).toBe(env.PGPASSWORD);

    const override = 'postgresql://notification:encoded%3Fpassword@external-db:5432/notification';
    expect(loadNotificationConfig({ ...env, NOTIFICATION_DATABASE_URL: override }).databaseUrl).toBe(override);
    expect(loadNotificationConfig({ ...env, DATABASE_URL: override }).databaseUrl).toBe(override);
    expect(() => loadNotificationConfig({ ...env, PGPASSWORD: '' })).toThrow('PGPASSWORD');
  });

  it('keeps the password recovery dev mailbox separate from verification delivery', () => {
    const config = loadNotificationConfig({
      NODE_ENV: 'development',
      NOTIFICATION_DATABASE_URL: 'postgres://user:pass@localhost:5432/notification_test',
      CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-min-32-chars!',
      DEV_MAILBOX_URL: 'http://dev-mailbox:4025',
    });
    expect(config.resendBaseUrl).toBeUndefined();
    expect(config.resendApiKey).toBe('');
    expect(config.resendFromEmail).toBe('');
  });

  it('sends the alert to the configured path, trailing slash and query', async () => {
    const target = '/alerts/incoming/?channel=ops&label=email%2Fverification';
    let received: string | undefined;
    const server = http.createServer((request, response) => {
      received = request.url;
      response.writeHead(request.method === 'POST' && received === target ? 204 : 404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    const env = {
      NODE_ENV: 'test',
      NOTIFICATION_DATABASE_URL: 'postgres://user:pass@localhost:5432/notification_test',
      CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-min-32-chars!',
      NOTIFICATION_ALERT_WEBHOOK_URL: `http://127.0.0.1:${address.port}${target}`,
    };
    const config = loadNotificationConfig(env);
    expect(config.alertWebhookUrl).toBeDefined();
    const send = createHttpAlertWebhookSender(config.alertWebhookUrl!);
    const outcome = await send({
      alertId: '01945000-0000-7000-8000-000000000001',
      intentId: '01945000-0000-7000-8000-000000000002',
      alertType: 'DISPATCH_EXHAUSTED',
      errorCode: 'PROVIDER_UNAVAILABLE',
      createdAt: '2026-11-30T10:00:00.000Z',
    }).then(() => 'sent', () => 'rejected');
    expect(received).toBe(target);
    expect(outcome).toBe('sent');
    expect(() => loadNotificationConfig({
      ...env,
      NODE_ENV: 'production',
      IDENTITY_INTERNAL_URL: 'https://identity.internal:4010',
      IDENTITY_INTERNAL_CA_PEM: 'fixture',
      NOTIFICATION_MTLS_CERT_PEM: 'fixture',
      NOTIFICATION_MTLS_KEY_PEM: 'fixture',
    })).toThrow(/NOTIFICATION_ALERT_WEBHOOK_URL must use https/);
  });

  it('unwraps both direct Debezium EventRouter payload and Connect schema/payload envelope', () => {
    const rawEvent = {
      schemaVersion: 1,
      eventId: '01945000-0000-7000-8000-000000000001',
      claimId: '01945000-0000-7000-8000-000000000002',
      purpose: 'EMAIL_VERIFICATION',
      emailVersion: 1,
      issuedAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-11-30T10:15:00.000Z',
    };

    const direct = parseClaimCheckKafkaMessage(JSON.stringify(rawEvent));
    const enveloped = parseClaimCheckKafkaMessage(JSON.stringify({ schema: {}, payload: rawEvent }));
    expect(direct).toEqual(rawEvent);
    expect(enveloped).toEqual(rawEvent);
  });

  it('sends verification OTP through real Resend SDK against isolated local HTTP endpoint with Idempotency-Key and verifies signed webhook', async () => {
    const capturedRequests: Array<{
      url: string;
      idempotencyKey: string | string[] | undefined;
      auth: string | string[] | undefined;
      body: Record<string, unknown>;
    }> = [];
    let nextStatus = 200;
    let providerErrorName = 'rate_limit_exceeded';

    const stubResendServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        capturedRequests.push({
          url: req.url ?? '',
          idempotencyKey: req.headers['idempotency-key'],
          auth: req.headers['authorization'],
          body: parsed,
        });
        res.setHeader('Content-Type', 'application/json');
        if (nextStatus !== 200) {
          res.statusCode = nextStatus;
          res.end(JSON.stringify({ name: providerErrorName, message: 'synthetic-provider-marker@example.test', statusCode: nextStatus }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ id: '01945000-0000-7000-8000-000000003000' }));
      });
    });
    servers.push(stubResendServer);
    await new Promise<void>((resolve) => stubResendServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = stubResendServer.address() as { port: number };

    const webhookSecret = `whsec_${Buffer.from('test-webhook-hmac-signing-key-32b').toString('base64')}`;
    const provider = createResendEmailProvider({
      apiKey: 're_test_local_only',
      fromEmail: 'Cinora Cinema <no-reply@cinora.local>',
      webhookSecret,
      baseUrl: `http://127.0.0.1:${addr.port}`,
    });

    const ok = await provider.sendVerificationOtp({
      toEmail: 'customer@example.com',
      otp: '042819',
      expiresAt: '2026-11-30T10:15:00.000Z',
      idempotencyKey: 'email-verification/intent-123',
    });
    expect(ok).toEqual({ ok: true, providerMessageId: '01945000-0000-7000-8000-000000003000' });
    expect(capturedRequests[0]?.url).toBe('/emails');
    expect(capturedRequests[0]?.idempotencyKey).toBe('email-verification/intent-123');
    expect(capturedRequests[0]?.body.to).toEqual(['customer@example.com']);

    nextStatus = 429;
    const rateLimited = await provider.sendVerificationOtp({
      toEmail: 'customer@example.com',
      otp: '042819',
      expiresAt: '2026-11-30T10:15:00.000Z',
      idempotencyKey: 'email-verification/intent-124',
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) {
      expect(rateLimited.retryable).toBe(true);
    }

    for (const [name, statusCode, retryable, outcomeUnknown, errorCode] of [
      ['synthetic-provider-marker@example.test', 500, true, true, 'RESEND_UNKNOWN_ERROR'],
      ['invalid_idempotent_request', 409, false, false, 'RESEND_INVALID_IDEMPOTENT_REQUEST'],
      ['concurrent_idempotent_requests', 409, true, true, 'RESEND_CONCURRENT_IDEMPOTENT_REQUESTS'],
    ] as const) {
      nextStatus = statusCode;
      providerErrorName = name;
      expect(await provider.sendVerificationOtp({
        toEmail: 'customer@example.com',
        otp: '042819',
        expiresAt: '2026-11-30T10:15:00.000Z',
        idempotencyKey: 'email-verification/intent-125',
      })).toEqual({ ok: false, statusCode, retryable, outcomeUnknown, errorCode });
    }

    // Valid Svix webhook verification on raw payload
    const rawWebhookBody = JSON.stringify({
      type: 'email.delivered',
      created_at: '2026-11-30T10:01:00.000Z',
      data: { email_id: '01945000-0000-7000-8000-000000003000' },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signStandardWebhook(webhookSecret, 'msg_abc123', ts, rawWebhookBody);
    const verified = provider.verifyWebhook({
      rawBody: rawWebhookBody,
      headers: {
        'svix-id': 'msg_abc123',
        'svix-timestamp': ts,
        'svix-signature': sig,
      },
    });
    expect(verified?.type).toBe('email.delivered');
    expect(verified?.emailId).toBe('01945000-0000-7000-8000-000000003000');

    const malformedTagBody = JSON.stringify({
      type: 'email.delivered',
      created_at: '2026-11-30T10:01:00.000Z',
      data: {
        email_id: '01945000-0000-7000-8000-000000003000',
        tags: { cinora_dispatch_intent: 'synthetic-webhook-marker@example.test' },
      },
    });
    const withoutTag = provider.verifyWebhook({
      rawBody: malformedTagBody,
      headers: {
        'svix-id': 'msg_malformed_tag',
        'svix-timestamp': ts,
        'svix-signature': signStandardWebhook(webhookSecret, 'msg_malformed_tag', ts, malformedTagBody),
      },
    });
    expect(withoutTag).toEqual({
      eventId: 'msg_malformed_tag',
      type: 'email.delivered',
      emailId: '01945000-0000-7000-8000-000000003000',
      createdAt: '2026-11-30T10:01:00.000Z',
    });

    for (const [type, emailId] of [
      ['synthetic-webhook-marker@example.test', '01945000-0000-7000-8000-000000003000'],
      ['email.delivered', 'synthetic-webhook-marker@example.test'],
    ]) {
      const body = JSON.stringify({
        type,
        created_at: '2026-11-30T10:01:00.000Z',
        data: { email_id: emailId },
      });
      expect(provider.verifyWebhook({
        rawBody: body,
        headers: {
          'svix-id': 'msg_ignored',
          'svix-timestamp': ts,
          'svix-signature': signStandardWebhook(webhookSecret, 'msg_ignored', ts, body),
        },
      })).toBeNull();
    }

    // Invalid signature must throw
    expect(() =>
      provider.verifyWebhook({
        rawBody: rawWebhookBody,
        headers: {
          'svix-id': 'msg_abc123',
          'svix-timestamp': ts,
          'svix-signature': 'v1,invalidSignatureBase64==',
        },
      })
    ).toThrow();
  });

  it('ClaimCheckClient distinguishes deliver=true, 410 cancel, and network error', async () => {
    let mode: 'ok' | 'cancel' | 'down' | 'unknown_denial' = 'ok';
    const claimSrv = http.createServer((req, res) => {
      if (mode === 'down') {
        res.statusCode = 503;
        res.end(JSON.stringify({ message: 'unavailable' }));
        return;
      }
      if (mode === 'cancel' || mode === 'unknown_denial') {
        res.statusCode = 410;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ deliver: false, reasonCode: mode === 'cancel' ? 'CHALLENGE_CONSUMED' : 'synthetic-denial-marker@example.test' }));
        return;
      }
      expect(req.headers['x-service-id']).toBe('notification-service');
      expect(req.headers['x-claim-check-key']).toBe('test-claim-check-service-key-32-chars!');
      expect(req.headers['x-internal-service-key']).toBeUndefined();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          deliver: true,
          toEmail: 'an@example.com',
          otp: '007420',
          expiresAt: '2026-11-30T10:15:00.000Z',
        })
      );
    });
    servers.push(claimSrv);
    await new Promise<void>((resolve) => claimSrv.listen(0, '127.0.0.1', () => resolve()));
    const addr = claimSrv.address() as { port: number };

    const client = createClaimCheckClient({
      identityInternalUrl: `http://127.0.0.1:${addr.port}`,
      claimCheckServiceKey: 'test-claim-check-service-key-32-chars!',
    });

    const ready = await client.consume({
      claimId: '01945000-0000-7000-8000-000000000099',
      attemptNumber: 1,
    });
    expect(ready).toMatchObject({ status: 'READY', toEmail: 'an@example.com', otp: '007420' });

    mode = 'cancel';
    const canceled = await client.consume({
      claimId: '01945000-0000-7000-8000-000000000099',
      attemptNumber: 2,
    });
    expect(canceled).toEqual({ status: 'CANCEL', reasonCode: 'CHALLENGE_CONSUMED' });

    mode = 'unknown_denial';
    expect(await client.consume({
      claimId: '01945000-0000-7000-8000-000000000099',
      attemptNumber: 3,
    })).toEqual({ status: 'CANCEL', reasonCode: 'CLAIM_CHECK_UNRECOGNIZED_DENIAL' });

    mode = 'down';
    const retryable = await client.consume({
      claimId: '01945000-0000-7000-8000-000000000099',
      attemptNumber: 3,
    });
    expect(retryable).toEqual({ status: 'RETRYABLE_ERROR', errorCode: 'IDENTITY_HTTP_503' });
  });

  it('requires CLAIM_CHECK_SERVICE_KEY and production HTTPS+CA, enforces TLS pinning & no redirects (#3), and catches aborted Resend (#8) & header mismatch (#7)', async () => {
    const httpsMod = await import('node:https');
    const { ingestClaimCheckEvent, KafkaPoisonMessageError } = await import('../src/kafka-consumer.ts');

    expect(() =>
      loadNotificationConfig({
        NODE_ENV: 'test',
        NOTIFICATION_DATABASE_URL: 'postgres://u:p@localhost:5432/n',
        INTERNAL_SERVICE_KEY: 'bff-key-should-never-work-for-claim-check!!',
      })
    ).toThrow(/CLAIM_CHECK_SERVICE_KEY/);

    expect(() =>
      loadNotificationConfig({
        NODE_ENV: 'production',
        NOTIFICATION_PORT: '4020',
        NOTIFICATION_DATABASE_URL: 'postgres://u:p@db:5432/n',
        IDENTITY_INTERNAL_URL: 'http://identity-service:4010',
        CLAIM_CHECK_SERVICE_KEY: 'claim-check-only-secret-min-32-characters!',
        IDENTITY_INTERNAL_CA_PEM: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----',
      })
    ).toThrow(/https:\/\//);

    expect(() =>
      loadNotificationConfig({
        NODE_ENV: 'production',
        NOTIFICATION_PORT: '4020',
        NOTIFICATION_DATABASE_URL: 'postgres://u:p@db:5432/n',
        IDENTITY_INTERNAL_URL: 'https://identity-service:4010',
        CLAIM_CHECK_SERVICE_KEY: 'claim-check-only-secret-min-32-characters!',
      })
    ).toThrow(/IDENTITY_INTERNAL_CA_FILE/);

    const { cert: certPem, key: keyPem } = createTestIdentityCertificate();
    const clientTlsFixture = createTestIdentityCertificate({ dnsNames: ['notification-service'] });

    let sendRedirect = false;
    const tlsClaimSrv = httpsMod.createServer({
      cert: certPem,
      key: keyPem,
      ca: clientTlsFixture.cert,
      requestCert: true,
      rejectUnauthorized: true,
    }, (req, res) => {
      if (sendRedirect) {
        res.statusCode = 302;
        res.setHeader('Location', 'https://127.0.0.1:9/steal');
        res.end();
        return;
      }
      expect(req.headers['x-claim-check-key']).toBe('test-claim-check-service-key-32-chars!');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ deliver: true, toEmail: 'tls@example.com', otp: '112233', expiresAt: '2026-11-30T10:15:00.000Z' }));
    });
    servers.push(tlsClaimSrv as unknown as http.Server);
    await new Promise<void>((resolve) => tlsClaimSrv.listen(0, '127.0.0.1', () => resolve()));
    const tlsPort = (tlsClaimSrv.address() as { port: number }).port;

    const tlsConfig = loadNotificationConfig({
      NODE_ENV: 'production',
      NOTIFICATION_DATABASE_URL: 'postgres://u:p@db:5432/n',
      IDENTITY_INTERNAL_URL: `https://127.0.0.1:${tlsPort}`,
      CLAIM_CHECK_SERVICE_KEY: 'test-claim-check-service-key-32-chars!',
      IDENTITY_INTERNAL_CA_PEM: certPem,
      NOTIFICATION_MTLS_CERT_PEM: clientTlsFixture.cert,
      NOTIFICATION_MTLS_KEY_PEM: clientTlsFixture.key,
    });
    expect(() => loadNotificationConfig({
      NODE_ENV: 'production',
      NOTIFICATION_DATABASE_URL: tlsConfig.databaseUrl,
      IDENTITY_INTERNAL_URL: tlsConfig.identityInternalUrl,
      CLAIM_CHECK_SERVICE_KEY: tlsConfig.claimCheckServiceKey,
      IDENTITY_INTERNAL_CA_PEM: certPem,
    })).toThrow(/NOTIFICATION_MTLS_CERT/);
    const tlsClient = createClaimCheckClient({
      identityInternalUrl: tlsConfig.identityInternalUrl,
      claimCheckServiceKey: tlsConfig.claimCheckServiceKey,
      caPem: tlsConfig.identityInternalCaPem,
      clientTls: tlsConfig.identityInternalClientTls,
    });
    const okRes = await tlsClient.consume({ claimId: '01945000-0000-7000-8000-000000000501', attemptNumber: 1 });
    expect(okRes).toMatchObject({ status: 'READY', toEmail: 'tls@example.com', otp: '112233' });

    sendRedirect = true;
    const redirectRes = await tlsClient.consume({ claimId: '01945000-0000-7000-8000-000000000502', attemptNumber: 1 });
    expect(redirectRes).toEqual({ status: 'RETRYABLE_ERROR', errorCode: 'IDENTITY_REDIRECT_302' });

    const untrustedClient = createClaimCheckClient({
      identityInternalUrl: `https://127.0.0.1:${tlsPort}`,
      claimCheckServiceKey: 'test-claim-check-service-key-32-chars!',
      caPem: createTestIdentityCertificate().cert,
    });
    const badCaRes = await untrustedClient.consume({ claimId: '01945000-0000-7000-8000-000000000503', attemptNumber: 1 });
    expect(badCaRes).toEqual({ status: 'RETRYABLE_ERROR', errorCode: 'CLAIM_CHECK_NETWORK_ERROR' });

    for (const [hostname, dnsNames] of [
      ['127.0.0.1', ['localhost']],
      ['localhost', []],
    ] as const) {
      const wrongSan = createTestIdentityCertificate({ dnsNames: [...dnsNames], includeLoopbackIp: false });
      let applicationRequestSeen = false;
      const wrongSanServer = httpsMod.createServer(wrongSan, (_, response) => {
        applicationRequestSeen = true;
        response.writeHead(500).end();
      });
      servers.push(wrongSanServer as unknown as http.Server);
      await new Promise<void>((resolve) => wrongSanServer.listen(0, hostname, resolve));
      const wrongSanPort = (wrongSanServer.address() as { port: number }).port;
      const mismatchedClient = createClaimCheckClient({
        identityInternalUrl: `https://${hostname}:${wrongSanPort}`,
        claimCheckServiceKey: tlsConfig.claimCheckServiceKey,
        caPem: wrongSan.cert,
      });
      expect(await mismatchedClient.consume({
        claimId: '01945000-0000-7000-8000-000000000506',
        attemptNumber: 1,
      })).toEqual({ status: 'RETRYABLE_ERROR', errorCode: 'CLAIM_CHECK_NETWORK_ERROR' });
      expect(applicationRequestSeen).toBe(false);
    }

    // Swallowed AbortError detection in Resend SDK v6 (`#8`)
    const slowResendSrv = http.createServer((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed) {
          res.statusCode = 200;
          res.end(JSON.stringify({ id: 're_too_late' }));
        }
      }, 400);
    });
    servers.push(slowResendSrv);
    await new Promise<void>((resolve) => slowResendSrv.listen(0, '127.0.0.1', () => resolve()));
    const slowAddr = slowResendSrv.address() as { port: number };
    const slowProvider = createResendEmailProvider({
      apiKey: 're_test_abort',
      fromEmail: 'Cinora <no-reply@cinora.local>',
      webhookSecret: `whsec_${Buffer.from('secret').toString('base64')}`,
      baseUrl: `http://127.0.0.1:${slowAddr.port}`,
    });
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 30);
    const abortRes = await slowProvider.sendVerificationOtp({
      toEmail: 'abort@example.com',
      otp: '998877',
      expiresAt: '2026-11-30T10:15:00.000Z',
      idempotencyKey: 'email-verification/abort-1',
      signal: abortCtrl.signal,
    });
    expect(abortRes).toEqual({
      ok: false,
      retryable: true,
      outcomeUnknown: true,
      errorCode: 'RESEND_ABORTED_OR_TIMEOUT',
    });

    await expect(
      ingestClaimCheckEvent({} as never, {
        topic: 'outbox.event.notification',
        headerEventId: '01945000-0000-7000-8000-999999999999',
        rawValue: JSON.stringify({
          schemaVersion: 1,
          eventId: '01945000-0000-7000-8000-000000000504',
          claimId: '01945000-0000-7000-8000-000000000505',
          purpose: 'EMAIL_VERIFICATION',
          emailVersion: 1,
          issuedAt: '2026-11-30T10:00:00.000Z',
          expiresAt: '2026-11-30T10:15:00.000Z',
        }),
      })
    ).rejects.toBeInstanceOf(KafkaPoisonMessageError);
  });
});
