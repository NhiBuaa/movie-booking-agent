import {
  startIsolatedPasswordRecoveryStack,
  type StartedTestcontainersStack,
} from '@platform/test-harness';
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
import { seedIsolatedBookingDatabase } from './booking.ts';

export interface CoreReplicaNode {
  instanceId: string;
  config: CinemaCoreConfig;
  cacheTracker: InMemoryInstanceCacheTracker;
  consumer: IdentityRevocationConsumer;
  syncWorker: RevocationSyncWorker;
  guard: SessionFreshnessGuard;
}

export interface TopologyMeasurementRecord {
  runId: string;
  measurementKind: string;
  identityCommittedAtMs: number;
  coreObservedAtMs: number;
  elapsedMs: number;
  replicaId: string;
}

export interface AttachedBookingHandlers {
  handleCreateOrder?: (input: unknown) => Promise<unknown>;
  handleReviseOrder?: (input: unknown) => Promise<unknown>;
  handleReleaseOrder?: (input: unknown) => Promise<unknown>;
  handleReadOrder?: (input: unknown) => Promise<unknown>;
}

/**
 * Isolated topology harness for T013/T014/T051/T052 combining Identity node:http,
 * PostgreSQL (0004 + 0005), Redis, multi-replica revocation projection/workers/guards,
 * test-controlled sync barriers, DB clock skew inspection, and handler/probe seams.
 */
export class BookingRevocationTopology {
  readonly runId: string;
  readonly stack: StartedTestcontainersStack;
  readonly identityRuntime: StartedIdentityRuntime;
  readonly replicas: ReadonlyMap<string, CoreReplicaNode>;
  readonly coreAssertionSecret: string;
  readonly coreServiceKey: string;
  attachedHandlers: AttachedBookingHandlers = {};

  private constructor(options: {
    runId: string;
    stack: StartedTestcontainersStack;
    identityRuntime: StartedIdentityRuntime;
    replicas: Map<string, CoreReplicaNode>;
    coreAssertionSecret: string;
    coreServiceKey: string;
  }) {
    this.runId = options.runId;
    this.stack = options.stack;
    this.identityRuntime = options.identityRuntime;
    this.replicas = options.replicas;
    this.coreAssertionSecret = options.coreAssertionSecret;
    this.coreServiceKey = options.coreServiceKey;
  }

