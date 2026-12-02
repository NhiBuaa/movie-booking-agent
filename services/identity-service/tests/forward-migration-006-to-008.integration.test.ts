import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { closePoolAndWait, trackPoolClients } from '../src/db/client.ts';
import { runIdentityMigrations } from '../src/db/migrate.ts';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

async function createStagedMigrationsDir(upToIdx: 0 | 1 | 2 | 3 | 6 | 7): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ident-mig-${upToIdx}-`));
  const journalRaw = await fs.readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8');
  const journal = JSON.parse(journalRaw) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };

  const subsetEntries = journal.entries.filter((e) => e.idx <= upToIdx);
  await fs.mkdir(path.join(dir, 'meta'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries: subsetEntries }, null, 2),
    'utf8'
  );

  for (const entry of subsetEntries) {
    const filename = `${entry.tag}.sql`;
    await fs.copyFile(path.join(DRIZZLE_DIR, filename), path.join(dir, filename));
  }
  return dir;
}

async function dropDatabaseGracefully(adminPool: pg.Pool, dbName: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const res = await adminPool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName]
    );
    if ((res.rows[0]?.cnt ?? 0) === 0) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}

describe('T008 — Forward migration to 0007 & PostgreSQL invariants', () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('identity_mig_test')
      .withUsername('identity_test')
      .withPassword('identity_test_pass')
      .start();
    adminPool = trackPoolClients(new pg.Pool({ connectionString: container.getConnectionUri() }));
  }, 60_000);

  afterAll(async () => {
    if (adminPool) await closePoolAndWait(adminPool);
    await container?.stop();
  }, 30_000);

  async function withEphemeralDb(dbName: string, fn: (dbUrl: string, pool: pg.Pool) => Promise<void>) {
    await dropDatabaseGracefully(adminPool, dbName);
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const baseUrl = new URL(container.getConnectionUri());
    baseUrl.pathname = `/${dbName}`;
    const dbUrl = baseUrl.toString();
    const pool = trackPoolClients(new pg.Pool({ connectionString: dbUrl }));
    try {
      await fn(dbUrl, pool);
    } finally {
      await closePoolAndWait(pool);
      await dropDatabaseGracefully(adminPool, dbName);
    }
  }

  it.each([0, 1, 2, 3] as const)(
    'migrates cleanly forward from baseline 000%i snapshot to 0007 preserving A-01/A-03 rows',
    async (startIdx) => {
      const stagedStartDir = await createStagedMigrationsDir(startIdx);
      const stagedFullDir = await createStagedMigrationsDir(7);

      try {
        await withEphemeralDb(`test_mig_from_${startIdx}`, async (dbUrl, pool) => {
          await runIdentityMigrations(dbUrl, stagedStartDir);

          // Seed baseline 006 rows (users, accounts, sessions, verifications BETTER_AUTH)
          const userId = '01937654-0000-7000-8000-000000000101';
          await pool.query(
            `INSERT INTO users (id, name, email, email_verified, status)
             VALUES ($1, 'Khách Hàng 006', 'legacy006@example.com', true, 'ACTIVE')`,
            [userId]
          );
          await pool.query(
            `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
             VALUES ('01937654-0000-7000-8000-000000000102', $1::text, 'credential', $1::uuid, '$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$hash')`,
            [userId]
          );
          if (startIdx >= 1) {
            await pool.query(
              `INSERT INTO sessions (id, token, expires_at, user_id, mode, absolute_expires_at, last_activity_at, idle_expires_at)
               VALUES ('01937654-0000-7000-8000-000000000103', 'tok_006_preserved', clock_timestamp() + interval '1 hour', $1, 'STANDARD', clock_timestamp() + interval '12 hours', clock_timestamp(), clock_timestamp() + interval '30 minutes')`,
              [userId]
            );
          }
          await pool.query(
            `INSERT INTO verifications (id, identifier, value, expires_at)
             VALUES ('01937654-0000-7000-8000-000000000104', 'ba:identifier', 'ba_val', clock_timestamp() + interval '1 hour')`
          );
          if (startIdx >= 3) {
            await pool.query(
              `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload, status, retry_count)
               VALUES ('01937654-0000-7000-8000-000000000105', 'USER', $1, 'CUSTOMER_REGISTERED', '{"eventId":"1"}'::jsonb, 'PENDING', 0)`,
              [userId]
            );
          }

          // Step forward to 0007.
          await runIdentityMigrations(dbUrl, stagedFullDir);

          const userRow = await pool.query(
            `SELECT email_version, session_epoch, last_processed_recovery_intake_seq, status
             FROM users WHERE id = $1`,
            [userId]
          );
          expect(userRow.rows[0]).toEqual({
            email_version: 1,
            session_epoch: 1,
            last_processed_recovery_intake_seq: '0',
            status: 'ACTIVE',
          });

          const baVerif = await pool.query(
            `SELECT purpose, status FROM verifications WHERE id = '01937654-0000-7000-8000-000000000104'`
          );
          expect(baVerif.rows[0]).toEqual({ purpose: 'BETTER_AUTH', status: null });

          const idxRes = await pool.query(
            `SELECT indexname FROM pg_indexes WHERE tablename = 'users' AND indexname IN ('users_phone_number_uidx', 'users_phone_number_canonical_uidx')`
          );
          expect(idxRes.rows.map((r) => r.indexname).sort()).toEqual([
            'users_phone_number_canonical_uidx',
            'users_phone_number_uidx',
          ]);

          const watermarkRow = await pool.query(
            `SELECT last_seq, earliest_retained_seq FROM identity_revocation_watermarks WHERE scope = 'SESSION_REVOCATION'`
          );
          expect(watermarkRow.rows[0]).toEqual({ last_seq: '0', earliest_retained_seq: '1' });

          const checkpointRow = await pool.query(
            `SELECT consumer_id, service_principal, status, last_acked_contiguous_seq FROM identity_revocation_consumer_checkpoints WHERE consumer_id = 'cinema-core-revocation-projection'`
          );
          expect(checkpointRow.rows[0]).toEqual({
            consumer_id: 'cinema-core-revocation-projection',
            service_principal: 'cinema-core',
            status: 'ACTIVE',
            last_acked_contiguous_seq: '0',
          });

          if (startIdx >= 3) {
            const regOutbox = await pool.query(
              `SELECT aggregate_type, event_type, status, aggregate_sequence_number::text
               FROM outbox_events WHERE id = '01937654-0000-7000-8000-000000000105'`
            );
            expect(regOutbox.rows[0]).toEqual({
              aggregate_type: 'USER',
              event_type: 'CUSTOMER_REGISTERED',
              status: 'PENDING',
              aggregate_sequence_number: '1',
            });
          }
        });
      } finally {
        await fs.rm(stagedStartDir, { recursive: true, force: true });
        await fs.rm(stagedFullDir, { recursive: true, force: true });
      }
    },
    60_000
  );

  it('preserves deployed A-02 data and the notification publication when adding recovery', async () => {
    const mainMigrations = await createStagedMigrationsDir(6);
    try {
      await withEphemeralDb('test_mig_a02_to_a05', async (dbUrl, pool) => {
        await runIdentityMigrations(dbUrl, mainMigrations);
        const id = crypto.randomUUID();
        const challenge = crypto.randomUUID();
        const claim = crypto.randomUUID();

        await pool.query("INSERT INTO users (id, name, email) VALUES ($1, 'Existing', 'a02@example.com')", [id]);
        await pool.query(
          `INSERT INTO email_verification_challenges (id, user_id, email_snapshot, email_version, otp_hmac, expires_at)
           VALUES ($1, $2, 'a02@example.com', 1, 'fixture-hmac', now() + interval '15 minutes')`,
          [challenge, id]
        );
        await pool.query(
          `INSERT INTO claim_check_payloads (claim_id, challenge_id, user_id, encrypted_payload, consume_count, expires_at)
           VALUES ($1, $2, $3, 'fixture-cipher', 1, now() + interval '15 minutes')`,
          [claim, challenge, id]
        );

        await runIdentityMigrations(dbUrl);
        await runIdentityMigrations(dbUrl);
        const preserved = await pool.query(
          `SELECT c.purpose, c.consume_count, c.encrypted_payload, v.status
           FROM claim_check_payloads c JOIN email_verification_challenges v ON v.id = c.challenge_id
           WHERE c.claim_id = $1`,
          [claim]
        );
        expect(preserved.rows).toEqual([
          { purpose: 'EMAIL_VERIFICATION', consume_count: 1, encrypted_payload: 'fixture-cipher', status: 'PENDING' },
        ]);
        const recovery = await pool.query('SELECT id FROM password_recovery_claim_check_payloads');
        expect(recovery.rows).toEqual([]);
        const publication = await pool.query(
          `SELECT p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate, t.rowfilter
           FROM pg_publication p JOIN pg_publication_tables t USING (pubname)
           WHERE p.pubname = 'identity_outbox_pub' AND t.tablename = 'outbox_events'`
        );
        expect(publication.rows).toEqual([
          { pubinsert: true, pubupdate: false, pubdelete: false, pubtruncate: false, rowfilter: expect.stringContaining("'notification'") },
        ]);
      });
    } finally {
      await fs.rm(mainMigrations, { recursive: true, force: true });
    }
  });

  it('refuses a pre-merge recovery database before changing its schema', async () => {
    await withEphemeralDb('test_mig_prerelease_recovery', async (dbUrl, pool) => {
      await pool.query('CREATE TABLE password_recovery_intake_requests (id uuid PRIMARY KEY)');
      await pool.query('CREATE TABLE claim_check_payloads (reference_id uuid PRIMARY KEY)');
      const reference = crypto.randomUUID();
      await pool.query('INSERT INTO claim_check_payloads VALUES ($1)', [reference]);
      await expect(runIdentityMigrations(dbUrl)).rejects.toThrow(/pre-merge password recovery schema/);
      expect((await pool.query('SELECT reference_id FROM claim_check_payloads')).rows).toEqual([
        { reference_id: reference },
      ]);
      expect((await pool.query("SELECT to_regclass('users') AS users")).rows).toEqual([{ users: null }]);
    });
  });

  it('enforces constraints, E1 -> E2 -> E1 email_version trigger, OTP issuance, MFA preservation, and confirm session deletion in real PostgreSQL txs', async () => {
    await withEphemeralDb('test_mig_invariants', async (dbUrl, pool) => {
      await runIdentityMigrations(dbUrl);

      const userId = '01937654-0000-7000-8000-000000000201';
      const verifId = '01937654-0000-7000-8000-000000000202';
      const claimId = '01937654-0000-7000-8000-000000000203';
      const grantId = '01937654-0000-7000-8000-000000000204';
      const hmacHex = crypto.createHmac('sha256', 'secret-key').update('012345').digest('hex');

      await pool.query(
        `INSERT INTO users (id, name, email, email_verified, status)
         VALUES ($1, 'Customer Two', 'e1@example.com', true, 'ACTIVE')`,
        [userId]
      );
      await pool.query(
        `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash, password_compromised_at)
         VALUES ('01937654-0000-7000-8000-000000000205', $1::text, 'credential', $1::uuid, 'pwd2-nfc:old', clock_timestamp())`,
        [userId]
      );
      await pool.query(
        `INSERT INTO sessions (id, token, expires_at, user_id, mode, absolute_expires_at, last_activity_at, idle_expires_at)
         VALUES ('01937654-0000-7000-8000-000000000206', 'sess_tok_a', clock_timestamp() + interval '1 hour', $1, 'STANDARD', clock_timestamp() + interval '12 hours', clock_timestamp(), clock_timestamp() + interval '30 minutes')`,
        [userId]
      );
      await pool.query(
        `INSERT INTO two_factors (id, user_id, secret_encrypted, verified)
         VALUES ('01937654-0000-7000-8000-000000000207', $1, 'enc_secret', true)`,
        [userId]
      );
      await pool.query(
        `INSERT INTO two_factor_challenges (id, user_id, status, expires_at)
         VALUES ('01937654-0000-7000-8000-000000000208', $1, 'PENDING', clock_timestamp() + interval '5 minutes')`,
        [userId]
      );

      // 1. Reject PASSWORD_RESET row with status = NULL
      await expect(
        pool.query(
          `INSERT INTO verifications (id, identifier, value, purpose, user_id, target_email, target_email_version, otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, expires_at)
           VALUES ($1::uuid, $2::text, $3::text, 'PASSWORD_RESET', $4::uuid, 'e1@example.com', 1, 'otp-k1', $3::char(64), 0, 5, NULL, clock_timestamp() + interval '15 minutes')`,
          [verifId, `pwd-reset:${userId}`, hmacHex, userId]
        )
      ).rejects.toThrow(/verifications_pwd_reset_required_chk/);

      // 2. Test trigger trg_users_bump_email_version: E1 (v1) -> E2 (v2) -> same E2 (stays v2) -> E1 (v3)
      await pool.query(`UPDATE users SET email = 'e2@example.com' WHERE id = $1`, [userId]);
      await pool.query(`UPDATE users SET email = '  E2@example.com  ' WHERE id = $1`, [userId]);
      let evRes = await pool.query(`SELECT email_version FROM users WHERE id = $1`, [userId]);
      expect(evRes.rows[0].email_version).toBe(2);

      await pool.query(`UPDATE users SET email = 'e1@example.com' WHERE id = $1`, [userId]);
      evRes = await pool.query(`SELECT email_version FROM users WHERE id = $1`, [userId]);
      expect(evRes.rows[0].email_version).toBe(3);

      // 3. Transaction issuing OTP + Claim Check + outbox_events
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO verifications (id, identifier, value, purpose, user_id, target_email, target_email_version, otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, issued_at, expires_at)
           VALUES ($1::uuid, $2::text, $3::text, 'PASSWORD_RESET', $4::uuid, 'e1@example.com', 3, 'otp-k1', $3::char(64), 0, 5, 'PENDING', clock_timestamp(), clock_timestamp() + interval '15 minutes')`,
          [verifId, `pwd-reset:${userId}`, hmacHex, userId]
        );
        await client.query(
          `INSERT INTO password_recovery_claim_check_payloads (id, user_id, reference_id, purpose, status, encrypted_payload, key_version, expires_at)
           VALUES ($1, $2, $3, 'PASSWORD_RESET', 'ACTIVE', 'v1:iv:tag:ct', 'cc-v1', clock_timestamp() + interval '15 minutes')`,
          [claimId, userId, verifId]
        );
        await client.query(
          `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, aggregate_sequence_number, event_type, payload, topic)
           VALUES ('01937654-0000-7000-8000-000000000209', 'AUTH', $1, 1, 'SECURITY_EMAIL_DISPATCH_REQUESTED', $2::jsonb, 'security.email')`,
          [userId, JSON.stringify({ claimId, referenceId: verifId, purpose: 'PASSWORD_RESET' })]
        );
        await client.query('COMMIT');

        // 4. Simulate Step 2 consume + grant + Step 3 confirm ACID tx
        await client.query('BEGIN');
        await client.query(
          `UPDATE verifications SET status = 'CONSUMED', consumed_at = clock_timestamp() WHERE id = $1`,
          [verifId]
        );
        await client.query(
          `UPDATE password_recovery_claim_check_payloads SET status = 'REVOKED', encrypted_payload = NULL, revoked_at = clock_timestamp() WHERE id = $1`,
          [claimId]
        );
        await client.query(
          `INSERT INTO password_recovery_reset_grants (id, otp_verification_id, user_id, target_email, target_email_version, grant_token_hash, status, expires_at)
           VALUES ($1, $2, $3, 'e1@example.com', 3, $4, 'ACTIVE', clock_timestamp() + interval '5 minutes')`,
          [grantId, verifId, userId, 'b'.repeat(64)]
        );
        await client.query(
          `UPDATE accounts SET password_hash = 'pwd2-nfc:new', password_compromised_at = NULL WHERE user_id = $1`,
          [userId]
        );
        const deletedSessions = await client.query(
          `DELETE FROM sessions WHERE user_id = $1 RETURNING id, token`,
          [userId]
        );
        expect(deletedSessions.rows).toHaveLength(1);
        expect(deletedSessions.rows[0].token).toBe('sess_tok_a');

        await client.query(
          `UPDATE two_factor_challenges SET status = 'EXPIRED' WHERE user_id = $1 AND status = 'PENDING'`,
          [userId]
        );
        const wm = await client.query(
          `UPDATE identity_revocation_watermarks SET last_seq = last_seq + 1, updated_at = clock_timestamp() WHERE scope = 'SESSION_REVOCATION' RETURNING last_seq`
        );
        expect(wm.rows[0].last_seq).toBe('1');
        await client.query(
          `UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1`,
          [userId]
        );
        await client.query('COMMIT');

        // Verify two_factors stayed verified while challenge expired
        const tfaRes = await pool.query(`SELECT verified FROM two_factors WHERE user_id = $1`, [userId]);
        expect(tfaRes.rows[0].verified).toBe(true);
        const chRes = await pool.query(`SELECT status FROM two_factor_challenges WHERE user_id = $1`, [userId]);
        expect(chRes.rows[0].status).toBe('EXPIRED');
      } finally {
        client.release();
      }
    });
  }, 60_000);
});
