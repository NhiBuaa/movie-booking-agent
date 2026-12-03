import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GenericContainer, Network, Wait, type StartedNetwork } from 'testcontainers';
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as migrations from '../../src/infrastructure/migrate.ts';
import { inspectMigrationSchema } from '../../src/infrastructure/migration-schema.ts';
import { seedIsolatedBookingDatabase, TEST_IDS } from '../fixtures/booking.ts';

// Fixtures reproduce the old deploy paths using the exact historical SQL and independently
// pinned checksums. They do not share the candidate engine's ledger or inference.
const history = [
  ['0001_public_showtimes.sql', '910c7355cdba9f86d787444db1b784c185089565f523af317558dcfe34550310'],
  ['0002_search_work.sql', '679d51274e2e7c080f63898668a1b8905d38cf1933288f5b8f624897ae188b85'],
  ['0003_discovery_preferences.sql', 'aa4d16f7d9533cea96a44166e0345bb4f0bbe75a230509d3a2459edbfba29a3f'],
  ['0004_identity_revocations.sql', 'deaf595b36e2a98098cb11192c1ce50e18795c8066a6a49377d436a62058cab6'],
  ['0005_booking_order_schema.sql', '568bc5f0ff020991d70ecb2ec291e3b0f6c9d44204d2fc535f067292fd18c7f6'],
] as const;

