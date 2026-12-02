/**
 * T032 [P] Clean DB, Legacy Upgrade, Idempotent Rerun, Mid-Migration Rollback &
 * Unverified Historical Revision Safety Tests (PostgreSQL 16).
 */

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL } from '../src/combos/combo.schema.ts';
import { executeComboPurchaseStartWithMethodBGuard } from '../src/combos/combo-purchase-review.ts';
import { runCinemaCoreMigrations } from '../src/infrastructure/migrate.ts';
import {
  B01_COMPATIBLE_TEST_BASELINE_DDL_SQL,
  executeStatementBreakpoints,
} from './fixtures/booking-combos.ts';

describe('T032 — Combo Migration Upgrade, Constraints, Rollback & Legacy Revision Safety (PostgreSQL 16)', () => {
  let container: StartedPostgreSqlContainer;
  let databaseUrl: string;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('core_b03_t032')
      .withUsername('core_test')
      .withPassword('core_test_pass')
      .start();
    databaseUrl = container.getConnectionUri();
    await runCinemaCoreMigrations(databaseUrl);
    pool = new pg.Pool({ connectionString: databaseUrl });
    pool.on('error', () => undefined);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  }, 30_000);

  it('upgrades existing 0004+B01 DB preserving legacy data, rolls back mid-migration safely, reruns idempotently, and blocks purchase on legacy snapshot missing shift/components', async () => {
    // 1. Seed legacy 0004 + B-01 base tables BEFORE applying B-03 combo extensions
    await executeStatementBreakpoints(pool, B01_COMPATIBLE_TEST_BASELINE_DDL_SQL);

    const subjectId = '01950f4b-0005-7000-8000-000000000001';
    await pool.query(
      `INSERT INTO "booking_seat_layouts" ("layout_id", "cinema_id", "cinema_name", "auditorium_id", "auditorium_name", "total_rows", "total_cols", "total_seats")
       VALUES ('legacy-layout', 'legacy-cinema', 'Legacy Cinema', 'aud-1', 'R1', 1, 2, 2)`
    );
    await pool.query(
      `INSERT INTO "booking_showtimes" ("showtime_id", "layout_id", "cinema_id", "auditorium_id", "starts_at_utc", "sale_cutoff_at_utc", "pricing_version", "combo_menu_version")
       VALUES ('legacy-show', 'legacy-layout', 'legacy-cinema', 'aud-1', '2026-12-03T10:00:00Z', '2026-12-03T09:55:00Z', 'pv-0', 'menu-0')`
    );
    await pool.query(
      `INSERT INTO "booking_combos" ("combo_id", "name", "description", "components_json", "unit_price_vnd", "fulfillment_method", "is_chain_active", "menu_version")
       VALUES ('legacy-combo-off', 'Legacy Combo Đã Tắt', 'Giữ ID', '[{"name":"Bắp","quantity":1,"unit":"hộp"}]', 50000, 'COUNTER_PICKUP', false, 'menu-0')`
    );
    await pool.query(
      `INSERT INTO "booking_cinema_shifts" ("shift_id", "cinema_id", "business_date", "timezone", "opens_at_utc", "closes_at_utc")
       VALUES ('legacy-shift', 'legacy-cinema', '2026-12-03', 'Asia/Ho_Chi_Minh', '2026-12-03T06:00:00Z', '2026-12-03T16:59:59Z')`
    );
    await pool.query(
      `INSERT INTO "booking_seat_holds" ("hold_id", "subject_user_id", "showtime_id", "seat_count", "created_at", "expires_at", "status")
       VALUES ('legacy-hold', $1::uuid, 'legacy-show', 1, clock_timestamp(), clock_timestamp() + interval '300 seconds', 'ACTIVE')`,
      [subjectId]
    );
    await pool.query(
      `INSERT INTO "booking_quotes" ("quote_id", "kind", "subject_user_id", "showtime_id", "seat_ids_json", "combo_selections_json", "canonical_digest", "pricing_version", "combo_menu_version", "lines_json", "total_base_vnd", "total_auto_discount_vnd", "total_voucher_discount_vnd", "total_payable_vnd", "expires_at")
       VALUES ('legacy-quote', 'CREATE', $1::uuid, 'legacy-show', '["A1"]'::jsonb, '[{"comboId":"legacy-combo-off","quantity":1}]'::jsonb, 'sha256:legacy', 'pv-0', 'menu-0', '{}'::jsonb, 150000, 0, 0, 150000, clock_timestamp() + interval '300 seconds')`,
      [subjectId]
    );
    await pool.query(
      `INSERT INTO "booking_orders" ("order_id", "subject_user_id", "showtime_id", "hold_id", "current_revision", "purchase_generation", "order_status")
       VALUES ('legacy-order', $1::uuid, 'legacy-show', 'legacy-hold', 1, 1, 'OPEN')`,
      [subjectId]
    );
    await pool.query(
      `INSERT INTO "booking_order_revisions" ("revision_id", "order_id", "revision", "quote_id", "canonical_digest", "total_base_vnd", "total_discount_vnd", "total_payable_vnd", "branch")
       VALUES ('legacy-rev1', 'legacy-order', 1, 'legacy-quote', 'sha256:legacy', 150000, 0, 150000, 'POSITIVE')`
    );
    // Legacy order priced COMBO line has NO row in booking_combo_order_line_snapshots!
    await pool.query(
      `INSERT INTO "booking_order_priced_lines" ("line_pk", "order_id", "revision", "line_id", "line_kind", "ref_id", "label", "quantity", "sort_order", "base_amount_vnd", "auto_discount_vnd", "voucher_discount_vnd", "final_amount_vnd")
       VALUES ('legacy-line-1', 'legacy-order', 1, 'line-c1', 'COMBO', 'legacy-combo-off', 'Legacy Combo', 1, 1, 50000, 0, 0, 50000)`
    );

    // 2. Simulate mid-migration error inside a transaction -> full rollback, 0 partial tables left
    const errClient = await pool.connect();
    try {
      await errClient.query('BEGIN');
      await executeStatementBreakpoints(errClient, BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL);
      await errClient.query('SELECT * FROM "nonexistent_forced_failure_table"');
      expect.fail('Expected forced SQL failure');
    } catch {
      await errClient.query('ROLLBACK');
    } finally {
      errClient.release();
    }
    const checkMid = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_source_lock_anchors') AS "exists"`
    );
    expect(checkMid.rows[0]?.exists).toBe(false);

    // 3. Apply B-03 extensions upgrade cleanly & run again idempotently
    await executeStatementBreakpoints(pool, BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL);
    await executeStatementBreakpoints(pool, BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL);

    // Legacy deactivated combo & legacy order history preserved untouched
    const legacyCombo = await pool.query<{ combo_id: string; is_chain_active: boolean }>(
      `SELECT "combo_id", "is_chain_active" FROM "booking_combos" WHERE "combo_id" = 'legacy-combo-off'`
    );
    expect(legacyCombo.rows[0]).toEqual({ combo_id: 'legacy-combo-off', is_chain_active: false });

    // 4. Schema constraints enforcement: negative price, non-increasing shift, cross-cinema shift FK
    await expect(
      pool.query(
        `INSERT INTO "booking_combos" ("combo_id", "name", "description", "components_json", "unit_price_vnd", "fulfillment_method", "menu_version")
         VALUES ('neg-combo', 'Neg', 'Bad', '[]'::jsonb, -1, 'COUNTER_PICKUP', 'm1')`
      )
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO "booking_cinema_shifts" ("shift_id", "cinema_id", "business_date", "timezone", "opens_at_utc", "closes_at_utc")
         VALUES ('bad-shift', 'legacy-cinema', '2026-12-03', 'Asia/Ho_Chi_Minh', '2026-12-03T12:00:00Z', '2026-12-03T11:00:00Z')`
      )
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO "booking_showtime_combo_shifts" ("showtime_id", "cinema_id", "business_date", "shift_id")
         VALUES ('legacy-show', 'WRONG-CINEMA', '2026-12-03', 'legacy-shift')`
      )
    ).rejects.toThrow();

    // 5. Legacy pending order missing shift/components snapshot MUST be blocked cleanly at B-05 as UNVERIFIED (503), preserving history
    const legacyPurchaseAttempt = await executeComboPurchaseStartWithMethodBGuard(pool, {
      subjectUserId: subjectId,
      operationId: '01950f4b-0005-7000-8000-000000000099',
      orderId: 'legacy-order',
      expectedRevision: 1,
      expectedPurchaseGeneration: 1,
    });
    expect(legacyPurchaseAttempt.ok).toBe(false);
    if (!legacyPurchaseAttempt.ok) {
      expect(legacyPurchaseAttempt.httpStatus).toBe(503);
      expect(legacyPurchaseAttempt.code).toBe('BOOKING_TEMPORARILY_UNAVAILABLE');
    }

    const legacyRevStillExists = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM "booking_order_revisions" WHERE "order_id" = 'legacy-order'`
    );
    expect(legacyRevStillExists.rows[0]?.cnt).toBe('1');
  });
});
