import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCinemaCoreDb } from './client.ts';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));

export async function runCinemaCoreMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  if (!databaseUrl) {
    throw new Error('CINEMA_CORE_DATABASE_URL is required to run migrations.');
  }

  const { pool } = createCinemaCoreDb(databaseUrl, 2);
  try {
    const entries = (await fs.readdir(path.resolve(migrationsFolder)))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const filename of entries) {
      const sqlText = await fs.readFile(path.join(path.resolve(migrationsFolder), filename), 'utf8');
      const statements = sqlText
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const stmt of statements) {
        await pool.query(stmt);
      }
    }
  } finally {
    await pool.end();
  }
}
