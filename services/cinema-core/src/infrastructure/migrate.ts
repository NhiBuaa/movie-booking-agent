import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import {
  cinemaCoreMigrationManifest,
  legacyLedgerFingerprint,
  versionedLedgerFingerprint,
} from './migration-manifest.ts';
import { inspectMigrationSchema, sha256 } from './migration-schema.ts';
import { assertRuntimeTableAccess, assertSafeRuntimeRole, grantRuntimeAccess } from './migration-privileges.ts';
import { verifyRevocationData, type RevocationHistoryEvidence } from './migration-revocations.ts';

type Migration = (typeof cinemaCoreMigrationManifest)[number];

export interface LegacyMigrationEvidence {
  database: string;
  revocationHistory?: RevocationHistoryEvidence;
  migrations: { id: string; checksum: string; source: string }[];
}

interface LedgerRow {
  id: string;
  version: number | null;
  checksum: string | null;
  legacy_source: string | null;
}

export interface MigrationOptions {
  runtimeRole?: string;
}

// Database-scoped session lock. Startup takes its shared counterpart so it sees
// a completed protocol, including transactions committed by a previous client.
const lockKey = '5419202661680392293';
const ledgerTable = ['schema_migrations'];
const byId = new Map<string, Migration>(cinemaCoreMigrationManifest.map((entry) => [entry.id, entry]));
const identityMigration = '0004_identity_revocations.sql';

async function withConnection<T>(
  pool: Pool,
  readOnly: boolean,
  action: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    const lock = readOnly ? 'pg_advisory_lock_shared' : 'pg_advisory_lock';
    const unlock = readOnly ? 'pg_advisory_unlock_shared' : 'pg_advisory_unlock';
    await client.query(`SELECT pg_catalog.${lock}($1::bigint)`, [lockKey]);
    const result = await action(client);
    const { rows } = await client.query<{ released: boolean }>(
      `SELECT pg_catalog.${unlock}($1::bigint) AS released`, [lockKey],
    );
    if (!rows[0]?.released) throw new Error('Cinema Core migration lock was lost.');
    client.release();
    return result;
  } catch (error) {
    // Destroy on failure, including a lost lock or COMMIT response. PostgreSQL
    // releases the session lock and discards any unfinished transaction.
    client.release(true);
    throw error;
  }
}

async function inTransaction<T>(
  client: PoolClient,
  action: () => Promise<T>,
  readOnly = false,
): Promise<T> {
  await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
  let result: T;
  try {
    await client.query('SET LOCAL search_path = public, pg_catalog, pg_temp');
    result = await action();
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }

  try {
    const commit = await client.query('COMMIT');
    if (commit.command !== 'COMMIT') throw new Error(`Received ${commit.command}.`);
    return result;
  } catch (cause) {
    throw new Error('Cinema Core migration commit outcome is unknown. Retry using the persisted ledger.', { cause });
  }
}

async function loadSql() {
  return Promise.all(cinemaCoreMigrationManifest.map(async (entry) => {
    const sql = await readFile(new URL(entry.folder + entry.id, import.meta.url));
    if (sha256(sql) !== entry.checksum) throw new Error(`Migration file checksum mismatch for ${entry.id}.`);
    return { entry, sql: sql.toString('utf8') };
  }));
}

async function readLedger(client: PoolClient) {
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('public.core_schema_migrations') IS NOT NULL AS present",
  );
  if (rows[0]?.present) {
    throw new Error('Cinema Core found the retired Booking migration ledger. Preserve it and have the Core database owner reconcile this database before retrying.');
  }
  const fingerprint = await inspectMigrationSchema(client, ledgerTable);
  if (!fingerprint) return { layout: 'absent', rows: new Map<string, LedgerRow>() };
  const legacy = fingerprint === legacyLedgerFingerprint;
  if (!legacy && fingerprint !== versionedLedgerFingerprint) {
    throw new Error('Cinema Core migration ledger schema fingerprint mismatch.');
  }

  const fields = legacy
    ? 'id, NULL::integer AS version, NULL::text AS checksum, NULL::text AS legacy_source'
    : 'id, version, checksum, legacy_source';
  const result = await client.query<LedgerRow>(`SELECT ${fields} FROM public.schema_migrations`);
  for (const row of result.rows) {
    const entry = byId.get(row.id);
    if (!entry) throw new Error(`Unknown Cinema Core migration ledger entry ${row.id}.`);
    if ((legacy && row.id === identityMigration) ||
        (!legacy && (row.version !== entry.version || row.checksum !== entry.checksum))) {
      throw new Error(`Cinema Core migration ledger version or checksum mismatch for ${row.id}.`);
    }
  }
  return {
    layout: legacy ? 'legacy' : 'versioned',
    rows: new Map(result.rows.map((row) => [row.id, row])),
  };
}