  static async start(options: {
    replicaIds?: readonly string[];
    withKafkaDebezium?: boolean;
    runId?: string;
    tls?: { certFile: string; keyFile: string };
    trustedWebOrigin?: string;
  } = {}): Promise<BookingRevocationTopology> {
    const runId = options.runId ?? `topo-run-${generateUUIDv7()}`;
    const replicaIds =
      options.replicaIds && options.replicaIds.length > 0
        ? [...options.replicaIds]
        : ['core-replica-1', 'core-replica-2'];
    const coreAssertionSecret = 'test_core_assertion_signing_secret_32_chars_ok';
    const coreServiceKey = 'test_core_service_key_min_24_chars';

    const stack = await startIsolatedPasswordRecoveryStack({
      withNotificationDb: false,
      withCinemaCoreDb: true,
      withKafkaDebezium: options.withKafkaDebezium ?? false,
    });
    await runIdentityMigrations(stack.identityPg.databaseUrl);
    await runCinemaCoreMigrations(stack.cinemaCorePg.databaseUrl);
    await seedIsolatedBookingDatabase(stack.cinemaCorePg.pool, { seedVouchers: true });

    const identityRuntime = await startConfiguredIdentityRuntime({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_BASE_URL: options.tls ? 'https://127.0.0.1:0' : 'http://127.0.0.1:0',
      IDENTITY_BIND_HOST: '127.0.0.1',
      IDENTITY_PORT: '0',
      IDENTITY_TLS_CERT_FILE: options.tls?.certFile ?? '',
      IDENTITY_TLS_KEY_FILE: options.tls?.keyFile ?? '',
      IDENTITY_TLS_CA_FILE: options.tls?.certFile ?? '',
      IDENTITY_DATABASE_URL: stack.identityPg.databaseUrl,
      IDENTITY_REDIS_URL: stack.redisUrl,
      BETTER_AUTH_SECRET: 'test_better_auth_secret_at_least_32_characters_ok',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test_rate_limit_hmac_secret_32_characters_ok',
      IDENTITY_TRUSTED_WEB_ORIGINS: options.trustedWebOrigin ?? 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_PROXY_CIDRS: '127.0.0.0/8,::1/128',
      PASSWORD_RECOVERY_OTP_HMAC_KEYS: 'otp-k1:test_otp_hmac_secret_v1_at_least_32_chars_ok',
      PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: 'otp-k1',
      CLAIM_CHECK_ENCRYPTION_KEYS: 'cc-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      CLAIM_CHECK_ACTIVE_KEY_VERSION: 'cc-v1',
      IDENTITY_EMAIL_HMAC_KEY: 'test_email_hmac_secret_at_least_32_characters_ok',
      IDENTITY_GRANT_HMAC_KEY: 'test_grant_hmac_secret_at_least_32_characters_ok',
      EDGE_PROXY_HMAC_SECRET: 'test_edge_proxy_hmac_secret_at_least_32_chars_ok',
      INTERNAL_SERVICE_KEYS: `web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars,cinema-core:${coreServiceKey}`,
      INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
      IDENTITY_REQUIRE_MTLS: 'false',
      CORE_ASSERTION_SIGNING_SECRET: coreAssertionSecret,
      ARGON2_PARALLELISM: '1',
    });

    const cacheTracker = new InMemoryInstanceCacheTracker();
    const replicas = new Map<string, CoreReplicaNode>();
    for (const instanceId of replicaIds) {
      const config = loadCinemaCoreConfig({
        NODE_ENV: 'test',
        CINEMA_CORE_DATABASE_URL: stack.cinemaCorePg.databaseUrl,
        CINEMA_CORE_REDIS_URL: stack.redisUrl,
        IDENTITY_INTERNAL_BASE_URL: identityRuntime.baseUrl,
        CINEMA_CORE_INTERNAL_SERVICE_KEY: coreServiceKey,
        CORE_ASSERTION_SIGNING_SECRET: coreAssertionSecret,
        CORE_INSTANCE_ID: instanceId,
        CORE_EXPECTED_INSTANCE_COUNT: String(replicaIds.length),
      });

      const ackClient = createHttpRevocationAckClient(config);
      const syncWorker = new RevocationSyncWorker({
        pool: stack.cinemaCorePg.pool,
        config,
        internalClient: createHttpRevocationInternalClient(config),
        ackClient,
        instanceCache: cacheTracker,
      });
      const consumer = new IdentityRevocationConsumer({
        pool: stack.cinemaCorePg.pool,
        config,
        ackClient,
        instanceCache: cacheTracker,
        getPendingReseedFlag: () => syncWorker.hasPendingReseedAfter410,
        getStartupSyncedFlag: () => syncWorker.isStartupSynced,
      });
      const guard = new SessionFreshnessGuard({
        pool: stack.cinemaCorePg.pool,
        config,
        authorizeClient: createHttpIdentityAuthorizeClient(config),
        isStartupSynced: () => syncWorker.isStartupSynced,
      });

      replicas.set(instanceId, {
        instanceId,
        config,
        cacheTracker,
        consumer,
        syncWorker,
        guard,
      });
    }

    return new BookingRevocationTopology({
      runId,
      stack,
      identityRuntime,
      replicas,
      coreAssertionSecret,
      coreServiceKey,
    });
  }

  getReplica(instanceId = 'core-replica-1'): CoreReplicaNode {
    const node = this.replicas.get(instanceId);
    if (!node) {
      throw new Error(`Unknown Core replica "${instanceId}".`);
    }
    return node;
  }

  attachHandlers(handlers: AttachedBookingHandlers): void {
    this.attachedHandlers = handlers;
  }