const runDocker = promisify(execFile);
const productionImage = process.env.CINEMA_CORE_MIGRATION_TEST_IMAGE;
const foundationBase = 'd21f50dd62d405e0150eaa45e005311e46df2eb0';
const foundationImage = process.env.CINEMA_CORE_MIGRATION_FOUNDATION_IMAGE;
const rollbackImage = process.env.CINEMA_CORE_MIGRATION_ROLLBACK_IMAGE;
const rollbackBase = 'c45b6b588f6e1615383afa5d72cb3408b92df2ad';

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
    if (productionImage || rollbackImage || foundationImage) {
      network = await new Network().start();
      postgres = postgres.withNetwork(network).withNetworkAliases('core-db');
    }
    container = await postgres.start();
    admin = new pg.Pool({ connectionString: container.getConnectionUri() });
    await admin.query('CREATE ROLE fixture_migration_owner; CREATE ROLE fixture_external_owner; CREATE ROLE fixture_owner_bridge');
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
        checksum: history[version - 1][1],
        source: 'isolated-test: fixture applied from the pinned historic release SQL',
      })),
    };
  }

  async function legacy(versions: number[]) {
    for (const version of versions) {
      const [name] = history[version - 1];
      const sql = await readFile(new URL(`../../src/db/migrations/${name}`, import.meta.url), 'utf8');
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

  async function expectRevocationAdoptionRejected(proof: migrations.LegacyMigrationEvidence) {
    const tables = [
      'schema_migrations', 'core_identity_revocations', 'core_identity_session_revocations',
      'core_applied_revocation_seqs', 'core_revocation_sync_state', 'cinemas',
    ];
    const client = await pool.connect();
    try {
      const schemaBefore = await inspectMigrationSchema(client, tables);
      const identityBefore = await readIdentityHistory();
      const hasLedger = (await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present")).rows[0].present;
      const readLedger = async () => hasLedger ? (await client.query('SELECT * FROM schema_migrations ORDER BY id')).rows : [];
      const ledgerBefore = await readLedger();
      await expect(migrations.runCinemaCoreMigrations(pool, proof)).rejects.toThrow(/revocation data/i);
      expect(await readLedger()).toEqual(ledgerBefore);
      expect(await readIdentityHistory()).toEqual(identityBefore);
      expect(await inspectMigrationSchema(client, tables)).toBe(schemaBefore);
    } finally {
      client.release();
    }
  }

  async function seedIdentityHistory() {
    const subject = '00000000-0000-4000-8000-000000000001';
    const session = '00000000-0000-4000-8000-000000000002';
    await pool.query(`INSERT INTO core_identity_revocations
      (user_id, min_valid_session_epoch, last_revocation_seq, revoked_at) VALUES ($1, 3, 11, now())`, [subject]);
    await pool.query(`INSERT INTO core_identity_session_revocations
      (session_id, user_id, last_revocation_seq, revoked_at, retain_until)
      VALUES ($1, $2, 12, now(), now() + interval '24 hours')`, [session, subject]);
    await pool.query(`INSERT INTO core_applied_revocation_seqs
      (revocation_seq, user_id, min_valid_session_epoch, revoked_session_id)
      VALUES (11, $1, 3, NULL), (12, $1, NULL, $2)`, [subject, session]);
    await pool.query(`INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
      SELECT seq, $1, 3 FROM generate_series(1, 10) AS seq`, [subject]);
    return readIdentityHistory();
  }

  async function ledger() {
    return (await pool.query('SELECT id, version, checksum, applied_at, adopted_at, legacy_source FROM schema_migrations ORDER BY version')).rows;
  }

  it('MIG-01/14 applies all five pinned migrations in order and replays as a no-op', async () => {
    await migrations.runCinemaCoreMigrations(connectionString);
    const rows = await ledger();
    await migrations.assertCinemaCoreSchema(pool);
    expect(rows.every((row) => row.applied_at instanceof Date && row.adopted_at === null && row.legacy_source === null))
      .toBe(true);
    expect(rows.map(({ id, version, checksum }) => [id, version, checksum]))
      .toEqual(history.map(([id, checksum], index) => [id, index + 1, checksum]));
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
      expect(rows[3]).toMatchObject({ applied_at: null, adopted_at: expect.any(Date) });
      expect(await readIdentityHistory()).toEqual(identityBefore);
      expect((await pool.query('SELECT last_applied_source_seq, last_acked_to_identity_seq, target_source_watermark FROM core_revocation_sync_state')).rows)
        .toEqual([{ last_applied_source_seq: '12', last_acked_to_identity_seq: '11', target_source_watermark: '13' }]);
    }
    if (versions.includes(1)) expect((await pool.query("SELECT name FROM cinemas WHERE cinema_id='kept'")).rows).toEqual([{ name: 'Kept' }]);
  });


  it('M03/M13 records a proved original 0004 timestamp, separate from adoption', async () => {
    await legacy([4]);
    const proof = evidence([4]);
    proof.migrations[0].appliedAt = '2025-04-01T00:00:00Z';
    await migrations.runCinemaCoreMigrations(pool, proof);
    const row = (await ledger())[3];
    expect(row.applied_at.toISOString()).toBe('2025-04-01T00:00:00.000Z');
    expect(row.adopted_at.getTime()).toBeGreaterThan(row.applied_at.getTime());
    expect(row.legacy_source).toBe(proof.migrations[0].source);
  });

  it.each([
    "UPDATE schema_migrations SET applied_at = NULL WHERE version = 1",
    "UPDATE schema_migrations SET adopted_at = applied_at WHERE version = 4",
    "UPDATE schema_migrations SET applied_at = NULL, adopted_at = clock_timestamp(), legacy_source = ' ' WHERE version = 4",
  ])('M05/M13 rejects an inconsistent ledger timestamp or provenance (%s)', async (change) => {
    await migrations.runCinemaCoreMigrations(pool);
    const before = await ledger();
    await expect(pool.query(change)).rejects.toMatchObject({ code: '23514' });
    expect(await ledger()).toEqual(before);
  });

  it('M05 rejects a claimed original 0004 time after adoption without persisting a ledger', async () => {
    await legacy([4]);
    const proof = evidence([4]);
    proof.migrations[0].appliedAt = '9999-01-01T00:00:00Z';
    const before = await readIdentityHistory();
    await expect(migrations.runCinemaCoreMigrations(pool, proof)).rejects.toMatchObject({ code: '23514' });
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    expect(await readIdentityHistory()).toEqual(before);
  });

  it.each([false, true])('M13 upgrades the exact #39 ledger without reapplying SQL (adopted 0004: %s)', async (adopted) => {
    await legacy([1, 2, 3, 4]);
    await pool.query(`
      ALTER TABLE schema_migrations ADD COLUMN version integer, ADD COLUMN checksum text, ADD COLUMN legacy_source text;
      UPDATE schema_migrations SET applied_at = '2025-04-01Z';
    `);
    for (const [index, [id, checksum]] of history.slice(0, 4).entries()) {
      await pool.query(`INSERT INTO schema_migrations (id, version, checksum, applied_at)
        VALUES ($1, $2, $3, '2025-04-01Z') ON CONFLICT (id)
        DO UPDATE SET version = excluded.version, checksum = excluded.checksum`, [id, index + 1, checksum]);
    }
    await pool.query(`ALTER TABLE schema_migrations
      ALTER COLUMN version SET NOT NULL, ALTER COLUMN checksum SET NOT NULL,
      ADD CONSTRAINT schema_migrations_version_key UNIQUE (version),
      ADD CONSTRAINT schema_migrations_version_chk CHECK (version > 0),
      ADD CONSTRAINT schema_migrations_checksum_chk CHECK (checksum ~ '^[0-9a-f]{64}$')`);
    const proof = evidence([4]);
    if (adopted) {
      await pool.query('UPDATE schema_migrations SET legacy_source = $1 WHERE version = 4', [proof.migrations[0].source]);
      await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/legacy evidence/i);
    }
    const before = await readIdentityHistory();
    await expect(migrations.assertCinemaCoreSchema(pool)).rejects.toThrow(/incompatible/i);
    expect(await migrations.runCinemaCoreMigrations(pool, adopted ? proof : undefined)).toEqual([history[4][0]]);
    const rows = await ledger();
    expect(rows.slice(0, 3).map((row) => row.applied_at.toISOString())).toEqual(Array(3).fill('2025-04-01T00:00:00.000Z'));
    const identity = rows[3];
    if (adopted) {
      expect(identity.applied_at).toBeNull();
      expect(identity.adopted_at.toISOString()).toBe('2025-04-01T00:00:00.000Z');
      expect(identity.legacy_source).toBe(proof.migrations[0].source);
    } else {
      expect(identity.applied_at.toISOString()).toBe('2025-04-01T00:00:00.000Z');
      expect(identity.adopted_at).toBeNull();
    }
    await migrations.assertCinemaCoreSchema(pool);
    expect(await readIdentityHistory()).toEqual(before);
  });

  it.each(['core_schema_migrations', 'booking_untracked'])('M05 blocks an out-of-manifest %s on both entry points', async (name) => {
    await migrations.runCinemaCoreMigrations(pool);
    const before = await ledger();
    await pool.query(`CREATE TABLE public.${name} (marker text); INSERT INTO public.${name} VALUES ('preserve');`);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/outside the active manifest/i);
    await expect(migrations.assertCinemaCoreSchema(pool)).rejects.toThrow(/outside the active manifest/i);
    expect(await ledger()).toEqual(before);
    expect((await pool.query(`SELECT marker FROM public.${name}`)).rows).toEqual([{ marker: 'preserve' }]);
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

  it.each([
    ['missing epoch projection', 'DELETE FROM core_identity_revocations'],
    ['epoch behind the applied event', 'UPDATE core_identity_revocations SET min_valid_session_epoch = 2'],
    ['epoch ahead of the entire recorded history', 'UPDATE core_identity_revocations SET min_valid_session_epoch = 4'],
    ['missing live SID projection', 'DELETE FROM core_identity_session_revocations'],
    ['SID projected for another subject', "UPDATE core_identity_session_revocations SET user_id = '00000000-0000-4000-8000-000000000099'"],
    ['SID retention shortened', "UPDATE core_identity_session_revocations SET retain_until = revoked_at + interval '1 hour'"],
    ['unproved contiguous checkpoint', 'DELETE FROM core_applied_revocation_seqs WHERE revocation_seq = 7'],
    ['next contiguous event ahead of checkpoint', 'UPDATE core_revocation_sync_state SET last_applied_source_seq = 11'],
    ['projection sequence for another event', 'UPDATE core_identity_revocations SET last_revocation_seq = 12'],
  ])('R01 rejects %s without changing data or the legacy ledger', async (_case, change) => {
    await legacy([1, 2, 3, 4]);
    await seedIdentityHistory();
    await pool.query('UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, last_acked_to_identity_seq = 11, target_source_watermark = 13');
    await pool.query(change);
    const readLegacyLedger = async () => (await pool.query('SELECT * FROM schema_migrations ORDER BY id')).rows;
    const before = await readLegacyLedger();
    const identityBefore = await readIdentityHistory();
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([1, 2, 3, 4]))).rejects.toThrow(/revocation data/i);
    expect(await readLegacyLedger()).toEqual(before);
    expect(await readIdentityHistory()).toEqual(identityBefore);
  });

  it.each([
    ['allows authorized sequence-prefix pruning and a proved expired SID', 3],
    ['rejects the inflated projection after authorized sequence-prefix pruning', 4],
  ])('R01 %s', async (_case, projectedEpoch) => {
    await legacy([4]);
    await seedIdentityHistory();
    await pool.query(`INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
      SELECT seq, '00000000-0000-4000-8000-000000000001', 3 FROM generate_series(13, 10004) AS seq`);
    await pool.query(
      'UPDATE core_identity_revocations SET last_revocation_seq = 10004, min_valid_session_epoch = $1',
      [projectedEpoch],
    );
    await pool.query('UPDATE core_revocation_sync_state SET last_applied_source_seq = 10004, last_acked_to_identity_seq = 10004, target_source_watermark = 10004');
    await pool.query('DELETE FROM core_applied_revocation_seqs WHERE revocation_seq < 4');
    await pool.query(`UPDATE core_applied_revocation_seqs SET applied_at = '2025-01-01T00:01:00Z' WHERE revocation_seq = 12;
      UPDATE core_identity_session_revocations SET revoked_at = '2025-01-01T00:00:00Z', retain_until = '2025-01-02T00:00:00Z';
      DELETE FROM core_identity_session_revocations`);
    const before = await readIdentityHistory();
    const proof = {
      ...evidence([4]),
      revocationHistory: {
        prunedSids: [{
          throughSeq: '12',
          userId: '00000000-0000-4000-8000-000000000001',
          sessionId: '00000000-0000-4000-8000-000000000002',
          revokedAt: '2025-01-01T00:00:00Z',
          retainUntil: '2025-01-02T00:00:00Z',
          source: 'isolated fixture: Identity logout record and Core retention audit',
        }],
      },
    };
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([4]))).rejects.toThrow(/revocation data/i);
    const badProof = {
      ...proof, revocationHistory: { prunedSids: [{ ...proof.revocationHistory.prunedSids[0], throughSeq: '11' }] },
    };
    await expectRevocationAdoptionRejected(badProof);
    if (projectedEpoch === 4) {
      await expectRevocationAdoptionRejected(proof);
    } else {
      await migrations.runCinemaCoreMigrations(pool, proof);
      expect(await readIdentityHistory()).toEqual(before);
    }
  });

  it.each([
    ['admits a proved trusted reseed with supporting retained history', 3],
    ['rejects a projection contradicting retained evidence after trusted reseed', 4],
  ])('R01 %s', async (_case, projectedEpoch) => {
    await legacy([4]);
    await seedIdentityHistory();
    await pool.query('DELETE FROM core_applied_revocation_seqs WHERE revocation_seq <= 10');
    await pool.query('UPDATE core_identity_revocations SET min_valid_session_epoch = $1', [projectedEpoch]);
    await pool.query('UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, last_acked_to_identity_seq = 11, target_source_watermark = 13');
    const proof = {
      ...evidence([4]),
      revocationHistory: { trustedReseed: { throughSeq: '10', source: 'isolated fixture: approved snapshot reconciliation at 10' } },
    };
    const before = await readIdentityHistory();
    await expect(migrations.runCinemaCoreMigrations(pool, evidence([4]))).rejects.toThrow(/revocation data/i);
    const badProof = {
      ...proof, revocationHistory: { trustedReseed: { ...proof.revocationHistory.trustedReseed, throughSeq: '9' } },
    };
    await expectRevocationAdoptionRejected(badProof);
    if (projectedEpoch === 4) {
      await expectRevocationAdoptionRejected(proof);
    } else {
      await migrations.runCinemaCoreMigrations(pool, proof);
      expect(await readIdentityHistory()).toEqual(before);
    }
  });

  it('R01 rejects a snapshot-only subject without verifiable epoch evidence', async () => {
    await legacy([1, 2, 3, 4]);
    await seedIdentityHistory();
    await pool.query(`
      DELETE FROM core_applied_revocation_seqs WHERE revocation_seq <= 11;
      UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, target_source_watermark = 12;
    `);
    await expectRevocationAdoptionRejected({
      ...evidence([1, 2, 3, 4]),
      revocationHistory: { trustedReseed: { throughSeq: '11', source: 'fixture: checkpoint evidence only' } },
    });
  });

  it('R01 admits a subject proved by an epoch event above the actual pruned prefix', async () => {
    await legacy([4]);
    await seedIdentityHistory();
    await pool.query(`
      INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
      SELECT seq, '00000000-0000-4000-8000-000000000003', 3 FROM generate_series(13, 10014) AS seq;
      INSERT INTO core_identity_revocations (user_id, min_valid_session_epoch, last_revocation_seq, revoked_at)
      VALUES ('00000000-0000-4000-8000-000000000003', 3, 10014, now());
      UPDATE core_revocation_sync_state SET last_applied_source_seq = 10014, target_source_watermark = 10014;
      DELETE FROM core_applied_revocation_seqs WHERE revocation_seq < 4;
    `);
    const before = await readIdentityHistory();
    await migrations.runCinemaCoreMigrations(pool, evidence([4]));
    expect(await readIdentityHistory()).toEqual(before);
  });

  it('R01 preserves a higher applied epoch above a gap in the contiguous checkpoint', async () => {
    await legacy([4]);
    await seedIdentityHistory();
    await pool.query(`
      INSERT INTO core_applied_revocation_seqs (revocation_seq, user_id, min_valid_session_epoch)
      SELECT 14, user_id, 4 FROM core_identity_revocations;
      UPDATE core_identity_revocations SET last_revocation_seq = 14, min_valid_session_epoch = 4;
      UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, target_source_watermark = 14;
    `);
    const before = await readIdentityHistory();
    await migrations.runCinemaCoreMigrations(pool, evidence([4]));
    expect(await readIdentityHistory()).toEqual(before);
  });

  it.each([
    ['table owner', (role: string) => `ALTER TABLE public.cinemas OWNER TO ${role}`, true],
    ['table owner outside public without schema CREATE', (role: string) => `
      CREATE SCHEMA legacy_core;
      CREATE TABLE legacy_core.fixture (id int);
      ALTER TABLE legacy_core.fixture OWNER TO ${role};
      REVOKE CREATE ON SCHEMA legacy_core FROM ${role};
    `, true],
    ['reachable table owner outside public without schema CREATE', (role: string) => `
      CREATE SCHEMA legacy_core;
      CREATE TABLE legacy_core.fixture (id int);
      ALTER TABLE legacy_core.fixture OWNER TO fixture_external_owner;
      REVOKE CREATE ON SCHEMA legacy_core FROM fixture_external_owner;
      GRANT fixture_external_owner TO fixture_owner_bridge;
      GRANT fixture_owner_bridge TO ${role};
    `, true],
    ['direct owner membership', (role: string) => `GRANT fixture_migration_owner TO ${role}`, true],
    ['indirect owner membership', (role: string) => `GRANT fixture_migration_owner TO fixture_owner_bridge; GRANT fixture_owner_bridge TO ${role}`, true],
    ['column-only ledger write', (role: string) => `GRANT UPDATE (legacy_source) ON public.schema_migrations TO ${role}`, true],
    ['ledger write via PUBLIC', () => 'GRANT DELETE ON public.schema_migrations TO PUBLIC', true],
    ['missing business DML', (role: string) => `REVOKE DELETE ON public.discovery_signals FROM ${role}`, false],
    ['business trigger privilege', (role: string) => `GRANT TRIGGER ON public.cinemas TO ${role}`, true],
  ] as const)('R02 rejects runtime %s despite a compatible schema', async (_case, alter, rejectMigration) => {
    const role = `fixture_runtime_${nextDatabase}`;
    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'local_fixture_role'`);
    await migrations.runCinemaCoreMigrations(pool, undefined, { runtimeRole: role });
    await pool.query(`ALTER TABLE public.cinemas OWNER TO fixture_migration_owner; ${alter(role)}`);
    const runtime = new URL(connectionString);
    runtime.username = role;
    runtime.password = 'local_fixture_role';
    const runtimePool = new pg.Pool({ connectionString: runtime.toString() });
    try {
      if (rejectMigration) {
        await expect(migrations.runCinemaCoreMigrations(pool, undefined, { runtimeRole: role })).rejects.toThrow(/runtime/i);
      }
      await expect(migrations.assertCinemaCoreSchema(runtimePool, role)).rejects.toThrow(/runtime/i);
    } finally {
      await runtimePool.end();
    }
  });

  it('R02 provisions an existing runtime login on a legacy Core database', async () => {
    const role = 'fixture_legacy_runtime';
    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'local_fixture_role'`);
    await legacy([1, 2, 3, 4]);
    await migrations.runCinemaCoreMigrations(pool, evidence([1, 2, 3, 4]), { runtimeRole: role });
    const runtime = new URL(connectionString);
    runtime.username = role;
    runtime.password = 'local_fixture_role';
    const runtimePool = new pg.Pool({ connectionString: runtime.toString() });
    try {
      await migrations.assertCinemaCoreSchema(runtimePool, role);
      await runtimePool.query("INSERT INTO public.cinemas (cinema_id, slug, name, city, address) VALUES ('runtime', 'runtime', 'Runtime', 'City', 'Address')");
      await expect(runtimePool.query('ALTER TABLE public.cinemas ADD COLUMN unexpected text')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await runtimePool.end();
    }
  });

  it('MIG-07 serializes two independent runner connections', async () => {
    const results = await Promise.all([
      migrations.runCinemaCoreMigrations(pool),
      migrations.runCinemaCoreMigrations(pool),
    ]);
    expect(results.map((ids) => ids.length).sort()).toEqual([0, history.length]);
    expect(await ledger()).toHaveLength(history.length);
  });

  it.each([
    ['first schema migration', 'cinemas', []],
    ['Identity DDL and singleton insert', 'core_revocation_sync_state', [1, 2, 3]],
    ['Booking tables and triggers', 'booking_orders', [1, 2, 3, 4]],
  ] as const)('MIG-08 rolls back %s if ledger insertion fails', async (_description, table, preceding) => {
    const versions = [...preceding];
    await legacy(versions);
    const proof = versions.length > 0 ? evidence(versions) : undefined;
    const client = await pool.connect();
    const query = client.query.bind(client);
    const intercept = vi.spyOn(client, 'query').mockImplementation(((sql: string, ...params: unknown[]) => {
      if (/INSERT INTO public\.schema_migrations \(id, version, checksum, applied_at\)/i.test(sql)) {
        return query("SELECT nonexistent_migration_test_column");
      }
      return Reflect.apply(query, client, [sql, ...params]);
    }) as typeof client.query);
    vi.spyOn(pool, 'connect').mockImplementationOnce((() => Promise.resolve(client)) as typeof pool.connect);
    await expect(migrations.runCinemaCoreMigrations(pool, proof)).rejects.toThrow(/nonexistent_migration_test_column/);
    intercept.mockRestore();
    expect((await pool.query("SELECT to_regclass($1) AS relation", [`public.${table}`])).rows)
      .toEqual([{ relation: null }]);
    expect((await ledger()).map(({ version }) => version)).toEqual(versions);
    expect(await migrations.runCinemaCoreMigrations(pool)).toHaveLength(history.length - versions.length);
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
    expect(await ledger()).toHaveLength(history.length);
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

    await pool.query("CREATE ROLE core_migration_login LOGIN PASSWORD 'local_fixture_migrator'");
    await pool.query("CREATE ROLE core_runtime LOGIN PASSWORD 'local_fixture_role'");
    await pool.query(`ALTER DATABASE ${database} OWNER TO core_migration_login`);
    const migratorUrl = new URL(ownerUrl);
    migratorUrl.username = 'core_migration_login';
    migratorUrl.password = 'local_fixture_migrator';
    const runtimeUrl = new URL(ownerUrl);
    runtimeUrl.username = 'core_runtime';
    runtimeUrl.password = 'local_fixture_role';
    await expect(runImage(['node', 'dist/main.js'], {
      ...env, CINEMA_CORE_DATABASE_URL: runtimeUrl.toString(),
    })).rejects.toThrow(/schema is incompatible/);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    await expect(runImage(['node', 'dist/db/migrate.js'], {
      CINEMA_CORE_DATABASE_URL: ownerUrl.toString(), SEED_D01_FIXTURES: 'true',
    })).rejects.toThrow(/NODE_ENV=development/);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);

    const artifact = await runImage(['node', '-e', `
      const { existsSync, readFileSync, readdirSync } = require('node:fs');
      const { createHash } = require('node:crypto');
      const path = 'dist/db/migrations';
      const files = readdirSync(path).sort();
      const hashes = files.map(file => createHash('sha256').update(readFileSync(path + '/' + file)).digest('hex'));
      console.log(JSON.stringify({ files, hashes, oldPath: existsSync('dist/infrastructure/migrations') }));
    `], {});
    expect(JSON.parse(artifact.stdout)).toEqual({
      files: history.map(([id]) => id),
      hashes: history.map(([, hash]) => hash),
      oldPath: false,
    });

    const migrationArgs = ['node', 'dist/db/migrate.js'];
    const migrationVariables = {
      CINEMA_CORE_MIGRATION_DATABASE_URL: migratorUrl.toString(),
      CINEMA_CORE_RUNTIME_DB_ROLE: 'core_runtime',
    };
    expect((await runImage(migrationArgs, migrationVariables)).stdout).toContain(history[4][0]);
    expect((await runImage(migrationArgs, migrationVariables)).stdout).toContain('Migrations applied: []');
    expect(await ledger()).toHaveLength(history.length);
    expect((await pool.query("SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'schema_migrations'")).rows)
      .toEqual([{ tableowner: 'core_migration_login' }]);
    expect((await pool.query('SELECT count(*)::int AS count FROM public.cinemas')).rows).toEqual([{ count: 0 }]);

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
      await pool.query('REVOKE DELETE ON public.discovery_signals FROM core_runtime');
      await expect(runImage(['node', 'dist/main.js'], {
        ...env, CINEMA_CORE_DATABASE_URL: runtimeUrl.toString(),
      })).rejects.toThrow(/lacks required schema, business table or ledger privileges/);
      await runImage(migrationArgs, migrationVariables);
      const start = (image: string, variables: Record<string, string>) => new GenericContainer(image)
        .withNetwork(network!).withEnvironment(variables)
        .withExposedPorts(4022).withWaitStrategy(Wait.forHttp('/readyz', 4022))
        .withStartupTimeout(30_000).start();

      const current = await start(productionImage!, { ...env, CINEMA_CORE_DATABASE_URL: runtimeUrl.toString() });
      await current.stop();
    } finally {
      await redis.stop();
    }
  }, 120_000);

  it.skipIf(!rollbackImage)('MIG-12/R03 boots the pinned base binary after upgrading the same legacy DB', async () => {
    const { stdout } = await runDocker('docker', ['image', 'inspect', rollbackImage!, '--format', '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}']);
    const [imageId, revision] = stdout.trim().split(/\s+/);
    expect(imageId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(revision).toBe(rollbackBase);
    console.info(`MIG-12 rollback binary: revision=${revision} image=${imageId}`);

    await legacy([1, 2, 3, 4]);
    await seedIdentityHistory();
    await pool.query('UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, last_acked_to_identity_seq = 11, target_source_watermark = 13');
    await pool.query("INSERT INTO cinemas (cinema_id, slug, name, city, address) VALUES ('rollback-cinema', 'rollback-cinema', 'Preserved Cinema', 'City', 'Address')");
    const oldLedger = (await pool.query('SELECT id, applied_at FROM schema_migrations ORDER BY id')).rows;
    const identity = await readIdentityHistory();
    const cinemas = (await pool.query('SELECT * FROM cinemas')).rows;
    await migrations.runCinemaCoreMigrations(pool, evidence([1, 2, 3, 4]));
    await migrations.assertCinemaCoreSchema(pool);
    const upgraded = await ledger();
    expect(upgraded.slice(0, 3).map(({ id, applied_at }) => ({ id, applied_at }))).toEqual(oldLedger);

    const ownerUrl = new URL(connectionString);
    ownerUrl.host = 'core-db:5432';
    const redis = await new GenericContainer('redis:7-alpine')
      .withNetwork(network!).withNetworkAliases('core-redis')
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections')).start();
    try {
      const internalKey = 'fixture-only-core-key-long-enough';
      const app = await new GenericContainer(imageId)
        .withNetwork(network!).withEnvironment({
          CINEMA_CORE_DATABASE_URL: ownerUrl.toString(),
          INTERNAL_SERVICE_KEY: internalKey,
          DISCOVERY_REDIS_URL: 'redis://core-redis:6379',
        })
        .withExposedPorts(4022).withWaitStrategy(Wait.forHttp('/readyz', 4022))
        .withStartupTimeout(30_000).start();
      try {
        const response = await fetch(
          `http://${app.getHost()}:${app.getMappedPort(4022)}/internal/public/cinemas`,
          { headers: { 'x-internal-service-key': internalKey }, signal: AbortSignal.timeout(5000) },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ cinemas: [{ name: 'Preserved Cinema' }] });
      } finally {
        await app.stop();
      }
    } finally {
      await redis.stop();
    }
    await migrations.assertCinemaCoreSchema(pool);
    expect(await ledger()).toEqual(upgraded);
    expect(await readIdentityHistory()).toEqual(identity);
    expect((await pool.query('SELECT * FROM cinemas')).rows).toEqual(cinemas);
    console.info('MIG-12 rollback binary passed the Discovery probe and pre/post persistence checks.');
  }, 120_000);

  it('MIG-14 stops on the retired Booking ledger without changing either history or data', async () => {
    await pool.query(`CREATE TABLE public.core_schema_migrations (version text PRIMARY KEY);
      INSERT INTO public.core_schema_migrations VALUES ('0005')`);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/competing migration ledger/i);
    expect((await pool.query('SELECT * FROM public.core_schema_migrations')).rows).toEqual([{ version: '0005' }]);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows)
      .toEqual([{ ledger: null }]);
  });

  it('MIG-14 rejects a changed Booking trigger function even with the original trigger and ledger', async () => {
    await migrations.runCinemaCoreMigrations(pool);
    await pool.query(`CREATE OR REPLACE FUNCTION public.booking_guard_immutable_hold_window()
      RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql`);
    const historyBefore = await ledger();
    await expect(migrations.assertCinemaCoreSchema(pool)).rejects.toThrow(/fingerprint.*0005/i);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/fingerprint.*0005/i);
    expect(await ledger()).toEqual(historyBefore);
  });

  it('MIG-14 rejects untracked Booking functions before creating the ledger', async () => {
    await pool.query(`CREATE FUNCTION public.booking_guard_immutable_hold_window()
      RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await expect(migrations.runCinemaCoreMigrations(pool)).rejects.toThrow(/fingerprint.*0005/i);
    expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows)
      .toEqual([{ ledger: null }]);
  });

  it.skipIf(!foundationImage)('MIG-14 adds only 0005 to a DB provisioned by the accepted Core foundation', async () => {
    const { stdout } = await runDocker('docker', [
      'image', 'inspect', foundationImage!, '--format',
      '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
    ]);
    const [imageId, revision] = stdout.trim().split(/\s+/);
    expect(imageId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(revision).toBe(foundationBase);

    const ownerUrl = new URL(connectionString);
    ownerUrl.host = 'core-db:5432';
    const runtimeRole = 'fixture_booking_upgrade';
    await pool.query(`CREATE ROLE ${runtimeRole} LOGIN PASSWORD 'local_fixture_role'`);
    await runDocker('docker', ['run', '--rm', '--network', network!.getName(),
      '--env', 'CINEMA_CORE_MIGRATION_DATABASE_URL', '--env', 'CINEMA_CORE_RUNTIME_DB_ROLE',
      imageId, 'node', 'dist/db/migrate.js'], {
      env: { ...process.env, CINEMA_CORE_MIGRATION_DATABASE_URL: ownerUrl.toString(), CINEMA_CORE_RUNTIME_DB_ROLE: runtimeRole },
    });
    const prior = await ledger();
    expect(prior.map(({ version }) => version)).toEqual([1, 2, 3, 4]);
    await seedIdentityHistory();
    await pool.query('UPDATE core_revocation_sync_state SET last_applied_source_seq = 12, last_acked_to_identity_seq = 11, target_source_watermark = 13');
    await pool.query("INSERT INTO cinemas (cinema_id, slug, name, city, address) VALUES ('upgrade', 'upgrade', 'Preserved Cinema', 'City', 'Address')");
    const identity = await readIdentityHistory();

    expect(await migrations.runCinemaCoreMigrations(pool, undefined, { runtimeRole })).toEqual([history[4][0]]);
    const upgraded = await ledger();
    expect(upgraded.slice(0, 4)).toEqual(prior);
    expect(upgraded[4]).toMatchObject({ id: history[4][0], version: 5, checksum: history[4][1] });
    expect(await readIdentityHistory()).toEqual(identity);
    expect((await pool.query("SELECT name FROM public.cinemas WHERE cinema_id = 'upgrade'")).rows)
      .toEqual([{ name: 'Preserved Cinema' }]);
    expect(await migrations.runCinemaCoreMigrations(pool)).toEqual([]);

    const runtimeUrl = new URL(connectionString);
    runtimeUrl.username = runtimeRole;
    runtimeUrl.password = 'local_fixture_role';
    const runtimePool = new pg.Pool({ connectionString: runtimeUrl.toString() });
    try {
      await migrations.assertCinemaCoreSchema(runtimePool, runtimeRole);
      await seedIsolatedBookingDatabase(runtimePool, { seedVouchers: true });
      expect((await runtimePool.query('SELECT layout_id FROM public.booking_seat_layouts')).rowCount).toBeGreaterThan(0);
      await expect(runtimePool.query('DELETE FROM public.schema_migrations')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await runtimePool.end();
    }
    console.info(`MIG-14 upgrade: foundation=${revision} image=${imageId}; applied only 0005.`);
  });

  it('T011 enforces the Booking constraints and triggers after MIG-14', async () => {
    await migrations.runCinemaCoreMigrations(pool);
    await seedIsolatedBookingDatabase(pool, { seedVouchers: true });
    // 1. Sweetbox pair rejects non-sweetbox seat or duplicate seat in same pair
    await expect(
      pool.query(
        `INSERT INTO booking_sweetbox_pairs (layout_id, pair_id, first_seat_id, second_seat_id)
         VALUES ($1, 'bad-pair', 'H1', 'H1')`,
        [TEST_IDS.layout64v1]
      )
    ).rejects.toThrow(/booking_sweetbox_pairs_distinct_chk/i);

    await expect(
      pool.query(
        `INSERT INTO booking_sweetbox_pairs (layout_id, pair_id, first_seat_id, second_seat_id)
         VALUES ($1, 'bad-type-pair', 'A1', 'A2')`,
        [TEST_IDS.layout64v1]
      )
    ).rejects.toThrow(/sweetbox seats/i);

    // 2. Seat hold enforces 1..6 count, immutable window trigger, and max 1 ACTIVE per subject
    await expect(
      pool.query(
        `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count)
         VALUES ('hold-0', $1, $2, 7)`,
        [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive64]
      )
    ).rejects.toThrow(/booking_seat_holds_count_chk/i);

    await pool.query(
      `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count, status)
       VALUES ('hold-alice-1', $1, $2, 2, 'ACTIVE')`,
      [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive64]
    );

    await expect(
      pool.query(
        `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count, status)
         VALUES ('hold-alice-2', $1, $2, 1, 'ACTIVE')`,
        [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive96]
      )
    ).rejects.toThrow(/booking_seat_holds_one_active_per_subject_uidx/i);

    await expect(
      pool.query(
        `UPDATE booking_seat_holds SET expires_at = expires_at + interval '60 seconds' WHERE hold_id = 'hold-alice-1'`
      )
    ).rejects.toThrow(/immutable/i);

    // 3. Layout version on showtime cannot change while ACTIVE hold exists
    await expect(
      pool.query(
        `UPDATE booking_showtimes SET layout_version = 2 WHERE showtime_id = $1`,
        [TEST_IDS.showtimeActive64]
      )
    ).rejects.toThrow(/immutable while active holds or tickets exist/i);

    // 4. Ticket allocation cannot be overwritten or deleted by hold paths
    await pool.query(
      `INSERT INTO booking_showtime_seat_allocations (showtime_id, seat_id, allocation_type, hold_id, ticket_id, expires_at)
       VALUES ($1, 'A5', 'TICKET', NULL, 'ticket-sold-1', NULL)`,
      [TEST_IDS.showtimeActive64]
    );
    await expect(
      pool.query(
        `UPDATE booking_showtime_seat_allocations SET allocation_type = 'HOLD', hold_id = 'hold-alice-1', ticket_id = NULL, expires_at = clock_timestamp() + interval '300 seconds'
         WHERE showtime_id = $1 AND seat_id = 'A5'`,
        [TEST_IDS.showtimeActive64]
      )
    ).rejects.toThrow(/Ticket seat allocation is immutable/i);

    // 5. Personal voucher requires owner_user_id
    await expect(
      pool.query(
        `INSERT INTO booking_vouchers (
           voucher_id, code, owner_user_id, is_personal, discount_kind, discount_value,
           total_quota, valid_from_utc, valid_until_utc
         ) VALUES ('v-bad-personal', 'BADPERS', NULL, true, 'FIXED', 10000, 1, clock_timestamp(), clock_timestamp() + interval '1 day')`
      )
    ).rejects.toThrow(/booking_vouchers_personal_owner_chk/i);

    // 6. Idempotency trigger prevents early delete of PROCESSING or unexpired terminal records
    const opId = '0193f4b2-7c40-7a10-8123-0123456789ab';
    await pool.query(
      `INSERT INTO booking_idempotency_records (
         subject_user_id, operation_type, operation_id, request_hash, status, owner_instance_id,
         locked_until, issued_at, admission_until
       ) VALUES ($1, 'CREATE_ORDER', $2, 'hash1', 'PROCESSING', 'inst-1', clock_timestamp() + interval '30 seconds', clock_timestamp(), clock_timestamp() + interval '24 hours')`,
      [TEST_IDS.subjectAlice, opId]
    );
    await expect(
      pool.query(`DELETE FROM booking_idempotency_records WHERE operation_id = $1`, [opId])
    ).rejects.toThrow(/Cannot cleanup PROCESSING or unexpired/i);
  });

  it('MIG-13 preserves the old Discovery ledger reader and Identity data on engine replay', async () => {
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