async function inspectHistory(client: PoolClient, ledger: Awaited<ReturnType<typeof readLedger>>) {
  const untracked: Migration[] = [];
  let missingEarlierVersion = false;
  for (const entry of cinemaCoreMigrationManifest) {
    const row = ledger.rows.get(entry.id);
    const fingerprint = await inspectMigrationSchema(client, entry.tables, 'routines' in entry ? entry.routines : undefined);
    const unledgeredIdentity = !row && fingerprint && entry.id === identityMigration && ledger.layout !== 'versioned';
    if (row || fingerprint) {
      if (fingerprint !== entry.schemaFingerprint || (!row && !unledgeredIdentity)) {
        throw new Error(`Partial or unexpected schema fingerprint for ${entry.id}.`);
      }
      // 0004 ran independently before cutover and is the only allowed historical gap.
      const adoptedIdentity = entry.id === identityMigration && row?.legacy_source;
      if (missingEarlierVersion && !unledgeredIdentity && !adoptedIdentity) {
        throw new Error(`Cinema Core migration ledger sequence gap before ${entry.id}.`);
      }
      if (ledger.layout !== 'versioned') untracked.push(entry);
    } else {
      missingEarlierVersion = true;
    }
  }
  return untracked;
}

async function validateEvidence(
  client: PoolClient,
  evidence: LegacyMigrationEvidence | undefined,
  untracked: Migration[],
): Promise<Map<string, string>> {
  if (!evidence && untracked.length === 0) return new Map();
  if (!evidence) throw new Error('Cinema Core legacy evidence is required before adoption.');
  const { rows } = await client.query<{ name: string }>('SELECT current_database() AS name');
  if (evidence.database !== rows[0]?.name) throw new Error('Cinema Core legacy evidence names another database.');
  const declarations = new Map(evidence.migrations.map((entry) => [entry.id, entry]));
  if (declarations.size !== untracked.length || declarations.size !== evidence.migrations.length) {
    throw new Error('Cinema Core legacy evidence must identify exactly the migrations present.');
  }

  const sources = new Map<string, string>();
  for (const entry of untracked) {
    const proof = declarations.get(entry.id);
    if (!proof?.source.trim()) throw new Error(`Missing legacy evidence source for ${entry.id}.`);
    if (proof.checksum !== entry.checksum) throw new Error(`Legacy evidence checksum mismatch for ${entry.id}.`);
    sources.set(entry.id, proof.source.trim());
  }
  if (sources.has(identityMigration)) {
    await client.query(`LOCK TABLE public.core_identity_revocations, public.core_applied_revocation_seqs,
      public.core_revocation_sync_state, public.core_identity_session_revocations IN SHARE MODE`);
    await verifyRevocationData(client, evidence.revocationHistory);
    const recoverySources = [
      evidence.revocationHistory?.trustedReseed?.source,
      ...new Set(evidence.revocationHistory?.prunedSids?.map((entry) => entry.source)),
    ].filter(Boolean);
    sources.set(identityMigration, [sources.get(identityMigration), ...recoverySources].join(' | '));
  } else if (evidence.revocationHistory) {
    throw new Error('Cinema Core legacy revocation evidence requires legacy migration 0004.');
  }
  return sources;
}

