import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { z } from 'zod';
import { runCinemaCoreMigrations } from '../infrastructure/migrate.ts';
import { revocationHistorySchema } from '../infrastructure/migration-revocations.ts';

const legacyEvidenceSchema = z.strictObject({
  database: z.string().min(1),
  revocationHistory: revocationHistorySchema.optional(),
  migrations: z.array(z.strictObject({
    id: z.string().min(1),
    checksum: z.string().regex(/^[0-9a-f]{64}$/),
    source: z.string().trim().min(1),
    appliedAt: z.iso.datetime({ offset: true }).optional(),
  })),
});

async function main() {
  const seed = process.env.SEED_D01_FIXTURES === 'true';
  if (seed && process.env.NODE_ENV !== 'development') {
    throw new Error('SEED_D01_FIXTURES requires NODE_ENV=development.');
  }
  // Keep the historical CLI variable for local callers. Compose passes a distinct migration DSN.
  const databaseUrl = process.env.CINEMA_CORE_MIGRATION_DATABASE_URL ?? process.env.CINEMA_CORE_DATABASE_URL;
  if (!databaseUrl) throw new Error('CINEMA_CORE_MIGRATION_DATABASE_URL or CINEMA_CORE_DATABASE_URL is required.');

  const evidencePath = process.env.CINEMA_CORE_LEGACY_MIGRATION_EVIDENCE_FILE;
  const evidence = evidencePath
    ? legacyEvidenceSchema.parse(JSON.parse(await readFile(evidencePath, 'utf8')))
    : undefined;
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const applied = await runCinemaCoreMigrations(pool, evidence, {
      runtimeRole: process.env.CINEMA_CORE_RUNTIME_DB_ROLE,
    });
    console.log('[cinema-core] Migrations applied:', applied);
    if (seed) {
      const { seedCinemaCoreDiscoveryFixtures } = await import('./seed.ts');
      await seedCinemaCoreDiscoveryFixtures(pool);
      console.log('[cinema-core] D-01 discovery seed verified.');
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
