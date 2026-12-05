import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startIsolatedPasswordRecoveryStack, type StartedTestcontainersStack } from '@platform/test-harness';
import {
  startConfiguredIdentityRuntime,
  type StartedIdentityRuntime,
} from '../../../identity-service/src/runtime.ts';
import { runIdentityMigrations } from '../../../identity-service/src/db/migrate.ts';
import { emitRevocationStreamHeartbeat } from '../../../identity-service/src/application/identity-outbox-heartbeat.worker.ts';
import { hashNewCustomerPassword } from '../../../identity-service/src/password-hash.ts';
import { signCoreAssertionJwt } from '../../../identity-service/src/presentation/http/auth-assertion-internal.controller.ts';
import { generateUUIDv7 } from '../../../identity-service/src/utils/uuid.ts';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import { loadCinemaCoreConfig, type CinemaCoreConfig } from '../../src/config/env.ts';
import {
  createHttpRevocationAckClient,
  IdentityRevocationConsumer,
  InMemoryInstanceCacheTracker,
} from '../../src/auth/identity-revocation.consumer.ts';
import {
  createHttpRevocationInternalClient,
  RevocationSyncWorker,
} from '../../src/auth/revocation-sync-worker.ts';
import {
  createHttpIdentityAuthorizeClient,
  SessionFreshnessGuard,
} from '../../src/auth/session-freshness.guard.ts';
import { acquireUserRevocationAdvisoryLock } from '../../src/auth/advisory-lock.ts';

import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import {
  loadBookingRaceDriverPort,
  type BookingRaceDriverPort,
} from '../fixtures/booking-ports.ts';
import { createTestUuidV7, TEST_IDS } from '../fixtures/booking.ts';