async function reconcileLedger(client: PoolClient, evidence: LegacyMigrationEvidence | undefined) {
  const ledger = await readLedger(client);
  const untracked = await inspectHistory(client, ledger);
  if (ledger.layout === 'versioned') return ledger.rows;
  const sources = await validateEvidence(client, evidence, untracked);
  if (ledger.layout === 'absent') {
    await client.query(`CREATE TABLE public.schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  }
  await client.query(`ALTER TABLE public.schema_migrations
    ADD COLUMN version INTEGER,
    ADD COLUMN checksum TEXT,
    ADD COLUMN legacy_source TEXT`);
  for (const entry of untracked) {
    const values = [entry.id, entry.version, entry.checksum, sources.get(entry.id)];
    if (ledger.rows.has(entry.id)) {
      await client.query(`UPDATE public.schema_migrations
        SET version = $2, checksum = $3, legacy_source = $4 WHERE id = $1`, values);
    } else {
      await client.query(`INSERT INTO public.schema_migrations (id, version, checksum, legacy_source)
        VALUES ($1, $2, $3, $4)`, values);
    }
  }
  await client.query(`ALTER TABLE public.schema_migrations
    ALTER COLUMN version SET NOT NULL,
    ALTER COLUMN checksum SET NOT NULL,
    ADD CONSTRAINT schema_migrations_version_key UNIQUE (version),
    ADD CONSTRAINT schema_migrations_version_chk CHECK (version > 0),
    ADD CONSTRAINT schema_migrations_checksum_chk CHECK (checksum ~ '^[0-9a-f]{64}$')`);
  return (await readLedger(client)).rows;
}

export async function runCinemaCoreMigrations(
  database: Pool | string,
  evidence?: LegacyMigrationEvidence,
  { runtimeRole }: MigrationOptions = {},
): Promise<string[]> {
  if (!database) throw new Error('CINEMA_CORE_DATABASE_URL is required to run migrations.');
  const sql = await loadSql();
  const pool = typeof database === 'string' ? new Pool({ connectionString: database }) : database;
  try {
    return await withConnection(pool, false, async (client) => {
      const existing = await inTransaction(client, async () => {
        if (runtimeRole) {
          const { rows } = await client.query<{ separate: boolean }>(
            "SELECT NOT pg_has_role($1::name, current_user, 'MEMBER') AS separate", [runtimeRole],
          );
          if (!rows[0]?.separate) throw new Error('Cinema Core runtime database role can use the migration role.');
          await assertSafeRuntimeRole(client, runtimeRole);
        }
        return reconcileLedger(client, evidence);
      });
      const applied: string[] = [];
      for (const { entry, sql: statement } of sql) {
        if (existing.has(entry.id)) continue;
        await inTransaction(client, async () => {
          await client.query(statement);
          if (await inspectMigrationSchema(client, entry.tables, 'routines' in entry ? entry.routines : undefined) !== entry.schemaFingerprint) {
            throw new Error(`Applied schema fingerprint mismatch for ${entry.id}.`);
          }
          if (entry.id === identityMigration) await verifyRevocationData(client);
          await client.query('INSERT INTO public.schema_migrations (id, version, checksum) VALUES ($1, $2, $3)',
            [entry.id, entry.version, entry.checksum]);
        });
        applied.push(entry.id);
      }
      if (runtimeRole) await inTransaction(client, () => grantRuntimeAccess(client, runtimeRole));
      return applied;
    });
  } finally {
    if (typeof database === 'string') await pool.end();
  }
}

export async function assertCinemaCoreSchema(pool: Pool, runtimeRole?: string): Promise<void> {
  await loadSql();
  await withConnection(pool, true, (client) => inTransaction(client, async () => {
    if (runtimeRole && (await client.query('SELECT current_user = $1 AS matches', [runtimeRole])).rows[0]?.matches !== true) {
      throw new Error('Cinema Core schema or runtime database role is incompatible.');
    }
    const ledger = await readLedger(client);
    if (ledger.layout !== 'versioned' || ledger.rows.size !== cinemaCoreMigrationManifest.length) {
      throw new Error('Cinema Core schema is incompatible. Run the migration CLI before starting the service.');
    }
    await inspectHistory(client, ledger);
    if (runtimeRole) {
      await assertSafeRuntimeRole(client, runtimeRole);
      await assertRuntimeTableAccess(client, runtimeRole);
    }
    const { rowCount } = await client.query('SELECT 1 FROM public.core_revocation_sync_state WHERE singleton_id = 1');
    if (rowCount !== 1) throw new Error('Cinema Core schema is missing its revocation sync state.');
  }, true));
}