  async resetState(): Promise<void> {
    await this.stack.identityPg.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, sessions, accounts, users RESTART IDENTITY CASCADE`
    );
    await this.stack.identityPg.pool.query(
      `UPDATE identity_revocation_watermarks SET last_seq = 0, earliest_retained_seq = 1 WHERE scope = 'SESSION_REVOCATION'`
    );
    await this.stack.identityPg.pool.query(
      `UPDATE identity_revocation_consumer_checkpoints SET last_acked_contiguous_seq = 0, status = 'ACTIVE' WHERE consumer_id = 'cinema-core-revocation-projection'`
    );
    await this.stack.cinemaCorePg.pool.query(
      `TRUNCATE TABLE
         booking_diagnostics_events,
         booking_audit_events,
         booking_outbox_events,
         booking_confirmation_bindings,
         booking_idempotency_records,
         booking_order_purchase_operations,
         booking_order_voucher_reservations,
         booking_order_discounts,
         booking_order_line_seats,
         booking_order_priced_lines,
         booking_order_revisions,
         booking_orders,
         booking_showtime_seat_allocations,
         booking_seat_hold_items,
         booking_seat_holds,
         booking_quotes,
         core_identity_session_revocations,
         core_identity_revocations,
         core_applied_revocation_seqs
       RESTART IDENTITY CASCADE`
    );
    await this.stack.cinemaCorePg.pool.query(
      `UPDATE core_revocation_sync_state
       SET last_applied_source_seq = 0,
           last_acked_to_identity_seq = 0,
           target_source_watermark = 0,
           last_stream_heartbeat_at = '1970-01-01T00:00:00Z'::timestamptz,
           sync_health = 'DEGRADED_SYNCING'
       WHERE singleton_id = 1`
    );
    await this.stack.redis.flushdb();
  }

  async seedVerifiedCustomerWithSessions(sessionCount = 2): Promise<{
    userId: string;
    sessionIds: string[];
    signAssertion: (sid: string, epoch?: number) => string;
  }> {
    const userId = generateUUIDv7();
    const sessionIds: string[] = [];
    await this.stack.identityPg.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
       VALUES ($1::uuid, 'Topology User', $2, true, 'ACTIVE', 1)`,
      [userId, `topo-${userId}@example.com`]
    );
    await this.stack.identityPg.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), userId, await hashNewCustomerPassword('StrongPassword2026!')]
    );

    for (let i = 0; i < sessionCount; i += 1) {
      const sid = generateUUIDv7();
      sessionIds.push(sid);
      await this.stack.identityPg.pool.query(
        `INSERT INTO sessions (id, user_id, token, mode, expires_at, last_activity_at, idle_expires_at, absolute_expires_at)
         VALUES ($1::uuid, $2::uuid, $3::text, 'STANDARD', now() + interval '1 hour', now(), now() + interval '30 minutes', now() + interval '12 hours')`,
        [sid, userId, `tok_${i}_${generateUUIDv7()}`]
      );
    }

    const secret = this.coreAssertionSecret;
    return {
      userId,
      sessionIds,
      signAssertion: (sid: string, epoch = 1) => {
        const nowSec = Math.floor(Date.now() / 1000);
        return signCoreAssertionJwt(
          {
            iss: 'https://identity.internal',
            aud: 'cinema-core',
            claimVersion: 1,
            sub: userId,
            sid,
            sessionEpoch: epoch,
            accountStatus: 'ACTIVE',
            emailVerified: true,
            iat: nowSec,
            exp: nowSec + 90,
          },
          secret
        );
      },
    };
  }

  async emitHeartbeatAndSyncAll(): Promise<void> {
    const hb = await emitRevocationStreamHeartbeat(this.stack.identityPg.pool);
    const heartbeatId = generateUUIDv7();
    for (const replica of this.replicas.values()) {
      await replica.consumer.handleKafkaMessage({
        eventId: hb.eventId,
        eventType: 'REVOCATION_STREAM_HEARTBEAT',
        eventVersion: 'v1',
        data: {
          heartbeatId,
          sourceEmittedAt: hb.sourceEmittedAt,
          latestRevocationSeq: hb.latestRevocationSeq,
          earliestRetainedSeq: hb.earliestRetainedSeq,
        },
      });
    }
    for (const replica of this.replicas.values()) {
      await replica.syncWorker.syncCycle();
    }
  }

  async revokeSessionViaCdc(options: {
    userId: string;
    sessionId: string;
    reason?: 'LOGOUT_CURRENT' | 'IDLE_EXPIRED' | 'ADMIN_REVOKED';
  }): Promise<{ revocationSeq: number }> {
    const wmRes = await this.stack.identityPg.pool.query<{ last_seq: string }>(
      `UPDATE identity_revocation_watermarks
       SET last_seq = last_seq + 1
       WHERE scope = 'SESSION_REVOCATION'
       RETURNING last_seq::text`
    );
    const revocationSeq = Number(wmRes.rows[0]!.last_seq);
    const nowIso = new Date().toISOString();
    const retainIso = new Date(Date.now() + 86_400_000).toISOString();
    for (const replica of this.replicas.values()) {
      await replica.consumer.handleKafkaMessage({
        eventId: generateUUIDv7(),
        eventType: 'SESSION_SID_REVOKED',
        eventVersion: 'v1',
        timestamp: nowIso,
        data: {
          userId: options.userId,
          sessionId: options.sessionId,
          reason: options.reason ?? 'LOGOUT_CURRENT',
          revocationSeq,
          sourceRecordedAt: nowIso,
          retainUntil: retainIso,
        },
      });
    }
    return { revocationSeq };
  }

  async readDbClockSkew(): Promise<{
    identityNowMs: number;
    coreNowMs: number;
    skewMs: number;
  }> {
    const [idRes, coreRes] = await Promise.all([
      this.stack.identityPg.pool.query<{ now_ms: string }>(
        `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text AS now_ms`
      ),
      this.stack.cinemaCorePg.pool.query<{ now_ms: string }>(
        `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text AS now_ms`
      ),
    ]);
    const identityNowMs = Number(idRes.rows[0]!.now_ms);
    const coreNowMs = Number(coreRes.rows[0]!.now_ms);
    return {
      identityNowMs,
      coreNowMs,
      skewMs: Math.abs(coreNowMs - identityNowMs),
    };
  }

  async stop(): Promise<void> {
    for (const replica of this.replicas.values()) {
      replica.syncWorker.stop();
    }
    await this.identityRuntime.close();
    await this.stack.cleanup();
  }
}