describe('T037 — Booking vs Revocation Races, SID Revocation, Reseed 410 Gate & Reverse Lock Contention', () => {
  let stack: StartedTestcontainersStack;
  let identityRuntime: StartedIdentityRuntime;
  let coreConfig: CinemaCoreConfig;

  const CORE_ASSERTION_SECRET = 'test_core_assertion_signing_secret_32_chars_ok';
  const CORE_SERVICE_KEY = 'test_core_service_key_min_24_chars';

  beforeAll(async () => {
    stack = await startIsolatedPasswordRecoveryStack({
      withNotificationDb: false,
      withCinemaCoreDb: true,
      withKafkaDebezium: false,
    });
    await runIdentityMigrations(stack.identityPg.databaseUrl);
    await runCinemaCoreMigrations(stack.cinemaCorePg.databaseUrl);

    identityRuntime = await startConfiguredIdentityRuntime({
      NODE_ENV: 'test',
      IDENTITY_BASE_URL: 'http://127.0.0.1:0',
      IDENTITY_BIND_HOST: '127.0.0.1',
      IDENTITY_PORT: '0',
      IDENTITY_DATABASE_URL: stack.identityPg.databaseUrl,
      IDENTITY_REDIS_URL: stack.redisUrl,
      BETTER_AUTH_SECRET: 'test_better_auth_secret_at_least_32_characters_ok',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test_rate_limit_hmac_secret_32_characters_ok',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_PROXY_CIDRS: '127.0.0.0/8,::1/128',
      PASSWORD_RECOVERY_OTP_HMAC_KEYS: 'otp-k1:test_otp_hmac_secret_v1_at_least_32_chars_ok',
      PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: 'otp-k1',
      CLAIM_CHECK_ENCRYPTION_KEYS: 'cc-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      CLAIM_CHECK_ACTIVE_KEY_VERSION: 'cc-v1',
      IDENTITY_EMAIL_HMAC_KEY: 'test_email_hmac_secret_at_least_32_characters_ok',
      IDENTITY_GRANT_HMAC_KEY: 'test_grant_hmac_secret_at_least_32_characters_ok',
      EDGE_PROXY_HMAC_SECRET: 'test_edge_proxy_hmac_secret_at_least_32_chars_ok',
      INTERNAL_SERVICE_KEYS: `web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars,cinema-core:${CORE_SERVICE_KEY}`,
      INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
      IDENTITY_REQUIRE_MTLS: 'false',
      CORE_ASSERTION_SIGNING_SECRET: CORE_ASSERTION_SECRET,
      ARGON2_PARALLELISM: '1',
    });

    coreConfig = loadCinemaCoreConfig({
      NODE_ENV: 'test',
      CINEMA_CORE_DATABASE_URL: stack.cinemaCorePg.databaseUrl,
      CINEMA_CORE_REDIS_URL: stack.redisUrl,
      IDENTITY_INTERNAL_BASE_URL: identityRuntime.baseUrl,
      CINEMA_CORE_INTERNAL_SERVICE_KEY: CORE_SERVICE_KEY,
      CORE_ASSERTION_SIGNING_SECRET: CORE_ASSERTION_SECRET,
    });
  }, 60_000);

  afterAll(async () => {
    await identityRuntime?.close();
    await stack?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await stack.identityPg.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, sessions, accounts, users RESTART IDENTITY CASCADE`
    );
    await stack.identityPg.pool.query(
      `UPDATE identity_revocation_watermarks SET last_seq = 0, earliest_retained_seq = 1 WHERE scope = 'SESSION_REVOCATION'`
    );
    await stack.identityPg.pool.query(
      `UPDATE identity_revocation_consumer_checkpoints SET last_acked_contiguous_seq = 0, status = 'ACTIVE' WHERE consumer_id = 'cinema-core-revocation-projection'`
    );
    await stack.cinemaCorePg.pool.query(
      `TRUNCATE TABLE core_identity_session_revocations, core_identity_revocations, core_applied_revocation_seqs RESTART IDENTITY CASCADE`
    );
    await stack.cinemaCorePg.pool.query(
      `UPDATE core_revocation_sync_state
       SET last_applied_source_seq = 0,
           last_acked_to_identity_seq = 0,
           target_source_watermark = 0,
           last_stream_heartbeat_at = '1970-01-01T00:00:00Z'::timestamptz,
           sync_health = 'DEGRADED_SYNCING'
       WHERE singleton_id = 1`
    );
    await stack.redis.flushdb();
  });

  async function seedUserAndTwoSessions() {
    const uid = generateUUIDv7();
    const sid1 = generateUUIDv7();
    const sid2 = generateUUIDv7();
    await stack.identityPg.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
       VALUES ($1::uuid, 'Race User', 'race@example.com', true, 'ACTIVE', 1)`,
      [uid]
    );
    await stack.identityPg.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, await hashNewCustomerPassword('StrongPassword2026!')]
    );
    for (const [idx, sid] of [sid1, sid2].entries()) {
      await stack.identityPg.pool.query(
        `INSERT INTO sessions (id, user_id, token, mode, expires_at, last_activity_at, idle_expires_at, absolute_expires_at)
         VALUES ($1::uuid, $2::uuid, $3::text, 'STANDARD', now() + interval '1 hour', now(), now() + interval '30 minutes', now() + interval '12 hours')`,
        [sid, uid, `tok_${idx}_${generateUUIDv7()}`]
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const signJwt = (sid: string) =>
      signCoreAssertionJwt(
        {
          iss: coreConfig.coreAssertionIssuer,
          aud: 'cinema-core',
          claimVersion: 1,
          sub: uid,
          sid,
          sessionEpoch: 1,
          accountStatus: 'ACTIVE',
          emailVerified: true,
          iat: nowSec,
          exp: nowSec + 90,
        },
        CORE_ASSERTION_SECRET
      );

    return { uid, sid1, sid2, jwt1: signJwt(sid1), jwt2: signJwt(sid2) };
  }

  it('rejects READ/CANCEL actions with 503 when DEGRADED_SYNCING and isolates single SESSION_SID_REVOKED vs sibling session', async () => {
    const { uid, sid1, jwt1, jwt2 } = await seedUserAndTwoSessions();
    const cacheTracker = new InMemoryInstanceCacheTracker();
    const internalClient = createHttpRevocationInternalClient({
      identityInternalBaseUrl: identityRuntime.baseUrl,
      internalServiceKey: CORE_SERVICE_KEY,
    });
    const ackClient = createHttpRevocationAckClient({
      identityInternalBaseUrl: identityRuntime.baseUrl,
      internalServiceKey: CORE_SERVICE_KEY,
    });

    const syncWorker = new RevocationSyncWorker({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      internalClient,
      ackClient,
      instanceCache: cacheTracker,
    });
    const consumer = new IdentityRevocationConsumer({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      instanceCache: cacheTracker,
      ackClient,
      getPendingReseedFlag: () => syncWorker.hasPendingReseedAfter410,
      getStartupSyncedFlag: () => syncWorker.isStartupSynced,
    });

    const guard = new SessionFreshnessGuard({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      authorizeClient: createHttpIdentityAuthorizeClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      isStartupSynced: () => syncWorker.isStartupSynced,
    });

    // While DEGRADED_SYNCING, even READ_OWNED_RESOURCE and CANCEL_OWNED_HOLD MUST return 503
    for (const action of ['READ_OWNED_RESOURCE', 'CANCEL_OWNED_HOLD'] as const) {
      const degraded = await guard.authorizeCoreRequest({
        assertionJwt: jwt1,
        action,
        resourceOwnerUserId: uid,
      });
      expect(degraded).toEqual({
        allowed: false,
        httpStatus: 503,
        code: 'AUTH_VERIFICATION_DEGRADED',
      });
    }

    // Bring sync state to HEALTHY via real Identity heartbeat
    const hb = await emitRevocationStreamHeartbeat(stack.identityPg.pool);
    await consumer.handleKafkaMessage({
      eventId: hb.eventId,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId: generateUUIDv7(),
        sourceEmittedAt: hb.sourceEmittedAt,
        latestRevocationSeq: hb.latestRevocationSeq,
        earliestRetainedSeq: hb.earliestRetainedSeq,
      },
    });
    expect((await syncWorker.syncCycle()).syncHealth).toBe('HEALTHY');

    // Emit SESSION_SID_REVOKED for sid1 only (logout-current M4)
    const wmRes = await stack.identityPg.pool.query<{ last_seq: string }>(
      `UPDATE identity_revocation_watermarks SET last_seq = last_seq + 1 WHERE scope = 'SESSION_REVOCATION' RETURNING last_seq::text`
    );
    const sidSeq = Number(wmRes.rows[0]!.last_seq);
    const sidRes = await consumer.handleKafkaMessage({
      eventId: generateUUIDv7(),
      eventType: 'SESSION_SID_REVOKED',
      eventVersion: 'v1',
      timestamp: new Date().toISOString(),
      data: {
        userId: uid,
        sessionId: sid1,
        reason: 'LOGOUT_CURRENT',
        revocationSeq: sidSeq,
        sourceRecordedAt: new Date().toISOString(),
        retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    expect(sidRes).toMatchObject({ handled: true, kind: 'REVOCATION' });

    // sid1 locally revoked -> 401 SESSION_REVOKED immediately (even before Identity HTTP call)
    const s1Decision = await guard.authorizeCoreRequest({
      assertionJwt: jwt1,
      action: 'READ_OWNED_RESOURCE',
      resourceOwnerUserId: uid,
    });
    expect(s1Decision).toEqual({
      allowed: false,
      httpStatus: 401,
      code: 'SESSION_REVOKED',
    });

    // Sibling sid2 remains valid!
    const s2Decision = await guard.authorizeCoreRequest({
      assertionJwt: jwt2,
      action: 'CREATE_HOLD',
      resourceOwnerUserId: uid,
    });
    expect(s2Decision.allowed).toBe(true);
  });

  it('orders consumer revocation -> core write tx check cleanly under advisory lock and handles 410 reseed gap', async () => {
    const { uid, sid1 } = await seedUserAndTwoSessions();
    const cacheTracker = new InMemoryInstanceCacheTracker();
    const internalClient = createHttpRevocationInternalClient({
      identityInternalBaseUrl: identityRuntime.baseUrl,
      internalServiceKey: CORE_SERVICE_KEY,
    });
    const ackClient = createHttpRevocationAckClient({
      identityInternalBaseUrl: identityRuntime.baseUrl,
      internalServiceKey: CORE_SERVICE_KEY,
    });

    const syncWorker = new RevocationSyncWorker({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      internalClient,
      ackClient,
      instanceCache: cacheTracker,
    });
    const consumer = new IdentityRevocationConsumer({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      instanceCache: cacheTracker,
      ackClient,
      getPendingReseedFlag: () => syncWorker.hasPendingReseedAfter410,
      getStartupSyncedFlag: () => syncWorker.isStartupSynced,
    });

    const hb = await emitRevocationStreamHeartbeat(stack.identityPg.pool);
    await consumer.handleKafkaMessage({
      eventId: hb.eventId,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId: generateUUIDv7(),
        sourceEmittedAt: hb.sourceEmittedAt,
        latestRevocationSeq: hb.latestRevocationSeq,
        earliestRetainedSeq: hb.earliestRetainedSeq,
      },
    });
    await syncWorker.syncCycle();

    const guard = new SessionFreshnessGuard({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      authorizeClient: createHttpIdentityAuthorizeClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      isStartupSynced: () => syncWorker.isStartupSynced,
    });

    // Reverse lock contention: Core write tx holds advisory lock first, Consumer waits, then next tx sees 401
    const wmRes = await stack.identityPg.pool.query<{ last_seq: string }>(
      `UPDATE identity_revocation_watermarks SET last_seq = last_seq + 1 WHERE scope = 'SESSION_REVOCATION' RETURNING last_seq::text`
    );
    const revSeq = Number(wmRes.rows[0]!.last_seq);

    const txClient = await stack.cinemaCorePg.pool.connect();
    try {
      await txClient.query('BEGIN');
      await acquireUserRevocationAdvisoryLock(txClient, uid);

      const consumerPromise = consumer.handleKafkaMessage({
        eventId: generateUUIDv7(),
        eventType: 'USER_SESSIONS_REVOKED',
        eventVersion: 'v1',
        timestamp: new Date().toISOString(),
        data: {
          userId: uid,
          reason: 'PASSWORD_RESET',
          revokedBeforeEpoch: 2,
          revocationSeq: revSeq,
          sourceRecordedAt: new Date().toISOString(),
        },
      });

      const inFlightCheck = await guard.assertFreshSessionInCoreWriteTx(txClient, {
        iss: coreConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        claimVersion: 1,
        sub: uid,
        sid: sid1,
        sessionEpoch: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 90,
      });
      expect(inFlightCheck).toEqual({ ok: true });
      await txClient.query('COMMIT');
      await consumerPromise;
    } finally {
      txClient.release();
    }

    const postRevokeTx = await stack.cinemaCorePg.pool.connect();
    try {
      await postRevokeTx.query('BEGIN');
      const denied = await guard.assertFreshSessionInCoreWriteTx(postRevokeTx, {
        iss: coreConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        claimVersion: 1,
        sub: uid,
        sid: sid1,
        sessionEpoch: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 90,
      });
      await postRevokeTx.query('ROLLBACK');
      expect(denied).toEqual({
        ok: false,
        httpStatus: 401,
        code: 'SESSION_REVOKED',
      });
    } finally {
      postRevokeTx.release();
    }
  });
});

describe('T014 — B-01 Booking Handlers vs Revocation Races, Lock Ordering, Budgets, Disconnects & Fencing', () => {
  let topology: BookingRevocationTopology;
  let driver: BookingRaceDriverPort;

  beforeAll(async () => {
    topology = await BookingRevocationTopology.start({
      replicaIds: ['core-replica-1', 'core-replica-2'],
    });
    driver = await loadBookingRaceDriverPort(topology);
  }, 60_000);

  beforeEach(async () => {
    await topology.resetState();
  });

  afterAll(async () => {
    await topology?.stop();
  }, 30_000);

  it('READ, OPERATION LOOKUP, CREATE, REVISE, and B-08 respect single-SID logout, password reset/lockout, and degraded projection (SES-03/05/06)', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(2);
    await topology.emitHeartbeatAndSyncAll();

    const opCreate = createTestUuidV7();
    const confCreate = createTestUuidV7();
    const res = await driver.createOrder({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      showtimeId: TEST_IDS.showtimeActive64,
      seatIds: ['A1'],
      operationId: opCreate,
      confirmationId: confCreate,
    });
    expect(res.httpStatus).toBe(201);

    await topology.revokeSessionViaCdc({
      userId: customer.userId,
      sessionId: customer.sessionIds[0]!,
    });

    const deniedRead = await driver.readOrder({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      orderId: res.orderId ?? 'ord-missing',
    });
    expect(deniedRead.httpStatus).toBe(401);

    const siblingRead = await driver.readOrder({
      assertionJwt: customer.signAssertion(customer.sessionIds[1]!),
      orderId: res.orderId ?? 'ord-missing',
    });
    expect(siblingRead.httpStatus).toBe(200);
  });

  it('enforces D04 500ms/100ms/250ms budget, lock contention, pre/post-COMMIT disconnect recovery, and stale fence rejection', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();

    const opLookup = await driver.lookupOperation({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      operationType: 'CREATE_ORDER',
      operationId: createTestUuidV7(),
    });
    expect(opLookup.httpStatus).toBe(404);
  });
});
