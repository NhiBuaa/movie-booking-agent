import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertSafeTestDatabaseUrl } from './environment.ts';
import { seedIdentityFixtures } from './seed.ts';

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run dev account seeding when NODE_ENV=production.');
  }

  const databaseUrl = process.env.IDENTITY_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
  assertSafeTestDatabaseUrl(databaseUrl);

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const existing = await pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM "users"');
    if ((existing.rows[0]?.cnt ?? 0) > 0) {
      console.info(JSON.stringify({ component: 'identity-seed', step: 'skipped', reason: 'users_not_empty' }));
      return;
    }
  } finally {
    await pool.end();
  }

  await seedIdentityFixtures(databaseUrl);
  console.info(JSON.stringify({ component: 'identity-seed', step: 'seeded', outcome: 'ok' }));
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution || process.argv[1]?.endsWith('seed-cli.ts')) {
  await main();
}
