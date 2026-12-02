import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { createNotificationDb } from './client.ts';
import { runInPgTransaction } from './pg-tx.ts';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));
const SAFE_PG_IDENTIFIER_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export async function ensureNotificationDatabaseExists(databaseUrl: string): Promise<void> {
  const targetUrl = new URL(databaseUrl);
  const dbName = targetUrl.pathname.replace(/^\/+/, '');
  if (!SAFE_PG_IDENTIFIER_REGEX.test(dbName)) {
    throw new Error(`Unsafe notification database identifier "${dbName}".`);
  }

  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = '/postgres';
  const adminPool = new pg.Pool({ connectionString: adminUrl.toString(), max: 1 });
  try {
    const exists = await adminPool.query<{ ok: number }>(
      'SELECT 1 AS ok FROM pg_database WHERE datname = $1',
      [dbName]
    );
    if ((exists.rowCount ?? 0) === 0) {
      await adminPool.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await adminPool.end();
  }
}

export async function runNotificationMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  if (!databaseUrl) {
    throw new Error('NOTIFICATION_DATABASE_URL is required to run migrations.');
  }

  const { pool } = createNotificationDb(databaseUrl, 2);
  try {
    const entries = (await fs.readdir(path.resolve(migrationsFolder)))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    await runInPgTransaction(pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('notification:password-recovery-migrations'))");
      await client.query('CREATE SCHEMA IF NOT EXISTS password_recovery');
      // A-05 previously created these tables in public. A-02 uses different table layouts.
      const legacy = await client.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'email_dispatch_intents' AND column_name = 'claim_check_id'`
      );
      if (legacy.rowCount) {
        await client.query(`
          ALTER TABLE public.email_dispatch_intents SET SCHEMA password_recovery;
          ALTER TABLE IF EXISTS public.email_delivery_attempts SET SCHEMA password_recovery;
          ALTER TABLE IF EXISTS public.email_webhook_events SET SCHEMA password_recovery;
          ALTER TABLE IF EXISTS public.unmatched_webhook_audit SET SCHEMA password_recovery;
        `);
      }
      for (const filename of entries) {
        const sqlText = await fs.readFile(path.join(path.resolve(migrationsFolder), filename), 'utf8');
        const statements = sqlText
          .split('--> statement-breakpoint')
          .map((statement) => statement.trim())
          .filter(Boolean);
        for (const statement of statements) {
          await client.query(statement);
        }
      }
    });
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  const url = process.env.NOTIFICATION_DATABASE_URL ?? '';
  if (!url) {
    throw new Error('NOTIFICATION_DATABASE_URL is required.');
  }
  if (process.env.ENSURE_NOTIFICATION_DB === 'true' && process.env.NODE_ENV !== 'production') {
    await ensureNotificationDatabaseExists(url);
  }
  await runNotificationMigrations(url);
  console.info(JSON.stringify({ component: 'notification-migrate', step: 'completed', outcome: 'ok' }));
}
