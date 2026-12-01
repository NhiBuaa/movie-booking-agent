import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { resolveNotificationDatabaseUrl } from '../config.ts';
import { createNotificationDb } from './client.ts';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function runNotificationMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  if (!databaseUrl) {
    throw new Error('NOTIFICATION_DATABASE_URL is required to run migrations.');
  }

  const { pool, db } = createNotificationDb(databaseUrl, 2);
  try {
    await migrate(db, { migrationsFolder: path.resolve(migrationsFolder) });
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  await runNotificationMigrations(resolveNotificationDatabaseUrl(process.env));
}
