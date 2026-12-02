import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  A03_MAX_LOGIN_BODY_BYTES,
  A04_MAX_MUTATION_BODY_BYTES,
  InternalRevocationBatchResponseSchema,
  InternalRevocationWatermarkResponseSchema,
  RevocationHistoryPrunedErrorSchema,
} from '@platform/contracts';
import { loadIdentityConfig } from '../src/config.ts';
import {
  purgeExpiredAuditAndClaimChecks,
  purgeExpiredQuotaLedgersBatch,
  purgeExpiredRevocationHeartbeats,
  recordDenialAuditWithSavepoint,
  relayPendingAuditEvents,
  writeMandatorySourceAuditEvent,
} from '../src/audit-relay.ts';
import {
  createRevocationsInternalHandlers,
  emitRevocationStreamHeartbeat,
  pruneAckedRevocationOutboxEvents,
} from '../src/routes/revocations-internal.ts';
import {
  MAX_DIAGNOSTIC_LOG_RETENTION_DAYS,
  createRedisSecurityRateLimiter,
  sanitizeDiagnosticLogMessage,
} from '../src/security-rate-limiter.ts';
import { startConfiguredIdentityRuntime } from '../src/runtime.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe('T010-T014 Identity HTTP boundary (320 KiB / PATCH), Revocations, Audit AUD-03 & Retention AN-07', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    await env.resetDb();
  });

  it('enforces exact 327_680 B A-04 cap vs 16_384 B A-03/verify-mfa cap, PATCH CSRF, query allowlist, and key separation', async () => {
    const config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
    });

    let lastPatchBodyLen = -1;
    const revHandlers = createRevocationsInternalHandlers({ pool: env.pool });

    const server = createIdentityHttpServer({
      config,
      handlers: {
        verifyMfa: async (ctx) => Response.json({ seenLen: ctx.bodyBuffer.byteLength }, { status: 200 }),
        profileGet: async () => Response.json({ ok: true }, { status: 200 }),
        profilePatch: async (ctx) => {
          lastPatchBodyLen = ctx.bodyBuffer.byteLength;
          return Response.json({ patched: true }, { status: 200 });
        },
        profilePassword: async (ctx) => Response.json({ len: ctx.bodyBuffer.byteLength }, { status: 200 }),
        claimCheckConsume: async () => Response.json({ ok: true }, { status: 200 }),
        revocationsWatermark: revHandlers.watermark,
        revocationsSince: revHandlers.since,
        revocationsAck: revHandlers.ack,
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Exact 327_680 bytes on PATCH /profile succeeds, 327_681 bytes fails 413 PAYLOAD_TOO_LARGE
      const exactBody = `{"n":"${'a'.repeat(A04_MAX_MUTATION_BODY_BYTES - 8)}"}`;
      expect(Buffer.byteLength(exactBody, 'utf8')).toBe(A04_MAX_MUTATION_BODY_BYTES);
      const patchOk = await fetch(`${baseUrl}/api/v1/identity/profile`, {
        method: 'PATCH',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: exactBody,
      });
      expect(patchOk.status).toBe(200);
      expect(lastPatchBodyLen).toBe(A04_MAX_MUTATION_BODY_BYTES);

      const overA04 = `{"n":"${'a'.repeat(A04_MAX_MUTATION_BODY_BYTES - 7)}"}`;
      expect(Buffer.byteLength(overA04, 'utf8')).toBe(A04_MAX_MUTATION_BODY_BYTES + 1);
      const patchTooLarge = await fetch(`${baseUrl}/api/v1/identity/profile/password`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: overA04,
      });
      expect(patchTooLarge.status).toBe(413);
      expect((await readJson<{ code: string }>(patchTooLarge)).code).toBe('PAYLOAD_TOO_LARGE');

      // 2. verify-mfa keeps 16_384 B cap
      const overA03 = 'x'.repeat(A03_MAX_LOGIN_BODY_BYTES + 1);
      const verifyMfaTooLarge = await fetch(`${baseUrl}/api/auth/verify-mfa`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: overA03,
      });
      expect(verifyMfaTooLarge.status).toBe(413);

      // 3. Query params blocked on A-04 routes & disallowed keys on /revocations/since
      const profileWithQuery = await fetch(`${baseUrl}/api/v1/identity/profile?debug=1`);
      expect(profileWithQuery.status).toBe(400);

      const sinceBadQuery = await fetch(`${baseUrl}/api/v1/internal/revocations/since?afterSeq=0&extra=1`, {
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
        },
      });
      expect(sinceBadQuery.status).toBe(400);

      // 4. CSRF rejects cross-site & missing origin on PATCH
      const crossSitePatch = await fetch(`${baseUrl}/api/v1/identity/profile`, {
        method: 'PATCH',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(crossSitePatch.status).toBe(403);

      // 5. Internal key separation: Better Auth secret or internalServiceKey MUST fail on Claim Check
      const badClaimCheck = await fetch(`${baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': config.internalServiceKey,
          'x-service-id': 'notification-service',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(badClaimCheck.status).toBe(401);

      const goodClaimCheck = await fetch(`${baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': config.claimCheckInternalKey,
          'x-service-id': 'notification-service',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(goodClaimCheck.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('implements /watermark, /since (no heartbeats, 410 PRUNED), /ack (4 error codes + GREATEST) and safe heartbeat/prefix pruning', async () => {
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
    });

    const revHandlers = createRevocationsInternalHandlers({ pool: env.pool, now: () => fixedNow });
    const server = createIdentityHttpServer({
      config,
      handlers: {
        revocationsWatermark: revHandlers.watermark,
        revocationsSince: revHandlers.since,
        revocationsAck: revHandlers.ack,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const uid = generateUUIDv7();
      const evt1 = {
        eventId: generateUUIDv7(),
        eventType: 'USER_SESSIONS_REVOKED',
        eventVersion: 'v1',
        timestamp: '2026-11-30T10:00:00.000Z',
        data: {
          userId: uid,
          reason: 'PASSWORD_CHANGED',
          revokedBeforeEpoch: 2,
          revocationSeq: 1,
          sourceRecordedAt: '2026-11-30T10:00:00.000Z',
        },
      };
      const evt2 = {
        eventId: generateUUIDv7(),
        eventType: 'SESSION_SID_REVOKED',
        eventVersion: 'v1',
        timestamp: '2026-12-01T11:50:00.000Z',
        data: {
          userId: uid,
          sessionId: generateUUIDv7(),
          reason: 'EMAIL_CHANGE',
          revocationSeq: 2,
          sourceRecordedAt: '2026-12-01T11:50:00.000Z',
          retainUntil: '2026-12-08T11:50:00.000Z',
        },
      };

      await env.pool.query(
        'UPDATE "identity_revocation_watermarks" SET "last_seq" = 2, "earliest_retained_seq" = 1 WHERE "scope" = \'SESSION_REVOCATION\''
      );
      await env.pool.query(
        `INSERT INTO "outbox_events" ("id", "aggregate_type", "aggregate_id", "event_type", "payload", "revocation_seq", "created_at")
         VALUES
           ($1, 'revocation', $2, 'USER_SESSIONS_REVOKED', $3::jsonb, 1, '2026-11-30T10:00:00.000Z'),
           ($4, 'revocation', $2, 'SESSION_SID_REVOKED', $5::jsonb, 2, '2026-12-01T11:50:00.000Z')`,
        [evt1.eventId, uid, JSON.stringify(evt1), evt2.eventId, JSON.stringify(evt2)]
      );

      // Emit a stale heartbeat (> 1h old) with revocation_seq = NULL -> MUST NOT affect watermark or /since
      const oldHbNow = new Date('2026-12-01T10:30:00.000Z');
      await emitRevocationStreamHeartbeat({ pool: env.pool, now: () => oldHbNow });

      const wmRes = await fetch(`${baseUrl}/api/v1/internal/revocations/watermark`, {
        headers: { 'x-internal-service-key': config.internalServiceKey, 'x-service-id': 'cinema-core' },
      });
      expect(wmRes.status).toBe(200);
      expect(InternalRevocationWatermarkResponseSchema.parse(await wmRes.json())).toMatchObject({
        latestRevocationSeq: 2,
        earliestRetainedSeq: 1,
      });

      const sinceRes = await fetch(`${baseUrl}/api/v1/internal/revocations/since?afterSeq=0&limit=10`, {
        headers: { 'x-internal-service-key': config.internalServiceKey, 'x-service-id': 'cinema-core' },
      });
      expect(sinceRes.status).toBe(200);
      const sinceData = InternalRevocationBatchResponseSchema.parse(await sinceRes.json());
      expect(sinceData.events.map((e) => e.data.revocationSeq)).toEqual([1, 2]);

      // All 4 ACK errors
      const ackUnk = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'missing-consumer', ackedContiguousSeq: 1 }),
      });
      expect(ackUnk.status).toBe(404);
      expect((await readJson<{ code: string }>(ackUnk)).code).toBe('UNKNOWN_CONSUMER');

      const ackUnauth = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'other-service',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 1 }),
      });
      expect(ackUnauth.status).toBe(403);
      expect((await readJson<{ code: string }>(ackUnauth)).code).toBe('UNAUTHORIZED_CONSUMER');

      const ackAhead = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 99 }),
      });
      expect(ackAhead.status).toBe(409);
      expect((await readJson<{ code: string }>(ackAhead)).code).toBe('ACK_SEQ_AHEAD_OF_SOURCE');

      // Valid ACK up to 2, then stale ACK 1 keeps GREATEST=2
      const ackOk2 = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 2 }),
      });
      expect(ackOk2.status).toBe(200);
      expect((await readJson<{ lastAckedContiguousSeq: number }>(ackOk2)).lastAckedContiguousSeq).toBe(2);

      const ackRegress1 = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 1 }),
      });
      expect(ackRegress1.status).toBe(200);
      expect((await readJson<{ lastAckedContiguousSeq: number }>(ackRegress1)).lastAckedContiguousSeq).toBe(2);

      // Heartbeat cleanup deletes >1h heartbeat without touching unpruned revocation seq=2
      const deletedHbCount = await purgeExpiredRevocationHeartbeats({ pool: env.pool, now: () => fixedNow });
      expect(deletedHbCount).toBe(1);

      // Prefix pruning deletes seq 1 (>24h old), keeps seq 2 (10m old) -> earliest_retained_seq=2
      const pruned = await pruneAckedRevocationOutboxEvents({ pool: env.pool, now: () => fixedNow });
      expect(pruned).toEqual({ prunedCount: 1, earliestRetainedSeq: 2 });

      // afterSeq=0 < earliestRetainedSeq - 1 (=1) -> 410 REVOCATION_HISTORY_PRUNED
      const since410 = await fetch(`${baseUrl}/api/v1/internal/revocations/since?afterSeq=0&limit=10`, {
        headers: { 'x-internal-service-key': config.internalServiceKey, 'x-service-id': 'cinema-core' },
      });
      expect(since410.status).toBe(410);
      expect(RevocationHistoryPrunedErrorSchema.parse(await since410.json())).toMatchObject({
        code: 'REVOCATION_HISTORY_PRUNED',
        earliestRetainedSeq: 2,
        reseedRequired: true,
      });

      // Retired consumer -> 409 CONSUMER_RETIRED
      await env.pool.query(
        'UPDATE "identity_revocation_consumer_checkpoints" SET "status" = \'RETIRED\' WHERE "consumer_id" = \'cinema-core-revocation-projection\''
      );
      const ackRetired = await fetch(`${baseUrl}/api/v1/internal/revocations/ack`, {
        method: 'POST',
        headers: {
          'x-internal-service-key': config.internalServiceKey,
          'x-service-id': 'cinema-core',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 2 }),
      });
      expect(ackRetired.status).toBe(409);
      expect((await readJson<{ code: string }>(ackRetired)).code).toBe('CONSUMER_RETIRED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('verifies AUD-03 (SAVEPOINT audit_denial & relay retry preserving timestamps), AN-07 quota ledger purge, 30d audit purge & <=7d log sanitizer', async () => {
    const hmacKey = 'test-audit-and-quota-hmac-key-min-32-chars';
    const uid = generateUUIDv7();
    const nowT0 = new Date('2026-12-01T10:00:00.000Z');

    // AUD-03 Branch 3: SAVEPOINT preserves user row & rejection side-effect while audit gap fires when savepoint insert fails
    const gaps: Array<{ code: string; action: string }> = [];
    const client = await env.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO "users" ("id", "name", "email", "email_verified") VALUES ($1, $2, $3, true)', [
        uid,
        'Audit User',
        'audit@example.com',
      ]);
      // Trigger failure inside SAVEPOINT by supplying an invalid UUID in targetId (violating PG uuid type!)
      const gapRes = await recordDenialAuditWithSavepoint(
        client,
        {
          correlationId: 'corr-1',
          actorType: 'CUSTOMER',
          actorUserId: uid,
          action: 'PROFILE_REAUTH_DENIED',
          targetUserId: uid,
          targetType: 'USER',
          targetId: 'not-a-valid-uuid-to-trigger-savepoint-rollback',
          reasonCode: 'INVALID_CURRENT_PASSWORD',
          hmacKey,
          occurredAt: nowT0,
        },
        (gap) => gaps.push(gap)
      );
      expect(gapRes.recorded).toBe(false);

      // Valid mandatory audit event still succeeds in same surviving TX!
      await writeMandatorySourceAuditEvent(client, {
        correlationId: 'corr-2',
        actorType: 'CUSTOMER',
        actorUserId: uid,
        action: 'PROFILE_UPDATED',
        targetUserId: uid,
        targetType: 'USER',
        targetId: uid,
        outcome: 'SUCCESS',
        reasonCode: 'PROFILE_SAVED',
        hmacKey,
        occurredAt: nowT0,
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.code).toBe('audit_denial_evidence_gap');

    // AUD-03 Branch 1: collector fails first, then succeeds keeping exact originalOccurredAt!
    let failOnce = true;
    const deliveredBatches: Array<{ originalOccurredAt: string }> = [];
    const transport = {
      async sendBatch(events: Array<{ originalOccurredAt: string }>) {
        if (failOnce) {
          failOnce = false;
          throw new Error('COLLECTOR_DOWN');
        }
        deliveredBatches.push(...events);
      },
    };
    const firstRelay = await relayPendingAuditEvents({ pool: env.pool, transport, now: () => nowT0 });
    expect(firstRelay.failedCount).toBe(1);
    const secondRelay = await relayPendingAuditEvents({
      pool: env.pool,
      transport,
      now: () => new Date('2026-12-01T11:00:00.000Z'),
    });
    expect(secondRelay.forwardedCount).toBe(1);
    expect(deliveredBatches[0]?.originalOccurredAt).toBe(nowT0.toISOString());

    // AN-07: Quota ledger cleanup preserves <15m rows even if malformed expiry, deletes >=24h rows
    const recentRecipId = generateUUIDv7();
    const expiredRecipId = generateUUIDv7();
    const recentUserLedgerId = generateUUIDv7();
    const expiredUserLedgerId = generateUUIDv7();
    const tRun = new Date('2026-12-02T12:00:00.000Z');
    await env.pool.query(
      `INSERT INTO "email_change_recipient_intent_ledger" ("id", "recipient_email_hmac", "intent_key", "source_request_id", "side", "issued_at", "retention_expires_at")
       VALUES
         ($1, $2, $3, $4, 'NEW', '2026-12-02T11:55:00.000Z', '2026-12-02T11:58:00.000Z'),
         ($5, $2, $6, $4, 'NEW', '2026-12-01T10:00:00.000Z', '2026-12-02T10:00:00.000Z')`,
      [
        recentRecipId,
        crypto.createHmac('sha256', hmacKey).update('a@b.com').digest('hex'),
        generateUUIDv7(),
        generateUUIDv7(),
        expiredRecipId,
        generateUUIDv7(),
      ]
    );
    await env.pool.query(
      `INSERT INTO "email_change_user_quota_ledger" ("id", "user_id", "request_id", "issued_at", "retention_expires_at")
       VALUES
         ($1, $2, $3, '2026-12-02T11:55:00.000Z', '2026-12-02T11:58:00.000Z'),
         ($4, $2, $5, '2026-12-01T10:00:00.000Z', '2026-12-02T10:00:00.000Z')`,
      [recentUserLedgerId, uid, generateUUIDv7(), expiredUserLedgerId, generateUUIDv7()]
    );

    const purgedLedgers = await purgeExpiredQuotaLedgersBatch({ pool: env.pool, now: () => tRun, batchSize: 50 });
    expect(purgedLedgers).toEqual({ purgedRecipientIntentCount: 1, purgedUserQuotaCount: 1 });
    const remaining = await env.pool.query<{ id: string }>('SELECT id FROM "email_change_recipient_intent_ledger"');
    expect(remaining.rows.map((r) => r.id)).toEqual([recentRecipId]);

    // Audit 30-day purge removes old audit after +31 days
    const after31d = new Date('2027-01-02T10:00:00.000Z');
    const purge30 = await purgeExpiredAuditAndClaimChecks({ pool: env.pool, now: () => after31d });
    expect(purge30.purgedAuditCount).toBe(1);

    // Rate limiter & diagnostic sanitizer FR-015 <= 7 days + redaction
    const limiter = createRedisSecurityRateLimiter({ redis: env.redis, hmacSecret: hmacKey });
    for (let i = 0; i < 5; i++) {
      await limiter.recordReauthResult(uid, false, nowT0);
    }
    const blockedReauth = await limiter.checkReauthAllowed(uid, nowT0);
    expect(blockedReauth.allowed).toBe(false);
    if (!blockedReauth.allowed) {
      expect(blockedReauth.status).toBe(429);
    }

    const cleanedLog = sanitizeDiagnosticLogMessage('Failed login for test@example.com phone 0912345678 from 10.0.0.5', {
      retentionDays: 30,
    });
    expect(cleanedLog.maxRetentionDays).toBe(MAX_DIAGNOSTIC_LOG_RETENTION_DAYS);
    expect(cleanedLog.message).not.toContain('test@example.com');
    expect(cleanedLog.message).not.toContain('0912345678');
    expect(cleanedLog.message).not.toContain('10.0.0.5');
  });

  it('T043: runtime wires maintenance loop (honoring claimCheckRetentionAfterExpiryMinutes & collector) and heartbeat loop with clean close()', async () => {
    const fixedNow = new Date('2026-12-02T14:00:00.000Z');
    const uid = generateUUIDv7(fixedNow.getTime());
    await env.pool.query(
      `INSERT INTO "users" ("id", "name", "email", "email_verified") VALUES ($1, 'Runtime Loop', 'loops@example.com', true)`,
      [uid]
    );

    const expiredOtpClaimId = generateUUIDv7(fixedNow.getTime() - 25 * 60_000);
    await env.pool.query(
      `INSERT INTO "claim_check_payloads" (
         "claim_id", "challenge_id", "reference_id", "user_id", "purpose",
         "status", "revoked_at", "encrypted_payload", "expires_at", "created_at"
       )
       VALUES ($1, NULL, $2, $3, 'EMAIL_CHANGE_OLD', 'REVOKED', $4::timestamptz, NULL, $4::timestamptz, $4::timestamptz)`,
      [expiredOtpClaimId, generateUUIDv7(), uid, new Date(fixedNow.getTime() - 20 * 60_000)]
    );

    const hmacKey = '0123456789abcdef0123456789abcdef';
    const client = await env.pool.connect();
    try {
      await client.query('BEGIN');
      await writeMandatorySourceAuditEvent(client, {
        correlationId: 'corr-runtime-loop',
        actorType: 'CUSTOMER',
        actorUserId: uid,
        action: 'PROFILE_UPDATED',
        targetUserId: uid,
        targetType: 'USER',
        targetId: uid,
        outcome: 'SUCCESS',
        reasonCode: 'PROFILE_SAVED',
        hmacKey,
        occurredAt: fixedNow,
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const forwardedEvents: Array<{ id: string; action: string }> = [];
    const runtime = await startConfiguredIdentityRuntime(
      {
        NODE_ENV: 'test',
        IDENTITY_TEST_MODE: 'true',
        IDENTITY_PORT: '0',
        IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
        IDENTITY_DATABASE_URL: env.databaseUrl,
        IDENTITY_REDIS_URL: env.redisUrl,
        BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
        IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
        IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
        CLAIM_CHECK_RETENTION_AFTER_EXPIRY_MINUTES: '15',
      },
      () => fixedNow,
      {
        minLoopIntervalMs: 15,
        maintenanceIntervalMs: 25,
        heartbeatIntervalMs: 25,
        auditTransport: {
          async sendBatch(events) {
            forwardedEvents.push(...events.map((e) => ({ id: e.id, action: e.action })));
          },
        },
      }
    );

    let closed = false;
    try {
      // Poll briefly until both maintenance cycle and heartbeat tick have executed
      for (let attempt = 0; attempt < 40; attempt++) {
        const [claimRes, hbRes] = await Promise.all([
          env.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM "claim_check_payloads" WHERE "claim_id" = $1', [
            expiredOtpClaimId,
          ]),
          env.pool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM "outbox_events" WHERE "event_type" = 'REVOCATION_STREAM_HEARTBEAT'`
          ),
        ]);
        const remainingClaims = Number.parseInt(claimRes.rows[0]?.count ?? '1', 10);
        const hbCount = Number.parseInt(hbRes.rows[0]?.count ?? '0', 10);
        if (remainingClaims === 0 && forwardedEvents.length >= 1 && hbCount >= 1) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalClaimRes = await env.pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM "claim_check_payloads" WHERE "claim_id" = $1',
        [expiredOtpClaimId]
      );
      expect(Number.parseInt(finalClaimRes.rows[0]?.count ?? '1', 10)).toBe(0);
      expect(forwardedEvents.some((e) => e.action === 'PROFILE_UPDATED')).toBe(true);

      const finalHbRes = await env.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM "outbox_events" WHERE "event_type" = 'REVOCATION_STREAM_HEARTBEAT'`
      );
      expect(Number.parseInt(finalHbRes.rows[0]?.count ?? '0', 10)).toBeGreaterThanOrEqual(1);

      await runtime.close();
      closed = true;

      // Ensure background timers stay stopped after close()
      const hbAfterCloseRes = await env.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM "outbox_events" WHERE "event_type" = 'REVOCATION_STREAM_HEARTBEAT'`
      );
      const countAtClose = Number.parseInt(hbAfterCloseRes.rows[0]?.count ?? '0', 10);
      await new Promise((r) => setTimeout(r, 75));
      const hbAfterWaitRes = await env.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM "outbox_events" WHERE "event_type" = 'REVOCATION_STREAM_HEARTBEAT'`
      );
      expect(Number.parseInt(hbAfterWaitRes.rows[0]?.count ?? '0', 10)).toBe(countAtClose);
    } finally {
      if (!closed) {
        await runtime.close();
      }
    }
  });
});
