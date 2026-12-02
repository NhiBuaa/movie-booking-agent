import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { closePoolAndWait, createIdentityDb } from './client.ts';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function runIdentityMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  if (!databaseUrl) {
    throw new Error('IDENTITY_DATABASE_URL is required to run migrations.');
  }

  const { pool, db } = createIdentityDb(databaseUrl, 2);
  try {
    const legacy = await pool.query<{ present: boolean }>(
      `SELECT to_regclass('password_recovery_intake_requests') IS NOT NULL
         AND to_regclass('password_recovery_claim_check_payloads') IS NULL
         AND to_regclass('email_change_requests') IS NULL
         AND EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'claim_check_payloads' AND column_name = 'reference_id'
         ) AS present`
    );
    if (legacy.rows[0]?.present) {
      throw new Error(
        'Found a pre-merge password recovery schema. Preserve that database and use a new isolated dev database for the merged Identity migrations.'
      );
    }
    await migrate(db, { migrationsFolder: path.resolve(migrationsFolder) });
  } finally {
    await closePoolAndWait(pool);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const url = process.env.IDENTITY_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
  await runIdentityMigrations(url);
}
