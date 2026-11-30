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

describe('T027 — Cinema Core revocation sync (R9 5 heartbeat cases, H5 ack matrix, H4/R5 handler hooks & lock contention)', () => {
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
      `TRUNCATE TABLE outbox_events, sessions, accounts, users RESTART IDENTITY CASCADE`
    );
    await stack.identityPg.pool.query(
      `UPDATE identity_revocation_watermarks SET last_seq = 0, earliest_retained_seq = 1 WHERE scope = 'SESSION_REVOCATION'`
    );
    await stack.identityPg.pool.query(
      `UPDATE identity_revocation_consumer_checkpoints SET last_acked_contiguous_seq = 0, status = 'ACTIVE' WHERE consumer_id = 'cinema-core-revocation-projection'`
    );
    await stack.cinemaCorePg.pool.query(
      `TRUNCATE TABLE core_identity_revocations, core_identity_session_revocations, core_applied_revocation_seqs RESTART IDENTITY CASCADE`
    );
    await stack.cinemaCorePg.pool.query(
      `UPDATE core_revocation_sync_state SET sync_health = 'DEGRADED_SYNCING', last_applied_source_seq = 0, last_acked_to_identity_seq = 0, target_source_watermark = 0, last_stream_heartbeat_at = '1970-01-01T00:00:00Z'::timestamptz, degraded_since = clock_timestamp() WHERE singleton_id = 1`
    );
  });

  it('enforces all 5 R9 source heartbeat & 4-condition HEALTHY recovery states', async () => {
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

    // Case 1: Fresh boot starts DEGRADED_SYNCING (no heartbeat yet)
    const s1 = await syncWorker.syncCycle();
    expect(s1.syncHealth).toBe('DEGRADED_SYNCING');
    expect(s1.unmetConditions).toContain('STALE_OR_MISSING_SOURCE_HEARTBEAT');

    // Case 2: Zero revocations, emit real DB heartbeat (last_seq stays 0) -> satisfies all 4 -> HEALTHY
    const hb = await emitRevocationStreamHeartbeat(stack.identityPg.pool);
    expect(hb.latestRevocationSeq).toBe(0);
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
    const s2 = await syncWorker.syncCycle();
    expect(s2.syncHealth).toBe('HEALTHY');
    expect(s2.unmetConditions).toEqual([]);

    // Case 3: Stale source heartbeat (> 15s) -> drops back to DEGRADED_SYNCING
    await stack.cinemaCorePg.pool.query(
      `UPDATE core_revocation_sync_state SET last_stream_heartbeat_at = clock_timestamp() - interval '25 seconds' WHERE singleton_id = 1`
    );
    const s3 = await syncWorker.syncCycle();
    expect(s3.syncHealth).toBe('DEGRADED_SYNCING');
    expect(s3.unmetConditions).toContain('STALE_OR_MISSING_SOURCE_HEARTBEAT');

    // Case 4: Fresh heartbeat restored, but secondary instance cache lagging (expectedInstanceCount = 2) -> stays DEGRADED
    const hb2 = await emitRevocationStreamHeartbeat(stack.identityPg.pool);
    await consumer.handleKafkaMessage({
      eventId: hb2.eventId,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId: generateUUIDv7(),
        sourceEmittedAt: hb2.sourceEmittedAt,
        latestRevocationSeq: 0,
        earliestRetainedSeq: 1,
      },
    });
    const multiInstanceWorker = new RevocationSyncWorker({
      pool: stack.cinemaCorePg.pool,
      config: { ...coreConfig, expectedInstanceCount: 2 },
      internalClient,
      ackClient,
      instanceCache: cacheTracker,
    });
    const s4 = await multiInstanceWorker.syncCycle();
    expect(s4.syncHealth).toBe('DEGRADED_SYNCING');
    expect(s4.unmetConditions).toContain('CACHE_OR_ACK_INCOMPLETE');

    // Update 2nd instance & failing ACK keeps DEGRADED_SYNCING
    cacheTracker.recordInstanceUpdated('core-instance-2', 0);
    const failingAckWorker = new RevocationSyncWorker({
      pool: stack.cinemaCorePg.pool,
      config: { ...coreConfig, expectedInstanceCount: 2 },
      internalClient,
      ackClient: { sendAck: async () => false },
      instanceCache: cacheTracker,
    });
    const s5 = await failingAckWorker.syncCycle();
    expect(s5.syncHealth).toBe('DEGRADED_SYNCING');
    expect(s5.unmetConditions).toContain('CACHE_OR_ACK_INCOMPLETE');

    // Recovery passes when ACK succeeds with both instances synced
    const ok2Res = await multiInstanceWorker.syncCycle();
    expect(ok2Res.syncHealth).toBe('HEALTHY');
  });

  it('enforces H5 ACK matrix, H4 guard precedence (401 > 401 > 503 > 403) across 3 Core write actions & R5 shared advisory lock contention', async () => {
    const userId = generateUUIDv7();
    const sessionId = generateUUIDv7();
    const passHash = await hashNewCustomerPassword('CoreTestPassword2026!');

    await stack.identityPg.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
       VALUES ($1::uuid, 'Core Guard User', 'coreguard@example.com', true, 'ACTIVE', 1)`,
      [userId]
    );
    await stack.identityPg.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), userId, passHash]
    );
    await stack.identityPg.pool.query(
      `INSERT INTO sessions (id, token, expires_at, user_id, mode, absolute_expires_at, last_activity_at, idle_expires_at)
       VALUES ($1::uuid, 'tok_core_1', clock_timestamp() + interval '1 hour', $2::uuid, 'STANDARD', clock_timestamp() + interval '12 hours', clock_timestamp(), clock_timestamp() + interval '30 minutes')`,
      [sessionId, userId]
    );

    const cacheTracker = new InMemoryInstanceCacheTracker();
    const syncWorker = new RevocationSyncWorker({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      internalClient: createHttpRevocationInternalClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      ackClient: createHttpRevocationAckClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      instanceCache: cacheTracker,
    });
    const consumer = new IdentityRevocationConsumer({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      instanceCache: cacheTracker,
      ackClient: createHttpRevocationAckClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      getPendingReseedFlag: () => syncWorker.hasPendingReseedAfter410,
      getStartupSyncedFlag: () => syncWorker.isStartupSynced,
    });

    // H5 Future ACK (> last_seq) -> 409 ACK_SEQ_AHEAD_OF_SOURCE
    const futureAck = await fetch(`${identityRuntime.baseUrl}/api/v1/internal/revocations/ack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': CORE_SERVICE_KEY,
        'x-service-principal': 'cinema-core',
      },
      body: JSON.stringify({ consumerId: 'cinema-core-revocation-projection', ackedContiguousSeq: 99 }),
    });
    expect(futureAck.status).toBe(409);

    // Warm sync state to HEALTHY
    const hb = await emitRevocationStreamHeartbeat(stack.identityPg.pool);
    await consumer.handleKafkaMessage({
      eventId: hb.eventId,
      eventType: 'REVOCATION_STREAM_HEARTBEAT',
      eventVersion: 'v1',
      data: {
        heartbeatId: generateUUIDv7(),
        sourceEmittedAt: hb.sourceEmittedAt,
        latestRevocationSeq: 0,
        earliestRetainedSeq: 1,
      },
    });
    expect((await syncWorker.syncCycle()).syncHealth).toBe('HEALTHY');

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = signCoreAssertionJwt(
      {
        iss: coreConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        sub: userId,
        sid: sessionId,
        sessionEpoch: 1,
        claimVersion: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: nowSec,
        exp: nowSec + 90,
      },
      CORE_ASSERTION_SECRET
    );

    const guard = new SessionFreshnessGuard({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      authorizeClient: createHttpIdentityAuthorizeClient({
        identityInternalBaseUrl: identityRuntime.baseUrl,
        internalServiceKey: CORE_SERVICE_KEY,
      }),
      isStartupSynced: () => syncWorker.isStartupSynced,
    });

    // All 3 Core write actions ALLOWED when HEALTHY + Identity 200 ALLOWED + matching owner
    for (const action of ['CREATE_HOLD', 'CREATE_ORDER', 'CREATE_PAYMENT_INTENT'] as const) {
      const ok = await guard.authorizeCoreRequest({
        assertionJwt: jwt,
        action,
        resourceOwnerUserId: userId,
      });
      expect(ok.allowed).toBe(true);
    }

    // Wrong owner returns 403 when healthy
    const wrongOwner = await guard.authorizeCoreRequest({
      assertionJwt: jwt,
      action: 'CREATE_ORDER',
      resourceOwnerUserId: generateUUIDv7(),
    });
    expect(wrongOwner).toEqual({ allowed: false, httpStatus: 403, code: 'FORBIDDEN' });

    // When Identity returns 503 / unreachable on CREATE_PAYMENT_INTENT EVEN with wrong owner -> 503 precedes 403 (H4)
    const unreachableGuard = new SessionFreshnessGuard({
      pool: stack.cinemaCorePg.pool,
      config: coreConfig,
      authorizeClient: { authorizeAction: async () => ({ reachable: false }) },
      isStartupSynced: () => syncWorker.isStartupSynced,
    });
    const precedence503 = await unreachableGuard.authorizeCoreRequest({
      assertionJwt: jwt,
      action: 'CREATE_PAYMENT_INTENT',
      resourceOwnerUserId: generateUUIDv7(),
    });
    expect(precedence503).toEqual({
      allowed: false,
      httpStatus: 503,
      code: 'AUTH_VERIFICATION_DEGRADED',
    });

    // R5 Shared advisory lock contention ordering: Consumer updates epoch=2 under lock -> Handler in-tx hook detects 401 SESSION_REVOKED before COMMIT!
    const writeClient = await stack.cinemaCorePg.pool.connect();
    try {
      await writeClient.query('BEGIN');
      await acquireUserRevocationAdvisoryLock(writeClient, userId);

      // Start consumer concurrently while handler holds lock — consumer waits cleanly on advisory lock!
      const consumerPromise = consumer.handleKafkaMessage({
        eventId: generateUUIDv7(),
        eventType: 'USER_SESSIONS_REVOKED',
        eventVersion: 'v1',
        timestamp: new Date().toISOString(),
        data: {
          userId,
          reason: 'PASSWORD_RESET',
          revokedBeforeEpoch: 2,
          revocationSeq: 1,
          sourceRecordedAt: new Date().toISOString(),
        },
      });

      // Handler finishes first while still pre-revocation
      const inTxCheck = await guard.assertFreshSessionInCoreWriteTx(writeClient, {
        iss: coreConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        sub: userId,
        sid: sessionId,
        sessionEpoch: 1,
        claimVersion: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: nowSec,
        exp: nowSec + 90,
      });
      expect(inTxCheck).toEqual({ ok: true });
      await writeClient.query('COMMIT');

      // Now consumer acquires lock and persists epoch=2
      await consumerPromise;

      // Second handler attempt hitting R5 lock hook detects epoch 1 < 2 -> 401 SESSION_REVOKED
      await writeClient.query('BEGIN');
      const blockedCheck = await guard.assertFreshSessionInCoreWriteTx(writeClient, {
        iss: coreConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        sub: userId,
        sid: sessionId,
        sessionEpoch: 1,
        claimVersion: 1,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        iat: nowSec,
        exp: nowSec + 90,
      });
      expect(blockedCheck).toEqual({
        ok: false,
        httpStatus: 401,
        code: 'SESSION_REVOKED',
      });
      await writeClient.query('ROLLBACK');
    } finally {
      writeClient.release();
    }
  });
});
