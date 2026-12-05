import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import {
  cinemaCoreMigrationManifest,
  legacyLedgerFingerprint,
  previousVersionedLedgerFingerprint,
  versionedLedgerFingerprint,
} from './migration-manifest.ts';
import { inspectMigrationSchema, sha256 } from './migration-schema.ts';
import { assertRuntimeTableAccess, assertSafeRuntimeRole, grantRuntimeAccess } from './migration-privileges.ts';
import { verifyRevocationData, type RevocationHistoryEvidence } from './migration-revocations.ts';

type Migration = (typeof cinemaCoreMigrationManifest)[number];

export interface LegacyMigrationEvidence {
  database: string;
  revocationHistory?: RevocationHistoryEvidence;
  migrations: LegacyMigrationProof[];
}

interface LegacyMigrationProof {
  id: string;
  checksum: string;
  source: string;
  appliedAt?: string;
}

type LedgerLayout = 'absent' | 'legacy' | 'previous' | 'versioned';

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
    const sql = await readFile(new URL(`../db/migrations/${entry.id}`, import.meta.url));
    if (sha256(sql) !== entry.checksum) throw new Error(`Migration file checksum mismatch for ${entry.id}.`);
    return { entry, sql: sql.toString('utf8') };
  }));
}

async function readLedger(client: PoolClient): Promise<{ layout: LedgerLayout; rows: Map<string, LedgerRow> }> {
  const fingerprint = await inspectMigrationSchema(client, ledgerTable);
  if (!fingerprint) return { layout: 'absent', rows: new Map<string, LedgerRow>() };
  const legacy = fingerprint === legacyLedgerFingerprint;
  const previous = fingerprint === previousVersionedLedgerFingerprint;
  if (!legacy && !previous && fingerprint !== versionedLedgerFingerprint) {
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
    layout: legacy ? 'legacy' : previous ? 'previous' : 'versioned',
    rows: new Map(result.rows.map((row) => [row.id, row])),
  };
}

