import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GenericContainer, Network, Wait, type StartedNetwork } from 'testcontainers';
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as migrations from '../../src/infrastructure/migrate.ts';

// Fixtures reproduce the old deploy paths using the exact historical SQL and independently
// pinned checksums. They do not share the candidate engine's ledger or inference.
const history = [
  ['0001_public_showtimes.sql', 'db', '910c7355cdba9f86d787444db1b784c185089565f523af317558dcfe34550310'],
  ['0002_search_work.sql', 'db', '679d51274e2e7c080f63898668a1b8905d38cf1933288f5b8f624897ae188b85'],
  ['0003_discovery_preferences.sql', 'db', 'aa4d16f7d9533cea96a44166e0345bb4f0bbe75a230509d3a2459edbfba29a3f'],
  ['0004_identity_revocations.sql', 'infrastructure', 'deaf595b36e2a98098cb11192c1ce50e18795c8066a6a49377d436a62058cab6'],
] as const;

const runDocker = promisify(execFile);
const productionImage = process.env.CINEMA_CORE_MIGRATION_TEST_IMAGE;
const rollbackImage = process.env.CINEMA_CORE_MIGRATION_ROLLBACK_IMAGE;

describe('B-01 T005 — shared Cinema Core migration foundation', () => {
  let network: StartedNetwork | undefined;
  let container: StartedPostgreSqlContainer;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let database: string;
  let connectionString: string;
  let nextDatabase = 0;

  beforeAll(async () => {
    let postgres = new PostgreSqlContainer('postgres:16-alpine');
    if (productionImage) {
      network = await new Network().start();
      postgres = postgres.withNetwork(network).withNetworkAliases('core-db');
    }
    container = await postgres.start();
    admin = new pg.Pool({ connectionString: container.getConnectionUri() });
  });

  beforeEach(async () => {
    database = `isolated_core_${++nextDatabase}`;
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(container.getConnectionUri());
    url.pathname = `/${database}`;
    connectionString = url.toString();
    pool = new pg.Pool({ connectionString });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await pool?.end();
  });

  afterAll(async () => {
    await admin?.end();
    await container?.stop();
    await network?.stop();
  });

  function evidence(versions: number[]): migrations.LegacyMigrationEvidence {
    return {
      database,
      migrations: versions.map((version) => ({
        id: history[version - 1][0],
        checksum: history[version - 1][2],
        source: 'isolated-test: fixture applied from the pinned historic release SQL',
      })),
    };
  }

  async function legacy(versions: number[]) {
    for (const version of versions) {
      const [name, folder] = history[version - 1];
      const sql = await readFile(new URL(`../../src/${folder}/migrations/${name}`, import.meta.url), 'utf8');
      if (version === 4) {
        for (const statement of sql.split('--> statement-breakpoint')) await pool.query(statement);
      } else {
        await pool.query(sql);
      }
      if (version < 4) {
        await pool.query("INSERT INTO schema_migrations (id, applied_at) VALUES ($1, '2025-01-01Z')", [name]);
      }
    }
  }

  async function readIdentityHistory() {
    return Promise.all([
      pool.query('SELECT * FROM core_identity_revocations ORDER BY user_id'),
      pool.query('SELECT * FROM core_identity_session_revocations ORDER BY session_id'),
      pool.query('SELECT * FROM core_applied_revocation_seqs ORDER BY revocation_seq'),
      pool.query('SELECT * FROM core_revocation_sync_state'),
    ]).then((results) => results.map(({ rows }) => rows));
  }

  async function seedIdentityHistory() {
    const subject = '00000000-0000-4000-8000-000000000001';
    const session = '00000000-0000-4000-8000-000000000002';
    await pool.query(`INSERT INTO core_identity_revocations
      (user_id, min_valid_session_epoch, last_revocation_seq, revoked_at) VALUES ($1, 3, 11, now())`, [subject]);
    await pool.query(`INSERT INTO core_identity_session_revocations
      (session_id, user_id, last_revocation_seq, revoked_at, retain_until)
      VALUES ($1, $2, 12, now(), now() + interval '1 hour')`, [session, subject]);
    await pool.query(`INSERT INTO core_applied_revocation_seqs
      (revocation_seq, user_id, min_valid_session_epoch, revoked_session_id)
      VALUES (11, $1, 3, NULL), (12, $1, NULL, $2)`, [subject, session]);
    return readIdentityHistory();
  }

  async function ledger() {
    return (await pool.query('SELECT id, version, checksum, applied_at, legacy_source FROM schema_migrations ORDER BY version')).rows;
  }

  it('MIG-01/14 applies all four pinned migrations in order and replays as a no-op', async () => {
    await migrations.runCinemaCoreMigrations(connectionString);
    const rows = await ledger();
    await migrations.assertCinemaCoreSchema(pool);
    expect(rows.map(({ id, version, checksum }) => [id, version, checksum]))
      .toEqual(history.map(([id, , checksum], index) => [id, index + 1, checksum]));
    expect(await migrations.runCinemaCoreMigrations(pool)).toEqual([]);
    expect(await ledger()).toEqual(rows);
  });

  it.each([
    ['MIG-02', [1, 2, 3]],
    ['MIG-03', [4]],
    ['MIG-04', [1, 2, 3, 4]],
  ] as const)('%s adopts proved legacy history while retaining discovery and identity data', async (_id, legacyVersions) => {
    const versions = [...legacyVersions];
    await legacy(versions);
    if (versions.includes(4)) {
      await pool.query("UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, last_acked_to_identity_seq = 11, target_source_watermark = 13");
    }
    const identityBefore = versions.includes(4) ? await seedIdentityHistory() : undefined;
    if (versions.includes(1)) {
      await pool.query("INSERT INTO cinemas (cinema_id, slug, name, city, address) VALUES ('kept', 'kept', 'Kept', 'City', 'Address')");
    }
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/legacy evidence/i);
    await migrations.runCinemaCoreMigrations(pool, evidence(versions));
    const rows = await ledger();
    await migrations.assertCinemaCoreSchema(pool);
    for (const version of versions) {
      expect(rows[version - 1].legacy_source).toContain('isolated-test');
      if (version < 4) expect(rows[version - 1].applied_at.toISOString()).toBe('2025-01-01T00:00:00.000Z');
    }
    if (versions.includes(4)) {
      expect(await readIdentityHistory()).toEqual(identityBefore);
      expect((await pool.query('SELECT last_applied_source_seq, last_acked_to_identity_seq, target_source_watermark FROM core_revocation_sync_state')).rows)
        .toEqual([{ last_applied_source_seq: '12', last_acked_to_identity_seq: '11', target_source_watermark: '13' }]);
    }
    if (versions.includes(1)) expect((await pool.query("SELECT name FROM cinemas WHERE cinema_id='kept'")).rows).toEqual([{ name: 'Kept' }]);
  });

  it('MIG-05 rejects partial schema before creating a ledger or filling missing tables', async () => {
    await pool.query('CREATE TABLE core_identity_revocations (user_id uuid PRIMARY KEY)');
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([4]))).rejects.toThrow(/partial|fingerprint/i);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger, to_regclass('public.cinemas') AS cinemas")).rows)
      .toEqual([{ ledger: null, cinemas: null }]);
  });

  it('MIG-06 rejects checksum and schema drift separately', async () => {
    await legacy([1, 2, 3, 4]);
    const wrong = evidence([1, 2, 3, 4]);
    wrong.migrations[0].checksum = '0'.repeat(64);
    await expect(migrations.runCinemaCoreMigrations(pool, wrong)).rejects.toThrow(/checksum/i);
    await pool.query('DROP INDEX core_identity_session_revocations_user_idx');
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([1, 2, 3, 4]))).rejects.toThrow(/fingerprint/i);
    expect((await pool.query('SELECT count(*)::int AS count FROM schema_migrations')).rows).toEqual([{ count: 3 }]);
  });

  it('MIG-06 rejects complete 0004 with missing singleton and rejects tampered current ledger', async () => {
    await legacy([4]);
    await pool.query('DELETE FROM core_revocation_sync_state');
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([4]))).rejects.toThrow(/revocation data/i);
    await pool.query('INSERT INTO core_revocation_sync_state (singleton_id) VALUES (1)');
    await migrations.runCinemaCoreMigrations(pool, evidence([4]));
    await pool.query("UPDATE schema_migrations SET checksum = repeat('0',64) WHERE version = 4");
    await expect(migrations.assertCinemaCoreSchema(pool)).rejects.toThrow(/checksum/i);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/checksum/i);
  });

  it('MIG-07 serializes two independent runner connections', async () => {
    const results = await Promise.all([
      migrations.runCinemaCoreMigrations(pool),
      migrations.runCinemaCoreMigrations(pool),
    ]);
    expect(results.map((ids) => ids.length).sort()).toEqual([0, 4]);
    expect(await ledger()).toHaveLength(4);
  });

  it.each([
    ['first schema migration', 'cinemas', []],
    ['Identity DDL and singleton insert', 'core_revocation_sync_state', [1, 2, 3]],
  ] as const)('MIG-08 rolls back %s if ledger insertion fails', async (_description, table, preceding) => {
    const versions = [...preceding];
    await legacy(versions);
    const proof = versions.length > 0 ? evidence(versions) : undefined;
    const client = await pool.connect();
    const query = client.query.bind(client);
    const intercept = vi.spyOn(client, 'query').mockImplementation(((sql: string, ...params: unknown[]) => {
      if (/INSERT INTO public\.schema_migrations/i.test(sql)) {
        return query("SELECT nonexistent_migration_test_column");
      }
      return Reflect.apply(query, client, [sql, ...params]);
    }) as typeof client.query);
    vi.spyOn(pool, 'connect').mockImplementationOnce((() => Promise.resolve(client)) as typeof pool.connect);
    await expect(migrations.runCinemaCoreMigrations(pool, proof)).rejects.toThrow();
    intercept.mockRestore();
    expect((await pool.query("SELECT to_regclass($1) AS relation", [`public.${table}`])).rows)
      .toEqual([{ relation: null }]);
    expect((await ledger()).map(({ version }) => version)).toEqual(versions);
    expect(await migrations.runCinemaCoreMigrations(pool)).toHaveLength(4 - versions.length);
  });

  it('MIG-09 checks the persisted ledger on retry after a lost commit response', async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    let migrationWritten = false;
    vi.spyOn(client, 'query').mockImplementation(((sql: string, ...params: unknown[]) => {
      if (/INSERT INTO public\.schema_migrations/i.test(sql)) migrationWritten = true;
      if (sql === 'COMMIT' && migrationWritten) {
        return query(sql).then(() => { throw new Error('simulated lost commit response'); });
      }
      return Reflect.apply(query, client, [sql, ...params]);
    }) as typeof client.query);
    vi.spyOn(pool, 'connect').mockImplementationOnce((() => Promise.resolve(client)) as typeof pool.connect);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/commit outcome/i);
    expect((await ledger()).map(({ version }) => version)).toEqual([1]);
    expect(await migrations.runCinemaCoreMigrations(pool)).toEqual(history.slice(1).map(([id]) => id));
    expect(await ledger()).toHaveLength(4);
  });

  it('MIG-11 checks schema with a read-only role and refuses missing schema without applying it', async () => {
    await expect(migrations.assertCinemaCoreSchema(pool)).rejects.toThrow(/schema|ledger/i);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    await migrations.runCinemaCoreMigrations(pool);
    const client = await pool.connect();
    try {
      await client.query('SET default_transaction_read_only = on');
    } finally {
      client.release();
    }
    await migrations.assertCinemaCoreSchema(pool);
  });

  it.skipIf(!productionImage)('MIG-10/11 exercises the production CLI and app using the same Core database', async () => {
    const migrationEnv = { ...process.env, NODE_ENV: 'production' };
    const ownerUrl = new URL(connectionString);
    ownerUrl.host = 'core-db:5432';
    const env = {
      CINEMA_CORE_DATABASE_URL: ownerUrl.toString(),
      CINEMA_CORE_RUNTIME_DB_ROLE: 'core_runtime',
      INTERNAL_SERVICE_KEY: 'fixture-only-core-key-long-enough',
      DISCOVERY_REDIS_URL: 'redis://core-redis:6379',
    };

    async function runImage(args: string[], variables: Record<string, string>) {
      const entries = Object.keys(variables).flatMap((key) => ['--env', key]);
      const name = `core-migration-test-${randomUUID()}`;
      try {
        return await runDocker('docker', ['run', '--rm', '--name', name, '--network', network!.getName(),
          ...entries, productionImage!, ...args], { env: { ...migrationEnv, ...variables }, timeout: 30_000 });
      } finally {
        await runDocker('docker', ['rm', '-f', name]).catch(() => undefined);
      }
    }

    await expect(runImage(['node', 'dist/main.js'], env)).rejects.toThrow(/schema/i);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    await expect(runImage(['node', 'dist/db/migrate.js'], {
      CINEMA_CORE_DATABASE_URL: ownerUrl.toString(), SEED_D01_FIXTURES: 'true',
    })).rejects.toThrow(/NODE_ENV=development/);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);

    await pool.query("CREATE ROLE core_runtime LOGIN PASSWORD 'local_fixture_role'");
    const migrationArgs = ['node', 'dist/db/migrate.js'];
    const migrationVariables = {
      CINEMA_CORE_MIGRATION_DATABASE_URL: ownerUrl.toString(),
      CINEMA_CORE_RUNTIME_DB_ROLE: 'core_runtime',
    };
    expect((await runImage(migrationArgs, migrationVariables)).stdout).toContain(history[3][0]);
    expect((await runImage(migrationArgs, migrationVariables)).stdout).toContain('Migrations applied: []');
    expect(await ledger()).toHaveLength(4);
    expect((await pool.query('SELECT count(*)::int AS count FROM public.cinemas')).rows).toEqual([{ count: 0 }]);

    const runtimeUrl = new URL(ownerUrl);
    runtimeUrl.username = 'core_runtime';
    runtimeUrl.password = 'local_fixture_role';
    const hostRuntimeUrl = new URL(connectionString);
    hostRuntimeUrl.username = runtimeUrl.username;
    hostRuntimeUrl.password = runtimeUrl.password;
    const runtimePool = new pg.Pool({ connectionString: hostRuntimeUrl.toString() });
    try {
      await expect(runtimePool.query('CREATE TABLE public.illegal_runtime_ddl (id int)')).rejects.toMatchObject({ code: '42501' });
      await expect(runtimePool.query('DELETE FROM public.schema_migrations')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await runtimePool.end();
    }

    const redis = await new GenericContainer('redis:7-alpine')
      .withNetwork(network!).withNetworkAliases('core-redis')
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections')).start();
    try {
      const start = (image: string, variables: Record<string, string>) => new GenericContainer(image)
        .withNetwork(network!).withEnvironment(variables)
        .withExposedPorts(4022).withWaitStrategy(Wait.forHttp('/readyz', 4022))
        .withStartupTimeout(30_000).start();

      const current = await start(productionImage!, { ...env, CINEMA_CORE_DATABASE_URL: runtimeUrl.toString() });
      await current.stop();
      if (rollbackImage) {
        // The previous executable runs the legacy startup check with its old owner DSN.
        // Quiesce the new migration job throughout this rollback rehearsal.
        await pool.query("UPDATE core_revocation_sync_state SET target_source_watermark = 25");
        const before = await ledger();
        const legacyApp = await start(rollbackImage, {
          ...env, CINEMA_CORE_DATABASE_URL: ownerUrl.toString(),
        });
        await legacyApp.stop();
        expect(await ledger()).toEqual(before);
        expect((await pool.query('SELECT target_source_watermark FROM core_revocation_sync_state')).rows)
          .toEqual([{ target_source_watermark: '25' }]);
      }
    } finally {
      await redis.stop();
    }
  }, 120_000);

  it('MIG-12/13 preserves the old Discovery ledger reader and Identity data over app rollback/replay', async () => {
    await legacy([1, 2, 3, 4]);
    await migrations.runCinemaCoreMigrations(pool, evidence([1, 2, 3, 4]));
    const stateBefore = (await pool.query('SELECT * FROM core_revocation_sync_state')).rows;
    const before = await ledger();
    const legacyRead = await pool.query('SELECT id FROM schema_migrations WHERE id = ANY($1::text[]) ORDER BY id', [history.slice(0, 3).map(([id]) => id)]);
    expect(legacyRead.rowCount).toBe(3);
    expect(await migrations.runCinemaCoreMigrations(pool)).toEqual([]);
    expect(await ledger()).toEqual(before);
    expect((await pool.query('SELECT * FROM core_revocation_sync_state')).rows).toEqual(stateBefore);
  });
});
