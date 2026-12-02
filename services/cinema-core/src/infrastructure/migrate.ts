import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createCinemaCoreDb } from './client.ts';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));
const MIGRATION_LOCK_KEY = 'cinema_core:schema_migrations_v1';

const EXPECTED_0004_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  core_identity_revocations: [
    'user_id',
    'min_valid_session_epoch',
    'last_revocation_seq',
    'revoked_at',
    'synced_at',
  ],
  core_applied_revocation_seqs: [
    'revocation_seq',
    'user_id',
    'min_valid_session_epoch',
    'revoked_session_id',
    'applied_at',
  ],
  core_revocation_sync_state: [
    'singleton_id',
    'sync_health',
    'last_applied_source_seq',
    'last_acked_to_identity_seq',
    'target_source_watermark',
    'last_stream_heartbeat_at',
    'degraded_since',
  ],
  core_identity_session_revocations: [
    'session_id',
    'user_id',
    'last_revocation_seq',
    'revoked_at',
    'retain_until',
  ],
};

function computeNormalizedSha256(sqlText: string): string {
  const normalized = sqlText.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function parseMigrationVersion(filename: string): string {
  const match = /^(\d+)_[a-zA-Z0-9_]+\.sql$/.exec(filename);
  if (!match) {
    throw new Error(`Invalid migration filename "${filename}"; expected <version>_<name>.sql.`);
  }
  return match[1]!;
}

async function verifyPreExisting0004Schema(client: pg.PoolClient): Promise<'absent' | 'valid'> {
  const tableNames = Object.keys(EXPECTED_0004_COLUMNS);
  const regResult = await client.query<{ name: string; reg: string | null }>(
    `SELECT t.name, to_regclass(format('%I.%I', current_schema(), t.name))::text AS reg
     FROM unnest($1::text[]) AS t(name)`,
    [tableNames]
  );

  const presentCount = regResult.rows.filter((r) => r.reg !== null).length;
  if (presentCount === 0) {
    return 'absent';
  }
  if (presentCount !== tableNames.length) {
    throw new Error(
      'Schema verification failed for pre-existing 0004 tables: partial revocation schema detected.'
    );
  }

  const colResult = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = ANY($1::text[])`,
    [tableNames]
  );

  const columnsByTable = new Map<string, Set<string>>();
  for (const row of colResult.rows) {
    const existing = columnsByTable.get(row.table_name) ?? new Set<string>();
    existing.add(row.column_name);
    columnsByTable.set(row.table_name, existing);
  }

  for (const [tableName, expectedCols] of Object.entries(EXPECTED_0004_COLUMNS)) {
    const actual = columnsByTable.get(tableName);
    if (!actual || expectedCols.some((col) => !actual.has(col))) {
      throw new Error(
        `Schema verification failed for pre-existing 0004 table "${tableName}": missing expected columns.`
      );
    }
  }

  const singletonCheck = await client.query<{ singleton_id: number; sync_health: string }>(
    `SELECT singleton_id, sync_health FROM core_revocation_sync_state WHERE singleton_id = 1`
  );
  if (
    singletonCheck.rows.length !== 1 ||
    !['HEALTHY', 'DEGRADED_SYNCING'].includes(singletonCheck.rows[0]!.sync_health)
  ) {
    throw new Error(
      'Schema verification failed for pre-existing 0004 table "core_revocation_sync_state": missing or invalid singleton row.'
    );
  }

  return 'valid';
}

export async function runCinemaCoreMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  if (!databaseUrl) {
    throw new Error('CINEMA_CORE_DATABASE_URL is required to run migrations.');
  }

  const { pool } = createCinemaCoreDb(databaseUrl, 2);
  let client: pg.PoolClient | undefined;
  let lockHeld = false;

  try {
    client = await pool.connect();
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIGRATION_LOCK_KEY]);
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS "core_schema_migrations" (
        "version" varchar(32) PRIMARY KEY,
        "filename" text NOT NULL UNIQUE,
        "checksum_sha256" varchar(64) NOT NULL,
        "adopted_preexisting" boolean NOT NULL DEFAULT false,
        "applied_at" timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);

    const resolvedDir = path.resolve(migrationsFolder);
    const entries = (await fs.readdir(resolvedDir))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    const appliedRows = await client.query<{
      version: string;
      filename: string;
      checksum_sha256: string;
    }>(`SELECT version, filename, checksum_sha256 FROM core_schema_migrations`);
    const appliedByVersion = new Map(appliedRows.rows.map((r) => [r.version, r]));

    for (const filename of entries) {
      const version = parseMigrationVersion(filename);
      const sqlText = await fs.readFile(path.join(resolvedDir, filename), 'utf8');
      const checksum = computeNormalizedSha256(sqlText);
      const existingLedger = appliedByVersion.get(version);

      if (existingLedger) {
        if (existingLedger.checksum_sha256 !== checksum || existingLedger.filename !== filename) {
          throw new Error(
            `Migration checksum mismatch for version ${version} (${filename}): halting without overwriting.`
          );
        }
        continue;
      }

      if (version === '0004') {
        const preExistingStatus = await verifyPreExisting0004Schema(client);
        if (preExistingStatus === 'valid') {
          await client.query('BEGIN');
          try {
            await client.query(
              `INSERT INTO core_schema_migrations (version, filename, checksum_sha256, adopted_preexisting)
               VALUES ($1, $2, $3, true)`,
              [version, filename, checksum]
            );
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
          }
          appliedByVersion.set(version, { version, filename, checksum_sha256: checksum });
          continue;
        }
      }

      const statements = sqlText
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);

      await client.query('BEGIN');
      try {
        for (const stmt of statements) {
          await client.query(stmt);
        }
        await client.query(
          `INSERT INTO core_schema_migrations (version, filename, checksum_sha256, adopted_preexisting)
           VALUES ($1, $2, $3, false)`,
          [version, filename, checksum]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }

      appliedByVersion.set(version, { version, filename, checksum_sha256: checksum });
    }
  } finally {
    if (client && lockHeld) {
      await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIGRATION_LOCK_KEY]).catch(
        () => undefined
      );
    }
    client?.release();
    await pool.end();
  }
}
