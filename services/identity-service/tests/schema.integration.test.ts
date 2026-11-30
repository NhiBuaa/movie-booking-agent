import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runIdentityMigrations } from '../src/db/migrate.ts';
import * as schema from '../src/db/schema.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import {
  assertSafeTestDatabaseUrl,
  startIsolatedIdentityEnvironment,
  type IsolatedIdentityEnv,
} from './helpers/environment.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

describe('T010 Isolated PostgreSQL + Redis schema, constraints, and migration recovery', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    // Start blank database first to explicitly test missing-schema failure and migration rollback
    env = await startIsolatedIdentityEnvironment({ migrate: false });
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  it('rejects non-test database URLs before seeding or migration resets', () => {
    expect(() => assertSafeTestDatabaseUrl('postgresql://user:pass@localhost:5432/postgres')).toThrow(/Refusing/);
    expect(() => assertSafeTestDatabaseUrl('postgresql://user:pass@localhost:5432/cinema_prod')).toThrow(/Refusing/);
    expect(() => assertSafeTestDatabaseUrl('postgresql://user:pass@localhost:5432/identity_test')).not.toThrow();
  });

  it('fails closed when schema is missing and rolls back failed migration without partial DDL', async () => {
    await expect(env.pool.query('SELECT id FROM "users" LIMIT 1')).rejects.toThrow(/users/);

    // Copy real migrations + append a deliberately broken transactional SQL step in an isolated temp folder
    const tempMigrations = await fs.mkdtemp(path.join(os.tmpdir(), 'identity-mig-fail-'));
    try {
      await fs.cp(MIGRATIONS_DIR, tempMigrations, { recursive: true });
      const journalPath = path.join(tempMigrations, 'meta', '_journal.json');
      const journal = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
        version: string;
        dialect: string;
        entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
      };
      const nextIdx = journal.entries.length;
      const brokenTag = `${String(nextIdx).padStart(4, '0')}_broken_test_migration`;
      journal.entries.push({
        idx: nextIdx,
        version: '7',
        when: Date.now() + 1000,
        tag: brokenTag,
        breakpoints: true,
      });
      await fs.writeFile(journalPath, JSON.stringify(journal, null, 2));
      await fs.writeFile(
        path.join(tempMigrations, `${brokenTag}.sql`),
        'CREATE TABLE "ephemeral_partial" ("id" uuid PRIMARY KEY);--> statement-breakpoint\nTHIS IS INVALID SQL TO TRIGGER ROLLBACK;'
      );

      await expect(runIdentityMigrations(env.databaseUrl, tempMigrations)).rejects.toThrow();

      // Verify transactional rollback: neither ephemeral_partial nor users table remained committed
      const res = await env.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
      );
      expect(res.rows.map((r) => r.table_name)).not.toContain('ephemeral_partial');
      expect(res.rows.map((r) => r.table_name)).not.toContain('users');
    } finally {
      await fs.rm(tempMigrations, { recursive: true, force: true });
    }
  });

  it('applies T005/T006 migrations, verifies snapshot recovery, 007 DDL compat, and Better Auth schema validation', async () => {
    await runIdentityMigrations(env.databaseUrl);
    await env.snapshotDb('clean_migrated_baseline');

    const db = drizzle(env.pool, { schema });
    const auth = betterAuth({
      baseURL: 'http://127.0.0.1:4010',
      secret: 'test-better-auth-secret-minimum-32-chars!!',
      database: drizzleAdapter(db, {
        provider: 'pg',
        usePlural: true,
        schema,
      }),
      advanced: {
        database: {
          generateId: () => generateUUIDv7(),
          validateSchema: true,
        },
      },
      emailAndPassword: {
        enabled: true,
        disableSignUp: true,
      },
      user: {
        additionalFields: {
          status: { type: 'string', required: false, defaultValue: 'ACTIVE', input: false, returned: true },
          phoneNumber: { type: 'string', required: false, input: false, returned: false },
        },
      },
      account: {
        additionalFields: {
          passwordCompromisedAt: { type: 'date', required: false, input: false, returned: false },
        },
      },
      session: {
        disableSessionRefresh: true,
        cookieCache: { enabled: false },
        additionalFields: {
          mode: { type: 'string', required: true, input: false, returned: true },
          absoluteExpiresAt: { type: 'date', required: true, input: false, returned: true },
          lastActivityAt: { type: 'date', required: true, input: false, returned: false },
          idleExpiresAt: { type: 'date', required: true, input: false, returned: false },
        },
      },
    });

    // Trigger Better Auth runtime context + Drizzle schema validator (throws on any schema mismatch)
    await expect(auth.api.getSession({ headers: new Headers() })).resolves.toBeNull();

    // Verify PostgreSQL columns match reconciled 005/006/007 DDL (no users.role, no sessions.revoked_at, accounts.password_hash exists)
    const colsResult = await env.pool.query<{ table_name: string; column_name: string; data_type: string }>(
      "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'"
    );
    const byTable = new Map<string, Map<string, string>>();
    for (const row of colsResult.rows) {
      if (!byTable.has(row.table_name)) byTable.set(row.table_name, new Map());
      byTable.get(row.table_name)!.set(row.column_name, row.data_type);
    }

    expect(byTable.get('users')?.get('id')).toBe('uuid');
    expect(byTable.get('users')?.has('role')).toBe(false);
    expect(byTable.get('accounts')?.has('password_hash')).toBe(true);
    expect(byTable.get('accounts')?.has('password_compromised_at')).toBe(true);
    expect(byTable.get('user_role_assignments')?.has('assigned_at')).toBe(true);
    expect(byTable.get('outbox_events')?.get('id')).toBe('uuid');
    expect(byTable.get('outbox_events')?.get('payload')).toBe('jsonb');
    expect(byTable.get('sessions')?.has('revoked_at')).toBe(false);
    expect(byTable.get('sessions')?.get('mode')).toBe('text');

    // Insert via 007-style omitted status (tests DEFAULT 'ACTIVE') and user_role_assignments
    const userId = generateUUIDv7();
    const accountId = generateUUIDv7();
    await env.pool.query(
      'INSERT INTO "users" ("id", "name", "email", "email_verified", "phone_number") VALUES ($1, $2, $3, $4, $5)',
      [userId, '007 Registrant', 'reg007@test.cinora.local', true, '+84901234567']
    );
    await env.pool.query(
      'INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash") VALUES ($1, $2, $3, $4, $5)',
      [accountId, userId, 'credential', userId, '$argon2id$v=19$m=65536,t=3,p=1$fake$hash']
    );
    await env.pool.query(
      'INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id") VALUES ($1, $2, $3, NULL)',
      [generateUUIDv7(), userId, 'CUSTOMER']
    );

    const insertedUser = await env.pool.query<{ status: string }>('SELECT status FROM "users" WHERE id = $1', [userId]);
    expect(insertedUser.rows[0]?.status).toBe('ACTIVE');

    // Enforce CHECK & UNIQUE constraints (including partial + canonical phone uniqueness)
    await expect(
      env.pool.query('INSERT INTO "users" ("id", "name", "email", "status") VALUES ($1, $2, $3, $4)', [
        generateUUIDv7(),
        'Bad Status',
        'bad-status@test.cinora.local',
        'UNKNOWN_STATE',
      ])
    ).rejects.toThrow();

    // Multiple NULL phone numbers remain permitted (phone is optional)
    await env.pool.query('INSERT INTO "users" ("id", "name", "email", "phone_number") VALUES ($1, $2, $3, NULL)', [
      generateUUIDv7(),
      'No Phone 1',
      'nophone1@test.cinora.local',
    ]);
    await env.pool.query('INSERT INTO "users" ("id", "name", "email", "phone_number") VALUES ($1, $2, $3, NULL)', [
      generateUUIDv7(),
      'No Phone 2',
      'nophone2@test.cinora.local',
    ]);

    // Exact duplicate phone rejected with SQLSTATE 23505
    await expect(
      env.pool.query('INSERT INTO "users" ("id", "name", "email", "phone_number") VALUES ($1, $2, $3, $4)', [
        generateUUIDv7(),
        'Dup E164 Phone',
        'dup-e164@test.cinora.local',
        '+84901234567',
      ])
    ).rejects.toMatchObject({ code: '23505' });

    // Equivalent domestic `0...` vs existing `+84...` phone ALSO rejected by canonical unique index
    await expect(
      env.pool.query('INSERT INTO "users" ("id", "name", "email", "phone_number") VALUES ($1, $2, $3, $4)', [
        generateUUIDv7(),
        'Dup Domestic Phone',
        'dup-domestic@test.cinora.local',
        '0901234567',
      ])
    ).rejects.toMatchObject({ code: '23505' });

    await expect(
      env.pool.query(
        'INSERT INTO "sessions" ("id", "expires_at", "token", "user_id", "mode", "absolute_expires_at", "last_activity_at", "idle_expires_at") VALUES ($1, NOW() + interval \'10 days\', $2, $3, $4, NOW() + interval \'1 day\', NOW(), NOW() + interval \'10 days\')',
        [generateUUIDv7(), 'tok-bad-deadline', userId, 'STANDARD']
      )
    ).rejects.toThrow();

    // Restore DB snapshot and confirm transient rows were removed cleanly
    await env.restoreDbSnapshot('clean_migrated_baseline');
    const afterRestore = await env.pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM "users"');
    expect(afterRestore.rows[0]?.count).toBe('0');

    // Verify isolated Redis connectivity & cleanup
    expect(await env.redis.ping()).toBe('PONG');
    await env.redis.set('identity:test:probe', '1', 'EX', 10);
    expect(await env.redis.get('identity:test:probe')).toBe('1');
    await env.resetDb();
    expect(await env.redis.get('identity:test:probe')).toBeNull();
  });
});
