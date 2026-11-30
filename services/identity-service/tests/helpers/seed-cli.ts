import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { assertSafeTestDatabaseUrl } from './environment.ts';
import { seedIdentityFixtures } from './seed.ts';

async function seedOptionalDevRealEmailUser(databaseUrl: string): Promise<void> {
  const rawEmail = process.env.DEV_SEED_TEST_EMAIL?.trim().toLowerCase();
  if (!rawEmail) return;

  const rawPassword = process.env.DEV_SEED_TEST_PASSWORD ?? 'correct horse battery staple';
  const storedHash = await hashNewCustomerPassword(rawPassword);

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await pool.query('BEGIN');
    const insertedUser = await pool.query<{ id: string }>(
      `INSERT INTO "users" ("id", "name", "email", "email_verified", "status")
       VALUES ($1::uuid, 'Dev Real Email Tester', $2::text, true, 'ACTIVE')
       ON CONFLICT ("email") DO NOTHING
       RETURNING "id"`,
      [generateUUIDv7(), rawEmail]
    );
    const createdUserId = insertedUser.rows[0]?.id;
    if (createdUserId) {
      await pool.query(
        `INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash")
         VALUES ($1::uuid, $2::uuid, 'credential', $2::uuid, $3::text)`,
        [generateUUIDv7(), createdUserId, storedHash]
      );
      console.info(JSON.stringify({ component: 'identity-seed', step: 'seeded_optional_dev_user', outcome: 'ok' }));
    }
    await pool.query('COMMIT');
  } catch (err) {
    await pool.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run dev account seeding when NODE_ENV=production.');
  }

  const databaseUrl = process.env.IDENTITY_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
  assertSafeTestDatabaseUrl(databaseUrl);

  let usersEmpty = false;
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const existing = await pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM "users"');
    usersEmpty = (existing.rows[0]?.cnt ?? 0) === 0;
  } finally {
    await pool.end();
  }

  if (usersEmpty) {
    await seedIdentityFixtures(databaseUrl);
    console.info(JSON.stringify({ component: 'identity-seed', step: 'seeded', outcome: 'ok' }));
  } else {
    console.info(JSON.stringify({ component: 'identity-seed', step: 'skipped', reason: 'users_not_empty' }));
  }

  await seedOptionalDevRealEmailUser(databaseUrl);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution || process.argv[1]?.endsWith('seed-cli.ts')) {
  await main();
}
