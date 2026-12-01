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
