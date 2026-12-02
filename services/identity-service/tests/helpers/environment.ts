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
      await envObj.pool.query(
        'TRUNCATE TABLE "audit_outbox_events", "outbox_events", "claim_check_payloads", "email_verification_challenges", "email_verification_request_receipts", "sessions", "accounts", "user_role_assignments", "verifications", "users" RESTART IDENTITY CASCADE'
      );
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
