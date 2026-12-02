import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runCatalogMigrations(pool: Pool): Promise<string[]> {
  const migrationsDir = path.join(__dirname, 'migrations');
  const migrationFiles = ['0001_discovery.sql'];
  const applied: string[] = [];

  const client: PoolClient = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    for (const fileName of migrationFiles) {
      const existing = await client.query(
        'SELECT 1 FROM schema_migrations WHERE id = $1',
        [fileName],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await readFile(path.join(migrationsDir, fileName), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [
          fileName,
        ]);
        await client.query('COMMIT');
        applied.push(fileName);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }

  return applied;
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('migrate.ts');

if (isMainModule) {
  const databaseUrl = process.env.CATALOG_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('CATALOG_DATABASE_URL is required to run catalog migrations.');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const applied = await runCatalogMigrations(pool);
    console.log('[catalog-service] Migrations applied:', applied);
    if (process.env.SEED_D01_FIXTURES === 'true') {
      const { seedCatalogDiscoveryFixtures } = await import('./seed.ts');
      await seedCatalogDiscoveryFixtures(pool);
      console.log('[catalog-service] D-01 discovery seed verified.');
    }
  } finally {
    await pool.end();
  }
}
