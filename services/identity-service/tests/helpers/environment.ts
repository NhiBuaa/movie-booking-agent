import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import Redis from 'ioredis';
import pg from 'pg';
import { closePoolAndWait, trackPoolClients } from '../../src/db/client.ts';
import { runIdentityMigrations } from '../../src/db/migrate.ts';

export function assertSafeTestDatabaseUrl(databaseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid PostgreSQL URL.');
  }

  const dbName = parsed.pathname.replace(/^\/+/, '').toLowerCase();
  if (!dbName || (!dbName.includes('test') && !dbName.includes('ephemeral'))) {
    throw new Error(
      `Refusing to seed or reset database "${dbName}": database name must explicitly identify a test/ephemeral database.`
    );
  }
}

export interface IsolatedIdentityEnv {
  databaseUrl: string;
  redisUrl: string;
  pgContainer: StartedPostgreSqlContainer;
  redisContainer: StartedRedisContainer;
  pool: pg.Pool;
  redis: Redis;
  resetDb(): Promise<void>;
  snapshotDb(name?: string): Promise<void>;
  restoreDbSnapshot(name?: string): Promise<void>;
  cleanup(): Promise<void>;
}

export async function startIsolatedIdentityEnvironment(
  options: { migrate?: boolean } = {}
): Promise<IsolatedIdentityEnv> {
  const pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('identity_test')
    .withUsername('identity_test_user')
    .withPassword('identity_test_pass')
    .start();

  const redisContainer = await new RedisContainer('redis:7-alpine').start();

  const databaseUrl = pgContainer.getConnectionUri();
  const redisUrl = redisContainer.getConnectionUrl();
  assertSafeTestDatabaseUrl(databaseUrl);

  if (options.migrate !== false) {
    await runIdentityMigrations(databaseUrl);
  }

  let pool = trackPoolClients(new pg.Pool({ connectionString: databaseUrl, max: 10 }));
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });

  const envObj: IsolatedIdentityEnv = {
    databaseUrl,
    redisUrl,
    pgContainer,
    redisContainer,
    pool,
    redis,
    async resetDb() {
      assertSafeTestDatabaseUrl(databaseUrl);
      await envObj.pool.query(`
        DO $$
        DECLARE
          t text;
          tables text[] := ARRAY[
            'email_change_requests',
            'claim_check_delivery_turns',
            'claim_check_payloads',
            'email_change_recipient_locks',
            'email_change_recipient_intent_ledger',
            'email_change_user_quota_ledger',
            'email_verification_challenges',
            'email_verification_request_receipts',
            'password_recovery_verify_intakes',
            'password_recovery_intake_requests',
            'password_recovery_reset_grants',
            'password_recovery_claim_check_payloads',
            'password_recovery_audit_outbox_events',
            'two_factor_challenges',
            'two_factor_backup_codes',
            'two_factors',
            'outbox_events',
            'audit_outbox_events',
            'sessions',
            'accounts',
            'user_role_assignments',
            'verifications',
            'users'
          ];
        BEGIN
          FOREACH t IN ARRAY tables LOOP
            IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
              EXECUTE format('TRUNCATE TABLE public.%I RESTART IDENTITY CASCADE', t);
            END IF;
          END LOOP;
          IF to_regclass('public.identity_revocation_watermarks') IS NOT NULL THEN
            UPDATE "identity_revocation_watermarks"
               SET "last_seq" = 0, "earliest_retained_seq" = 1, "updated_at" = clock_timestamp()
             WHERE "scope" = 'SESSION_REVOCATION';
          END IF;
          IF to_regclass('public.identity_revocation_consumer_checkpoints') IS NOT NULL THEN
            UPDATE "identity_revocation_consumer_checkpoints"
               SET "status" = 'ACTIVE',
                   "last_acked_contiguous_seq" = 0,
                   "last_acked_at" = NULL,
                   "retired_at" = NULL
             WHERE "consumer_id" = 'cinema-core-revocation-projection';
          END IF;
        END $$;
      `);
      await redis.flushdb();
    },
    async snapshotDb(name = 'identity_test_snapshot') {
      assertSafeTestDatabaseUrl(databaseUrl);
      await closePoolAndWait(envObj.pool);
      await pgContainer.snapshot(name);
      pool = trackPoolClients(new pg.Pool({ connectionString: databaseUrl, max: 10 }));
      envObj.pool = pool;
    },
    async restoreDbSnapshot(name = 'identity_test_snapshot') {
      assertSafeTestDatabaseUrl(databaseUrl);
      await closePoolAndWait(envObj.pool);
      await pgContainer.restoreSnapshot(name);
      pool = trackPoolClients(new pg.Pool({ connectionString: databaseUrl, max: 10 }));
      envObj.pool = pool;
    },
    async cleanup() {
      await Promise.allSettled([closePoolAndWait(envObj.pool), redis.quit()]);
      await Promise.allSettled([pgContainer.stop(), redisContainer.stop()]);
    },
  };

  return envObj;
}