async function inspectHistory(client: PoolClient, ledger: Awaited<ReturnType<typeof readLedger>>) {
  const untracked: Migration[] = [];
  let missingEarlierVersion = false;
  for (const entry of cinemaCoreMigrationManifest) {
    const row = ledger.rows.get(entry.id);
    const fingerprint = await inspectMigrationSchema(client, entry.tables, 'routines' in entry ? entry.routines : undefined);
    const legacyLayout = ledger.layout === 'absent' || ledger.layout === 'legacy';
    const unledgeredIdentity = !row && fingerprint && entry.id === identityMigration && legacyLayout;
    if (row || fingerprint) {
      if (fingerprint !== entry.schemaFingerprint || (!row && !unledgeredIdentity)) {
        throw new Error(`Partial or unexpected schema fingerprint for ${entry.id}.`);
      }
      // 0004 ran independently before cutover and is the only allowed historical gap.
      const adoptedIdentity = entry.id === identityMigration && row?.legacy_source;
      if (missingEarlierVersion && !unledgeredIdentity && !adoptedIdentity) {
        throw new Error(`Cinema Core migration ledger sequence gap before ${entry.id}.`);
      }
      if (legacyLayout) untracked.push(entry);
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
): Promise<Map<string, LegacyMigrationProof>> {
  if (!evidence && untracked.length === 0) return new Map();
  if (!evidence) throw new Error('Cinema Core legacy evidence is required before adoption.');
  const { rows } = await client.query<{ name: string }>('SELECT current_database() AS name');
  if (evidence.database !== rows[0]?.name) throw new Error('Cinema Core legacy evidence names another database.');
  const declarations = new Map(evidence.migrations.map((entry) => [entry.id, entry]));
  if (declarations.size !== untracked.length || declarations.size !== evidence.migrations.length) {
    throw new Error('Cinema Core legacy evidence must identify exactly the migrations present.');
  }

  const proofs = new Map<string, LegacyMigrationProof>();
  for (const entry of untracked) {
    const proof = declarations.get(entry.id);
    if (!proof?.source.trim()) throw new Error(`Missing legacy evidence source for ${entry.id}.`);
    if (proof.checksum !== entry.checksum) throw new Error(`Legacy evidence checksum mismatch for ${entry.id}.`);
    if (proof.appliedAt !== undefined && entry.id !== identityMigration) {
      throw new Error(`Legacy appliedAt is only accepted for ${identityMigration}.`);
    }
    proofs.set(entry.id, { ...proof, source: proof.source.trim() });
  }
  const identityProof = proofs.get(identityMigration);
  if (identityProof) {
    await client.query(`LOCK TABLE public.core_identity_revocations, public.core_applied_revocation_seqs,
      public.core_revocation_sync_state, public.core_identity_session_revocations IN SHARE MODE`);
    await verifyRevocationData(client, evidence.revocationHistory);
    const recoverySources = [
      evidence.revocationHistory?.trustedReseed?.source,
      ...new Set(evidence.revocationHistory?.prunedSids?.map((entry) => entry.source)),
    ].filter(Boolean);
    identityProof.source = [identityProof.source, ...recoverySources].join(' | ');
  } else if (evidence.revocationHistory) {
    throw new Error('Cinema Core legacy revocation evidence requires legacy migration 0004.');
  }
  return proofs;
}

async function rejectCompetingBookingSchema(client: PoolClient) {
  const relations = cinemaCoreMigrationManifest.flatMap((entry) => [...entry.tables]);
  const routines = cinemaCoreMigrationManifest.flatMap((entry) => 'routines' in entry ? [...entry.routines] : []);
  const { rows } = await client.query<{ competing: boolean }>(`
    WITH application_schemas AS (
      SELECT oid, nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    )
    SELECT EXISTS (
      SELECT 1 FROM pg_class c JOIN application_schemas n ON n.oid = c.relnamespace
      LEFT JOIN pg_index i ON i.indexrelid = c.oid
      LEFT JOIN pg_class indexed ON indexed.oid = i.indrelid
      WHERE c.relname = 'core_schema_migrations'
        OR (starts_with(c.relname, 'booking_') AND (
          n.nspname <> 'public'
          OR NOT (c.relname = ANY($1::text[]) OR COALESCE(indexed.relname = ANY($1::text[]), false))
        ))
      UNION ALL
      SELECT 1 FROM pg_proc p JOIN application_schemas n ON n.oid = p.pronamespace
      WHERE starts_with(p.proname, 'booking_')
        AND (n.nspname <> 'public' OR NOT (p.proname = ANY($2::text[])))
    ) AS competing
  `, [relations, routines]);
  if (rows[0]?.competing) {
    throw new Error('Cinema Core found a competing migration ledger or Booking schema outside the active manifest. Reconcile with the Core owner before continuing.');
  }
}

async function upgradeLedgerLayout(client: PoolClient, layout: Exclude<LedgerLayout, 'versioned'>) {
  if (layout === 'absent') {
    await client.query(`CREATE TABLE public.schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  }
  if (layout !== 'previous') {
    await client.query(`ALTER TABLE public.schema_migrations
      ADD COLUMN version INTEGER,
      ADD COLUMN checksum TEXT,
      ADD COLUMN legacy_source TEXT`);
  }
  await client.query(`ALTER TABLE public.schema_migrations
    ALTER COLUMN applied_at DROP NOT NULL,
    ADD COLUMN adopted_at TIMESTAMPTZ`);
}

async function reconcileLedger(client: PoolClient, evidence: LegacyMigrationEvidence | undefined) {
  await rejectCompetingBookingSchema(client);
  const ledger = await readLedger(client);
  const untracked = await inspectHistory(client, ledger);
  if (ledger.layout === 'versioned') return ledger.rows;
  const previousIdentity = ledger.layout === 'previous' && ledger.rows.get(identityMigration)?.legacy_source;
  // #39 recorded the adoption instant in applied_at. Recheck that prior
  // adoption before reclassifying the timestamp or accepting an original time.
  const pending = previousIdentity ? [byId.get(identityMigration)!] : untracked;
  const proofs = await validateEvidence(client, evidence, pending);
  await upgradeLedgerLayout(client, ledger.layout);

  if (previousIdentity) {
    const proof = proofs.get(identityMigration)!;
    const source = proof.source === previousIdentity ? previousIdentity : `${previousIdentity} | ${proof.source}`;
    await client.query(`UPDATE public.schema_migrations
      SET adopted_at = applied_at, applied_at = $2, legacy_source = $3 WHERE id = $1`,
    [identityMigration, proof.appliedAt ?? null, source]);
  }

  for (const entry of untracked) {
    const proof = proofs.get(entry.id)!;
    if (ledger.rows.has(entry.id)) {
      await client.query(`UPDATE public.schema_migrations
        SET version = $2, checksum = $3, legacy_source = $4 WHERE id = $1`,
      [entry.id, entry.version, entry.checksum, proof.source]);
    } else {
      await client.query(`INSERT INTO public.schema_migrations (id, version, checksum, legacy_source, applied_at, adopted_at)
        VALUES ($1, $2, $3, $4, $5, clock_timestamp())`,
      [entry.id, entry.version, entry.checksum, proof.source, proof.appliedAt ?? null]);
    }
  }
  if (ledger.layout !== 'previous') {
    await client.query(`ALTER TABLE public.schema_migrations
      ALTER COLUMN version SET NOT NULL,
      ALTER COLUMN checksum SET NOT NULL,
      ADD CONSTRAINT schema_migrations_version_key UNIQUE (version),
      ADD CONSTRAINT schema_migrations_version_chk CHECK (version > 0),
      ADD CONSTRAINT schema_migrations_checksum_chk CHECK (checksum ~ '^[0-9a-f]{64}$')`);
  }
  await client.query(`ALTER TABLE public.schema_migrations ADD CONSTRAINT schema_migrations_adoption_chk CHECK (
    (id = '0004_identity_revocations.sql' AND adopted_at IS NOT NULL AND NULLIF(btrim(legacy_source), '') IS NOT NULL
      AND (applied_at IS NULL OR (isfinite(applied_at) AND applied_at <= adopted_at)) AND isfinite(adopted_at))
    OR (applied_at IS NOT NULL AND isfinite(applied_at) AND adopted_at IS NULL
      AND (id <> '0004_identity_revocations.sql' OR legacy_source IS NULL))
  )`);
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
          await client.query('INSERT INTO public.schema_migrations (id, version, checksum, applied_at) VALUES ($1, $2, $3, clock_timestamp())',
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
    await rejectCompetingBookingSchema(client);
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
