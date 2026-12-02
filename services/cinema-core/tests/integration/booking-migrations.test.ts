import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import { seedIsolatedBookingDatabase, TEST_IDS } from '../fixtures/booking.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../src/infrastructure/migrations', import.meta.url));
const MIGRATION_0004_PATH = path.join(MIGRATIONS_DIR, '0004_identity_revocations.sql');

async function executeLegacyStatements(pool: pg.Pool, sqlPath: string): Promise<void> {
  const sqlText = await fs.readFile(sqlPath, 'utf8');
  const statements = sqlText
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await pool.query(stmt);
  }
}

describe('T005 — Cinema Core Migration Runner Ledger, Checksum & 0004->0005 Upgrade', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let adminPool: pg.Pool;
  let dbCounter = 0;

  async function createFreshDbUrl(prefix: string): Promise<{ url: string; pool: pg.Pool }> {
    dbCounter += 1;
    const dbName = `core_mig_${prefix}_${dbCounter}_test`;
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const baseUrl = new URL(pgContainer.getConnectionUri());
    baseUrl.pathname = `/${dbName}`;
    const url = baseUrl.toString();
    return { url, pool: new pg.Pool({ connectionString: url, max: 4 }) };
  }

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('core_admin_test')
      .withUsername('core_test')
      .withPassword('core_test_pass')
      .start();
    adminPool = new pg.Pool({ connectionString: pgContainer.getConnectionUri(), max: 4 });
  }, 60_000);

  afterAll(async () => {
    await adminPool?.end();
    await pgContainer?.stop();
  }, 30_000);

  it('applies 0004 and 0005 on an empty DB and records version/checksum ledger', async () => {
    const { url, pool } = await createFreshDbUrl('empty');
    try {
      await runCinemaCoreMigrations(url);

      const ledger = await pool.query<{ version: string; filename: string; checksum_sha256: string }>(
        `SELECT version, filename, checksum_sha256 FROM core_schema_migrations ORDER BY version ASC`
      );
      expect(ledger.rows.map((r) => r.version)).toEqual(['0004', '0005']);
      expect(ledger.rows.every((r) => /^[a-f0-9]{64}$/.test(r.checksum_sha256))).toBe(true);

      const bookingTables = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name LIKE 'booking_%'
         ORDER BY table_name`
      );
      expect(bookingTables.rows.map((r) => r.table_name)).toEqual(
        expect.arrayContaining([
          'booking_seat_layouts',
          'booking_layout_seats',
          'booking_sweetbox_pairs',
          'booking_showtimes',
          'booking_showtime_seat_allocations',
          'booking_seat_holds',
          'booking_quotes',
          'booking_orders',
          'booking_order_revisions',
          'booking_order_priced_lines',
          'booking_order_line_seats',
          'booking_vouchers',
          'booking_order_voucher_reservations',
          'booking_order_purchase_operations',
          'booking_idempotency_records',
          'booking_confirmation_bindings',
          'booking_audit_events',
          'booking_outbox_events',
        ])
      );

      // Re-running on an up-to-date DB is idempotent
      await runCinemaCoreMigrations(url);
      const ledgerAfterRerun = await pool.query<{ count: string }>(
        `SELECT count(*)::text FROM core_schema_migrations`
      );
      expect(ledgerAfterRerun.rows[0]?.count).toBe('2');
    } finally {
      await pool.end();
    }
  });

  it('adopts an existing 0004 DB without losing revocation data, then upgrades cleanly to 0005', async () => {
    const { url, pool } = await createFreshDbUrl('upgrade_0004');
    try {
      await executeLegacyStatements(pool, MIGRATION_0004_PATH);
      const userId = '11111111-1111-4111-8111-111111111101';
      await pool.query(
        `INSERT INTO core_identity_revocations (user_id, min_valid_session_epoch, last_revocation_seq, revoked_at)
         VALUES ($1, 3, 42, '2026-12-02T10:00:00Z'::timestamptz)`,
        [userId]
      );

      await runCinemaCoreMigrations(url);

      const rev = await pool.query<{ min_valid_session_epoch: number; last_revocation_seq: string }>(
        `SELECT min_valid_session_epoch, last_revocation_seq::text FROM core_identity_revocations WHERE user_id = $1`,
        [userId]
      );
      expect(rev.rows[0]).toEqual({
        min_valid_session_epoch: 3,
        last_revocation_seq: '42',
      });

      const ledger = await pool.query<{ version: string }>(
        `SELECT version FROM core_schema_migrations ORDER BY version ASC`
      );
      expect(ledger.rows.map((r) => r.version)).toEqual(['0004', '0005']);
    } finally {
      await pool.end();
    }
  });

  it('halts without overwriting when ledger checksum differs or pre-existing 0004 schema drifts', async () => {
    const { url: checksumUrl, pool: checksumPool } = await createFreshDbUrl('bad_checksum');
    try {
      await runCinemaCoreMigrations(checksumUrl);
      await checksumPool.query(
        `UPDATE core_schema_migrations SET checksum_sha256 = repeat('0', 64) WHERE version = '0004'`
      );
      await expect(runCinemaCoreMigrations(checksumUrl)).rejects.toThrow(/checksum mismatch/i);
    } finally {
      await checksumPool.end();
    }

    const { url: driftUrl, pool: driftPool } = await createFreshDbUrl('drift_0004');
    try {
      await executeLegacyStatements(driftPool, MIGRATION_0004_PATH);
      await driftPool.query(`ALTER TABLE core_identity_revocations DROP COLUMN min_valid_session_epoch`);
      await expect(runCinemaCoreMigrations(driftUrl)).rejects.toThrow(/schema verification failed/i);
      const ledgerExists = await driftPool.query<{ tbl: string | null }>(
        `SELECT to_regclass('booking_orders')::text AS tbl`
      );
      expect(ledgerExists.rows[0]?.tbl).toBeNull();
    } finally {
      await driftPool.end();
    }
  });

  it('serializes two concurrent runners via advisory lock without failure or duplicate work', async () => {
    const { url, pool } = await createFreshDbUrl('concurrent');
    try {
      await Promise.all([runCinemaCoreMigrations(url), runCinemaCoreMigrations(url)]);
      const ledger = await pool.query<{ version: string }>(
        `SELECT version FROM core_schema_migrations ORDER BY version ASC`
      );
      expect(ledger.rows.map((r) => r.version)).toEqual(['0004', '0005']);
    } finally {
      await pool.end();
    }
  });

  it('rolls back partial DDL/DML on mid-migration failure and cleanly reapplies once fixed', async () => {
    const { url, pool } = await createFreshDbUrl('rollback');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'core-mig-rollback-'));
    try {
      const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files) {
        await fs.copyFile(path.join(MIGRATIONS_DIR, f), path.join(tmpDir, f));
      }
      const brokenMigrationPath = path.join(tmpDir, '0099_test_partial_failure.sql');
      await fs.writeFile(
        brokenMigrationPath,
        `CREATE TABLE "tmp_should_rollback" ("id" integer PRIMARY KEY);\n--> statement-breakpoint\nSELECT * FROM non_existent_table_boom;\n`,
        'utf8'
      );

      await expect(runCinemaCoreMigrations(url, tmpDir)).rejects.toThrow(/non_existent_table_boom/);

      const partialTable = await pool.query<{ tbl: string | null }>(
        `SELECT to_regclass('tmp_should_rollback')::text AS tbl`
      );
      expect(partialTable.rows[0]?.tbl).toBeNull();

      await fs.writeFile(
        brokenMigrationPath,
        `CREATE TABLE "tmp_should_rollback" ("id" integer PRIMARY KEY);\n`,
        'utf8'
      );
      await runCinemaCoreMigrations(url, tmpDir);

      const appliedTable = await pool.query<{ tbl: string | null }>(
        `SELECT to_regclass('tmp_should_rollback')::text AS tbl`
      );
      expect(appliedTable.rows[0]?.tbl).toBe('tmp_should_rollback');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
      await pool.end();
    }
  });

  it('enforces T011 PostgreSQL constraints & triggers for layouts, holds, allocations, orders, vouchers, and idempotency', async () => {
    const { url, pool } = await createFreshDbUrl('t011_constraints');
    try {
      await runCinemaCoreMigrations(url);
      await seedIsolatedBookingDatabase(pool, { seedVouchers: true });

      // 1. Sweetbox pair rejects non-sweetbox seat or duplicate seat in same pair
      await expect(
        pool.query(
          `INSERT INTO booking_sweetbox_pairs (layout_id, pair_id, first_seat_id, second_seat_id)
           VALUES ($1, 'bad-pair', 'H1', 'H1')`,
          [TEST_IDS.layout64v1]
        )
      ).rejects.toThrow(/booking_sweetbox_pairs_distinct_chk/i);

      await expect(
        pool.query(
          `INSERT INTO booking_sweetbox_pairs (layout_id, pair_id, first_seat_id, second_seat_id)
           VALUES ($1, 'bad-type-pair', 'A1', 'A2')`,
          [TEST_IDS.layout64v1]
        )
      ).rejects.toThrow(/sweetbox seats/i);

      // 2. Seat hold enforces 1..6 count, immutable window trigger, and max 1 ACTIVE per subject
      await expect(
        pool.query(
          `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count)
           VALUES ('hold-0', $1, $2, 7)`,
          [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive64]
        )
      ).rejects.toThrow(/booking_seat_holds_count_chk/i);

      await pool.query(
        `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count, status)
         VALUES ('hold-alice-1', $1, $2, 2, 'ACTIVE')`,
        [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive64]
      );

      await expect(
        pool.query(
          `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count, status)
           VALUES ('hold-alice-2', $1, $2, 1, 'ACTIVE')`,
          [TEST_IDS.subjectAlice, TEST_IDS.showtimeActive96]
        )
      ).rejects.toThrow(/booking_seat_holds_one_active_per_subject_uidx/i);

      await expect(
        pool.query(
          `UPDATE booking_seat_holds SET expires_at = expires_at + interval '60 seconds' WHERE hold_id = 'hold-alice-1'`
        )
      ).rejects.toThrow(/immutable/i);

      // 3. Layout version on showtime cannot change while ACTIVE hold exists
      await expect(
        pool.query(
          `UPDATE booking_showtimes SET layout_version = 2 WHERE showtime_id = $1`,
          [TEST_IDS.showtimeActive64]
        )
      ).rejects.toThrow(/immutable while active holds or tickets exist/i);

      // 4. Ticket allocation cannot be overwritten or deleted by hold paths
      await pool.query(
        `INSERT INTO booking_showtime_seat_allocations (showtime_id, seat_id, allocation_type, hold_id, ticket_id, expires_at)
         VALUES ($1, 'A5', 'TICKET', NULL, 'ticket-sold-1', NULL)`,
        [TEST_IDS.showtimeActive64]
      );
      await expect(
        pool.query(
          `UPDATE booking_showtime_seat_allocations SET allocation_type = 'HOLD', hold_id = 'hold-alice-1', ticket_id = NULL, expires_at = clock_timestamp() + interval '300 seconds'
           WHERE showtime_id = $1 AND seat_id = 'A5'`,
          [TEST_IDS.showtimeActive64]
        )
      ).rejects.toThrow(/Ticket seat allocation is immutable/i);

      // 5. Personal voucher requires owner_user_id
      await expect(
        pool.query(
          `INSERT INTO booking_vouchers (
             voucher_id, code, owner_user_id, is_personal, discount_kind, discount_value,
             total_quota, valid_from_utc, valid_until_utc
           ) VALUES ('v-bad-personal', 'BADPERS', NULL, true, 'FIXED', 10000, 1, clock_timestamp(), clock_timestamp() + interval '1 day')`
        )
      ).rejects.toThrow(/booking_vouchers_personal_owner_chk/i);

      // 6. Idempotency trigger prevents early delete of PROCESSING or unexpired terminal records
      const opId = '0193f4b2-7c40-7a10-8123-0123456789ab';
      await pool.query(
        `INSERT INTO booking_idempotency_records (
           subject_user_id, operation_type, operation_id, request_hash, status, owner_instance_id,
           locked_until, issued_at, admission_until
         ) VALUES ($1, 'CREATE_ORDER', $2, 'hash1', 'PROCESSING', 'inst-1', clock_timestamp() + interval '30 seconds', clock_timestamp(), clock_timestamp() + interval '24 hours')`,
        [TEST_IDS.subjectAlice, opId]
      );
      await expect(
        pool.query(`DELETE FROM booking_idempotency_records WHERE operation_id = $1`, [opId])
      ).rejects.toThrow(/Cannot cleanup PROCESSING or unexpired/i);
    } finally {
      await pool.end();
    }
  });
});
