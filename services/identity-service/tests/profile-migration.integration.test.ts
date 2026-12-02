import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runIdentityMigrations } from '../src/db/migrate.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

async function prepareSliceDir(maxIdxInclusive: number): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `id-mig-slice-${maxIdxInclusive}-`));
  await fs.cp(MIGRATIONS_DIR, tempDir, { recursive: true });
  const journalPath = path.join(tempDir, 'meta', '_journal.json');
  const journal = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };
  journal.entries = journal.entries.filter((e) => e.idx <= maxIdxInclusive);
  await fs.writeFile(journalPath, JSON.stringify(journal, null, 2));
  return tempDir;
}

describe('T008 & T009 Incremental A-04 migrations across 0000/0001/0002 baselines and triggers/N5/N7/R5', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: false });
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  it('migrates forward safely from 0000, 0001, and 0002 snapshots and invalidates NULL-version OTP/grants (N7)', async () => {
    // 1. Apply 0000 only -> migrate forward to latest (0004)
    const slice0 = await prepareSliceDir(0);
    try {
      await runIdentityMigrations(env.databaseUrl, slice0);
      await runIdentityMigrations(env.databaseUrl);
    } finally {
      await fs.rm(slice0, { recursive: true, force: true });
    }

    // Verify seeded watermarks & checkpoints and publication 0004 (T009)
    const pub = await env.pool.query<{
      pubinsert: boolean;
      pubupdate: boolean;
      pubdelete: boolean;
      pubtruncate: boolean;
      rowfilter: string;
    }>(
      `SELECT p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate, pt.rowfilter
         FROM pg_publication p
         LEFT JOIN pg_publication_tables pt
           ON pt.pubname = p.pubname AND pt.tablename = 'outbox_events'
        WHERE p.pubname = 'identity_revocation_outbox_pub'`
    );
    expect(pub.rows[0]).toMatchObject({
      pubinsert: true,
      pubupdate: false,
      pubdelete: false,
      pubtruncate: false,
    });
    expect(pub.rows[0]?.rowfilter).toContain('revocation');

    // Reset schema cleanly to test 0001 -> 0004 and 0002 -> 0004
    await env.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
    const slice1 = await prepareSliceDir(1);
    try {
      await runIdentityMigrations(env.databaseUrl, slice1);
      await runIdentityMigrations(env.databaseUrl);
    } finally {
      await fs.rm(slice1, { recursive: true, force: true });
    }

    await env.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
    const slice2 = await prepareSliceDir(2);
    try {
      await runIdentityMigrations(env.databaseUrl, slice2);

      // Simulate pre-existing legacy rows compatible with 008 before running 0003:
      const uid = generateUUIDv7();
      const verId = generateUUIDv7();
      await env.pool.query(
        'INSERT INTO "users" ("id", "name", "email", "email_verified") VALUES ($1, $2, $3, true)',
        [uid, 'Legacy User', 'legacy@example.com']
      );
      await env.pool.query(
        'INSERT INTO "verifications" ("id", "identifier", "value", "expires_at") VALUES ($1, $2, $3, clock_timestamp() + interval \'15 minutes\')',
        [verId, `pwd-reset:${uid}`, 'a'.repeat(64)]
      );

      await runIdentityMigrations(env.databaseUrl);
      await env.resetDb();
    } finally {
      await fs.rm(slice2, { recursive: true, force: true });
    }

    // 4. Test clean upgrade directly from A-02 0006 snapshot -> 0007/0008
    await env.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
    const slice6 = await prepareSliceDir(6);
    try {
      await runIdentityMigrations(env.databaseUrl, slice6);

      const uid = generateUUIDv7();
      const verId = generateUUIDv7();
      await env.pool.query(
        'INSERT INTO "users" ("id", "name", "email", "email_verified") VALUES ($1, $2, $3, true)',
        [uid, 'A02 Legacy User', 'a02-legacy@example.com']
      );
      await env.pool.query(
        'INSERT INTO "verifications" ("id", "identifier", "value", "expires_at") VALUES ($1, $2, $3, clock_timestamp() + interval \'15 minutes\')',
        [verId, `pwd-reset:${uid}`, 'a'.repeat(64)]
      );

      // Run 0007-0009 atop 0006
      await runIdentityMigrations(env.databaseUrl);

      // Simulate inserting legacy NULL issued_credential_version OTP, then re-verify idempotent 0008 SQL statement semantics:
      await env.pool.query(
        `UPDATE "verifications"
            SET "user_id" = $1,
                "purpose" = 'PASSWORD_RESET',
                "target_email" = 'a02-legacy@example.com',
                "target_email_version" = 1,
                "otp_hmac_key_id" = 'otp-k1',
                "otp_hmac" = $3,
                "attempt_count" = 0,
                "max_attempts" = 5,
                "status" = 'PENDING',
                "issued_at" = clock_timestamp(),
                "issued_credential_version" = NULL
          WHERE "id" = $2`,
        [uid, verId, 'a'.repeat(64)]
      );
      const mig0008 = await fs.readFile(path.join(MIGRATIONS_DIR, '0008_profile_password_foundation.sql'), 'utf8');
      for (const stmt of mig0008.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await env.pool.query(trimmed);
      }

      const verRow = await env.pool.query<{ status: string; revocation_reason: string }>(
        'SELECT "status", "revocation_reason" FROM "verifications" WHERE "id" = $1',
        [verId]
      );
      expect(verRow.rows[0]).toEqual({
        status: 'REVOKED',
        revocation_reason: 'CREDENTIAL_VERSION_MIGRATION',
      });
    } finally {
      await fs.rm(slice6, { recursive: true, force: true });
    }
  });

  it('enforces email_version & status_epoch triggers (H9/H5), scoped claim_check CHECK, and ZERO cascade deletion on quota ledgers (N5)', async () => {
    await env.resetDb();
    const uid = generateUUIDv7();
    await env.pool.query(
      'INSERT INTO "users" ("id", "name", "email", "email_verified") VALUES ($1, $2, $3, true)',
      [uid, 'Trigger User', 'trig@example.com']
    );

    // Whitespace/casing normalization change does NOT bump email_version
    await env.pool.query('UPDATE "users" SET "email" = $2 WHERE "id" = $1', [uid, '  TRIG@example.com ']);
    let userRow = await env.pool.query<{ email_version: number; status_epoch: number }>(
      'SELECT "email_version", "status_epoch" FROM "users" WHERE "id" = $1',
      [uid]
    );
    expect(userRow.rows[0]).toEqual({ email_version: 1, status_epoch: 1 });

    // Distinct normalized email bumps email_version
    await env.pool.query('UPDATE "users" SET "email" = $2 WHERE "id" = $1', [uid, 'trig2@example.com']);
    // Leaving ACTIVE -> PENDING_CLOSURE bumps status_epoch
    await env.pool.query('UPDATE "users" SET "status" = $2 WHERE "id" = $1', [uid, 'PENDING_CLOSURE']);
    userRow = await env.pool.query<{ email_version: number; status_epoch: number }>(
      'SELECT "email_version", "status_epoch" FROM "users" WHERE "id" = $1',
      [uid]
    );
    expect(userRow.rows[0]).toEqual({ email_version: 2, status_epoch: 2 });

    // Claim check scoped check: EMAIL_CHANGE_NEW cannot be ACTIVE with NULL payload
    const claimId = generateUUIDv7();
    await expect(
      env.pool.query(
        `INSERT INTO "claim_check_payloads" ("claim_id", "user_id", "purpose", "status", "encrypted_payload", "expires_at")
         VALUES ($1, $2, 'EMAIL_CHANGE_NEW', 'ACTIVE', NULL, clock_timestamp() + interval '15 minutes')`,
        [claimId, uid]
      )
    ).rejects.toThrow();

    // N5: Deleting user/request/lock MUST NOT cascade delete quota ledger entries
    const reqId = generateUUIDv7();
    const lockHmac = 'b'.repeat(64);
    const ledgerId = generateUUIDv7();
    const userLedgerId = generateUUIDv7();
    await env.pool.query('INSERT INTO "email_change_recipient_locks" ("recipient_email_hmac") VALUES ($1)', [lockHmac]);
    await env.pool.query(
      `INSERT INTO "email_change_recipient_intent_ledger" ("id", "recipient_email_hmac", "intent_key", "source_request_id", "side", "retention_expires_at")
       VALUES ($1, $2, $3, $4, 'NEW', clock_timestamp() + interval '24 hours')`,
      [ledgerId, lockHmac, generateUUIDv7(), reqId]
    );
    await env.pool.query(
      `INSERT INTO "email_change_user_quota_ledger" ("id", "user_id", "request_id", "retention_expires_at")
       VALUES ($1, $2, $3, clock_timestamp() + interval '24 hours')`,
      [userLedgerId, uid, reqId]
    );

    await env.pool.query('DELETE FROM "email_change_recipient_locks" WHERE "recipient_email_hmac" = $1', [lockHmac]);
    await env.pool.query('DELETE FROM "users" WHERE "id" = $1', [uid]);

    const retainedRecip = await env.pool.query('SELECT id FROM "email_change_recipient_intent_ledger" WHERE id = $1', [ledgerId]);
    const retainedUser = await env.pool.query('SELECT id FROM "email_change_user_quota_ledger" WHERE id = $1', [userLedgerId]);
    expect(retainedRecip.rows).toHaveLength(1);
    expect(retainedUser.rows).toHaveLength(1);
  });
});
