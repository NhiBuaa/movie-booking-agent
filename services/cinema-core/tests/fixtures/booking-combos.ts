/**
 * B-03 Test Fixtures & Isolated PostgreSQL Bootstrap (T003).
 *
 * Uses `@testcontainers/postgresql` (postgres:16-alpine) running existing `0004` migration
 * plus isolated B-01-compatible booking baseline DDL and B-03 extensions (`combo.schema.ts`).
 * Provides shared fixture actors/showtimes/combos/shifts/vouchers, deterministic allocation
 * outputs, full DB state snapshot readers, and controllable test clock helpers.
 */

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import {
  BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL,
  type StoredComboComponent,
} from '../../src/combos/combo.schema.ts';
import { writeChainComboCatalog, writeCinemaComboAvailability, writeCinemaShiftAndLinks } from '../../src/combos/combo-source-writes.ts';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';

export const B03_FIXTURE_IDS = {
  subjectMain: '01950f4b-0000-7000-8000-000000000001',
  subjectOther: '01950f4b-0000-7000-8000-000000000002',
  cinemaA: 'cinema-a',
  cinemaB: 'cinema-b',
  showtimeADay: 'show-a-day',
  showtimeANight: 'show-a-night',
  showtimeANoShift: 'show-a-no-shift',
  showtimeBDay: 'show-b-day',
  showtimeACutoff: 'show-a-cutoff',
  shiftADay: 'shift-a-day',
  shiftADayAlt: 'shift-a-day-alt',
  shiftANight: 'shift-a-overnight',
  shiftADayNext: 'shift-a-next-date',
  shiftBDay: 'shift-b-day',
  comboX: 'combo-x',
  comboY: 'combo-y',
  comboZInactiveChain: 'combo-z-inactive-chain',
  comboMissingCinemaRow: 'combo-missing-at-a',
  voucher30k: 'voucher-30k',
  voucher10k: 'voucher-10k',
  voucherZero: 'voucher-zero',
  voucherLastQuota: 'voucher-last-quota',
  businessDate: '2026-12-03',
  nextBusinessDate: '2026-12-04',
  timezone: 'Asia/Ho_Chi_Minh',
} as const;

export const INITIAL_COMBO_X_COMPONENTS: readonly StoredComboComponent[] = [
  { name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' },
  { name: 'Nước ngọt vừa', quantity: 2, unit: 'ly' },
];

export const INITIAL_COMBO_Y_COMPONENTS: readonly StoredComboComponent[] = [
  { name: 'Bắp ngọt vừa', quantity: 1, unit: 'hộp' },
  { name: 'Nước suối', quantity: 1, unit: 'chai' },
];

/**
 * Isolated B-01-compatible booking core baseline DDL used inside B-03 tests
 * without modifying `services/cinema-core/src/infrastructure/migrations/` before T002.
 */
export const B01_COMPATIBLE_TEST_BASELINE_DDL_SQL = `
CREATE TABLE IF NOT EXISTS "booking_seat_layouts" (
  "layout_id" varchar(128) PRIMARY KEY,
  "layout_version" integer NOT NULL DEFAULT 1,
  "cinema_id" varchar(128) NOT NULL,
  "cinema_name" varchar(160) NOT NULL,
  "auditorium_id" varchar(128) NOT NULL,
  "auditorium_name" varchar(160) NOT NULL,
  "total_rows" integer NOT NULL,
  "total_cols" integer NOT NULL,
  "total_seats" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_layout_seats" (
  "layout_id" varchar(128) NOT NULL REFERENCES "booking_seat_layouts"("layout_id") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "row_label" varchar(16) NOT NULL,
  "col_number" integer NOT NULL,
  "seat_type" varchar(24) NOT NULL,
  "pair_id" varchar(64),
  "is_maintenance" boolean NOT NULL DEFAULT false,
  CONSTRAINT "booking_layout_seats_pk" PRIMARY KEY ("layout_id", "seat_id"),
  CONSTRAINT "booking_layout_seats_type_chk" CHECK ("seat_type" IN ('standard', 'vip', 'sweetbox'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_showtimes" (
  "showtime_id" varchar(128) PRIMARY KEY,
  "layout_id" varchar(128) NOT NULL REFERENCES "booking_seat_layouts"("layout_id") ON DELETE RESTRICT,
  "layout_version" integer NOT NULL DEFAULT 1,
  "cinema_id" varchar(128) NOT NULL,
  "auditorium_id" varchar(128) NOT NULL,
  "starts_at_utc" timestamptz NOT NULL,
  "sale_cutoff_at_utc" timestamptz NOT NULL,
  "sale_status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "pricing_version" varchar(64) NOT NULL,
  "combo_menu_version" varchar(64) NOT NULL,
  "admission_policy_version" integer NOT NULL DEFAULT 1,
  "admission_age_rating" varchar(32) NOT NULL DEFAULT 'T13',
  "admission_child_curfew_notice" text NOT NULL DEFAULT 'Không hạn chế',
  "admission_id_requirement_notice" text NOT NULL DEFAULT 'Không yêu cầu CCCD',
  "source_updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_showtimes_status_chk" CHECK ("sale_status" IN ('ACTIVE', 'SUSPENDED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_ticket_pricing_rules" (
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "pricing_version" varchar(64) NOT NULL,
  "seat_type" varchar(24) NOT NULL,
  "price_vnd" bigint NOT NULL,
  CONSTRAINT "booking_ticket_pricing_rules_pk" PRIMARY KEY ("showtime_id", "pricing_version", "seat_type")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_combos" (
  "combo_id" varchar(128) PRIMARY KEY,
  "name" varchar(160) NOT NULL,
  "description" text NOT NULL,
  "components_json" jsonb NOT NULL,
  "unit_price_vnd" bigint NOT NULL,
  "fulfillment_method" varchar(120) NOT NULL,
  "is_chain_active" boolean NOT NULL DEFAULT true,
  "menu_version" varchar(64) NOT NULL,
  CONSTRAINT "booking_combos_price_nonneg_chk" CHECK ("unit_price_vnd" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_cinema_combos" (
  "cinema_id" varchar(128) NOT NULL,
  "combo_id" varchar(128) NOT NULL REFERENCES "booking_combos"("combo_id") ON DELETE RESTRICT,
  "is_available" boolean NOT NULL DEFAULT true,
  "menu_version" varchar(64) NOT NULL,
  CONSTRAINT "booking_cinema_combos_pk" PRIMARY KEY ("cinema_id", "combo_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_cinema_shifts" (
  "shift_id" varchar(128) PRIMARY KEY,
  "cinema_id" varchar(128) NOT NULL,
  "business_date" date NOT NULL,
  "timezone" varchar(64) NOT NULL,
  "opens_at_utc" timestamptz NOT NULL,
  "closes_at_utc" timestamptz NOT NULL,
  CONSTRAINT "booking_cinema_shifts_window_chk" CHECK ("closes_at_utc" > "opens_at_utc")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_seat_holds" (
  "hold_id" varchar(128) PRIMARY KEY,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "seat_count" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '300 seconds'),
  "status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "released_at" timestamptz,
  CONSTRAINT "booking_seat_holds_count_chk" CHECK ("seat_count" BETWEEN 1 AND 6),
  CONSTRAINT "booking_seat_holds_status_chk" CHECK ("status" IN ('ACTIVE', 'RELEASED', 'CONVERTED', 'EXPIRED')),
  CONSTRAINT "booking_seat_holds_ttl_chk" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '301 seconds')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_seat_holds_one_active_per_subject_uidx"
  ON "booking_seat_holds" ("subject_user_id")
  WHERE "status" = 'ACTIVE';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_showtime_seat_allocations" (
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "seat_id" varchar(32) NOT NULL,
  "allocation_type" varchar(16) NOT NULL,
  "hold_id" varchar(128) REFERENCES "booking_seat_holds"("hold_id") ON DELETE RESTRICT,
  "ticket_id" varchar(128),
  "expires_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_showtime_seat_allocations_pk" PRIMARY KEY ("showtime_id", "seat_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_quotes" (
  "quote_id" varchar(128) PRIMARY KEY,
  "quote_version" integer NOT NULL DEFAULT 1,
  "kind" varchar(16) NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "order_id" varchar(128),
  "hold_id" varchar(128),
  "base_revision" integer,
  "seat_ids_json" jsonb NOT NULL,
  "combo_selections_json" jsonb NOT NULL,
  "voucher_code_hash" varchar(128),
  "voucher_id" varchar(128),
  "canonical_digest" varchar(128) NOT NULL,
  "pricing_version" varchar(64) NOT NULL,
  "combo_menu_version" varchar(64) NOT NULL,
  "admission_policy_version" integer NOT NULL DEFAULT 1,
  "admission_policy_snapshot_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "lines_json" jsonb NOT NULL,
  "better_without_voucher_json" jsonb,
  "total_base_vnd" bigint NOT NULL,
  "total_auto_discount_vnd" bigint NOT NULL,
  "total_voucher_discount_vnd" bigint NOT NULL,
  "total_payable_vnd" bigint NOT NULL,
  "status" varchar(16) NOT NULL DEFAULT 'ACTIVE',
  "consumed_by_operation_id" uuid,
  "consumed_order_id" varchar(128),
  "consumed_revision" integer,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_quotes_kind_chk" CHECK ("kind" IN ('CREATE', 'REVISE')),
  CONSTRAINT "booking_quotes_status_chk" CHECK ("status" IN ('ACTIVE', 'CONSUMED', 'EXPIRED')),
  CONSTRAINT "booking_quotes_math_chk" CHECK (
    "total_base_vnd" >= 0 AND "total_auto_discount_vnd" >= 0 AND "total_voucher_discount_vnd" >= 0
    AND "total_payable_vnd" >= 0
    AND "total_base_vnd" - "total_auto_discount_vnd" - "total_voucher_discount_vnd" = "total_payable_vnd"
  )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_orders" (
  "order_id" varchar(128) PRIMARY KEY,
  "subject_user_id" uuid NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "hold_id" varchar(128) NOT NULL UNIQUE REFERENCES "booking_seat_holds"("hold_id") ON DELETE RESTRICT,
  "current_revision" integer NOT NULL DEFAULT 1,
  "purchase_generation" integer NOT NULL DEFAULT 1,
  "order_status" varchar(32) NOT NULL DEFAULT 'OPEN',
  "confirmed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_orders_status_chk" CHECK ("order_status" IN ('OPEN', 'PURCHASE_IN_PROGRESS', 'CONFIRMED', 'RELEASED', 'EXPIRED')),
  CONSTRAINT "booking_orders_counters_chk" CHECK ("current_revision" >= 1 AND "purchase_generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_revisions" (
  "revision_id" varchar(128) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "quote_id" varchar(128) NOT NULL REFERENCES "booking_quotes"("quote_id") ON DELETE RESTRICT,
  "canonical_digest" varchar(128) NOT NULL,
  "total_base_vnd" bigint NOT NULL,
  "total_discount_vnd" bigint NOT NULL,
  "total_payable_vnd" bigint NOT NULL,
  "branch" varchar(16) NOT NULL,
  "admission_policy_version" integer NOT NULL DEFAULT 1,
  "admission_policy_snapshot_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "confirmed_admission_group_ack" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_order_rev_branch_chk" CHECK ("branch" IN ('POSITIVE', 'ZERO')),
  CONSTRAINT "booking_order_rev_math_chk" CHECK (
    "total_base_vnd" >= 0 AND "total_discount_vnd" >= 0 AND "total_payable_vnd" >= 0
    AND "total_base_vnd" - "total_discount_vnd" = "total_payable_vnd"
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_order_revisions_order_rev_uidx"
  ON "booking_order_revisions" ("order_id", "revision");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_priced_lines" (
  "line_pk" varchar(160) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL,
  "revision" integer NOT NULL,
  "line_id" varchar(128) NOT NULL,
  "line_kind" varchar(16) NOT NULL,
  "ref_id" varchar(128) NOT NULL,
  "label" varchar(160) NOT NULL,
  "unit_kind" varchar(24),
  "quantity" integer NOT NULL,
  "sort_order" integer NOT NULL,
  "base_amount_vnd" bigint NOT NULL,
  "auto_discount_vnd" bigint NOT NULL,
  "auto_discount_campaign_id" varchar(128),
  "voucher_discount_vnd" bigint NOT NULL,
  "final_amount_vnd" bigint NOT NULL,
  CONSTRAINT "booking_priced_lines_rev_fk" FOREIGN KEY ("order_id", "revision")
    REFERENCES "booking_order_revisions"("order_id", "revision") ON DELETE RESTRICT,
  CONSTRAINT "booking_priced_lines_kind_chk" CHECK ("line_kind" IN ('TICKET', 'COMBO'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_priced_lines_order_rev_line_uidx"
  ON "booking_order_priced_lines" ("order_id", "revision", "line_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_vouchers" (
  "voucher_id" varchar(128) PRIMARY KEY,
  "code" varchar(64) NOT NULL UNIQUE,
  "discount_kind" varchar(16) NOT NULL,
  "discount_value" bigint NOT NULL,
  "max_discount_vnd" bigint,
  "target_scope" varchar(32) NOT NULL DEFAULT 'ALL',
  "total_quota" integer NOT NULL,
  "used_count" integer NOT NULL DEFAULT 0,
  "reserved_count" integer NOT NULL DEFAULT 0,
  "status" varchar(24) NOT NULL DEFAULT 'ACTIVE',
  "valid_from_utc" timestamptz NOT NULL,
  "valid_until_utc" timestamptz NOT NULL,
  CONSTRAINT "booking_vouchers_quota_chk" CHECK ("total_quota" >= 1 AND "used_count" >= 0 AND "reserved_count" >= 0 AND ("used_count" + "reserved_count") <= "total_quota")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_voucher_reservations" (
  "reservation_id" varchar(128) PRIMARY KEY,
  "voucher_id" varchar(128) NOT NULL REFERENCES "booking_vouchers"("voucher_id") ON DELETE RESTRICT,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "status" varchar(24) NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_voucher_res_status_chk" CHECK ("status" IN ('RESERVED', 'HANDED_OFF', 'CONSUMED', 'RELEASED', 'EXPIRED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_voucher_res_one_current_per_order_uidx"
  ON "booking_order_voucher_reservations" ("order_id")
  WHERE "status" IN ('RESERVED', 'HANDED_OFF', 'CONSUMED');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_order_purchase_operations" (
  "purchase_op_id" varchar(128) PRIMARY KEY,
  "order_id" varchar(128) NOT NULL REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "revision" integer NOT NULL,
  "generation" integer NOT NULL,
  "payable_vnd" bigint NOT NULL,
  "branch" varchar(16) NOT NULL,
  "payment_method" varchar(32),
  "status" varchar(24) NOT NULL,
  "gateway_call_count" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_purchase_ops_branch_chk" CHECK ("branch" IN ('POSITIVE', 'ZERO')),
  CONSTRAINT "booking_purchase_ops_status_chk" CHECK ("status" IN ('PROCESSING', 'AMBIGUOUS', 'SUCCEEDED', 'FAILED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_purchase_ops_order_gen_uidx"
  ON "booking_order_purchase_operations" ("order_id", "generation");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_purchase_ops_one_inflight_uidx"
  ON "booking_order_purchase_operations" ("order_id")
  WHERE "status" IN ('PROCESSING', 'AMBIGUOUS');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_idempotency_records" (
  "subject_user_id" uuid NOT NULL,
  "operation_type" varchar(32) NOT NULL,
  "operation_id" uuid NOT NULL,
  "request_hash" varchar(128) NOT NULL,
  "confirmation_id" uuid,
  "status" varchar(16) NOT NULL DEFAULT 'PROCESSING',
  "owner_instance_id" varchar(128) NOT NULL,
  "fence_token" bigint NOT NULL DEFAULT 1,
  "locked_until" timestamptz NOT NULL,
  "issued_at" timestamptz NOT NULL,
  "admission_until" timestamptz NOT NULL,
  "terminal_at" timestamptz,
  "cleanup_after" timestamptz,
  "http_status" integer,
  "order_id" varchar(128),
  "hold_id" varchar(128),
  "order_revision" integer,
  "error_code" varchar(64),
  "outcome_json" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_idempotency_records_pk" PRIMARY KEY ("subject_user_id", "operation_type", "operation_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_confirmation_bindings" (
  "subject_user_id" uuid NOT NULL,
  "confirmation_id" uuid NOT NULL,
  "operation_type" varchar(32) NOT NULL,
  "operation_id" uuid NOT NULL,
  "quote_id" varchar(128) NOT NULL,
  "quote_version" integer NOT NULL,
  "canonical_digest" varchar(128) NOT NULL,
  "issued_at" timestamptz NOT NULL,
  "retain_until" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_confirmation_bindings_pk" PRIMARY KEY ("subject_user_id", "confirmation_id")
);
`;

export interface ControllableClock {
  readonly now: () => Date;
  readonly nowIso: () => string;
  readonly advanceMs: (deltaMs: number) => void;
  readonly setIso: (isoUtc: string) => void;
}

/** Deterministic clock injector for test runner timing assertions (post-wait check wrapper). */
export function createControllableClock(initialIso = '2026-12-03T06:00:00.000Z'): ControllableClock {
  let currentMs = Date.parse(initialIso);
  return {
    now: () => new Date(currentMs),
    nowIso: () => new Date(currentMs).toISOString(),
    advanceMs: (deltaMs: number) => {
      currentMs += deltaMs;
    },
    setIso: (isoUtc: string) => {
      currentMs = Date.parse(isoUtc);
    },
  };
}

/** Executes `--> statement-breakpoint` SQL blocks sequentially on PostgreSQL. */
export async function executeStatementBreakpoints(
  poolOrClient: pg.Pool | pg.PoolClient,
  sqlText: string
): Promise<void> {
  const statements = sqlText
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await poolOrClient.query(stmt);
  }
}

export interface IsolatedComboPostgresContext {
  readonly container: StartedPostgreSqlContainer;
  readonly databaseUrl: string;
  readonly pool: pg.Pool;
  readonly close: () => Promise<void>;
}

/** Boots an isolated PostgreSQL 16 Testcontainer, applies 0004 + B-01 compat baseline + B-03 extensions. */
export async function startIsolatedComboPostgres(
  dbName = 'core_b03_combo_test'
): Promise<IsolatedComboPostgresContext> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase(dbName)
    .withUsername('core_test')
    .withPassword('core_test_pass')
    .start();

  const databaseUrl = container.getConnectionUri();
  await runCinemaCoreMigrations(databaseUrl);

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  pool.on('error', () => {
    // Expected when PG terminates idle/timeout connections during lock budget / container shutdown tests.
  });
  await executeStatementBreakpoints(pool, B01_COMPATIBLE_TEST_BASELINE_DDL_SQL);
  await executeStatementBreakpoints(pool, BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL);

  return {
    container,
    databaseUrl,
    pool,
    close: async () => {
      await pool.end();
      await container.stop();
    },
  };
}

/** Seeds Cinema A/B layouts, seats, showtimes, published shifts, M-08/M-09 combos, and test vouchers. */
export async function seedComboScenarioFixtures(pool: pg.Pool): Promise<void> {
  await pool.query(
    `INSERT INTO "booking_seat_layouts" ("layout_id", "layout_version", "cinema_id", "cinema_name", "auditorium_id", "auditorium_name", "total_rows", "total_cols", "total_seats")
     VALUES
       ('layout-a', 1, $1, 'Cinema A Center', 'aud-a1', 'Phòng 1', 2, 4, 8),
       ('layout-b', 1, $2, 'Cinema B West', 'aud-b1', 'Phòng 2', 2, 4, 8)
     ON CONFLICT ("layout_id") DO NOTHING`,
    [B03_FIXTURE_IDS.cinemaA, B03_FIXTURE_IDS.cinemaB]
  );

  await pool.query(
    `INSERT INTO "booking_layout_seats" ("layout_id", "seat_id", "row_label", "col_number", "seat_type", "pair_id", "is_maintenance")
     VALUES
       ('layout-a', 'g1', 'A', 1, 'standard', NULL, false),
       ('layout-a', 'g2', 'A', 2, 'standard', NULL, false),
       ('layout-a', 'g3', 'B', 1, 'vip', NULL, false),
       ('layout-a', 'g4', 'B', 2, 'sweetbox', 'pair-b23', false),
       ('layout-a', 'g5', 'B', 3, 'sweetbox', 'pair-b23', false),
       ('layout-b', 'b1', 'A', 1, 'standard', NULL, false)
     ON CONFLICT ("layout_id", "seat_id") DO NOTHING`
  );

  await pool.query(
    `INSERT INTO "booking_showtimes" (
       "showtime_id", "layout_id", "layout_version", "cinema_id", "auditorium_id",
       "starts_at_utc", "sale_cutoff_at_utc", "sale_status", "pricing_version", "combo_menu_version"
     ) VALUES
       ($1, 'layout-a', 1, $6, 'aud-a1', '2026-12-03T10:00:00Z', '2026-12-03T09:55:00Z', 'ACTIVE', 'pv-1', 'menu-v1'),
       ($2, 'layout-a', 1, $6, 'aud-a1', '2026-12-03T16:45:00Z', '2026-12-03T16:40:00Z', 'ACTIVE', 'pv-1', 'menu-v1'),
       ($3, 'layout-a', 1, $6, 'aud-a1', '2026-12-03T12:00:00Z', '2026-12-03T11:55:00Z', 'ACTIVE', 'pv-1', 'menu-v1'),
       ($4, 'layout-b', 1, $7, 'aud-b1', '2026-12-03T10:00:00Z', '2026-12-03T09:55:00Z', 'ACTIVE', 'pv-1', 'menu-v1'),
       ($5, 'layout-a', 1, $6, 'aud-a1', '2026-12-03T06:10:00Z', '2026-12-03T06:05:00Z', 'ACTIVE', 'pv-1', 'menu-v1')
     ON CONFLICT ("showtime_id") DO NOTHING`,
    [
      B03_FIXTURE_IDS.showtimeADay,
      B03_FIXTURE_IDS.showtimeANight,
      B03_FIXTURE_IDS.showtimeANoShift,
      B03_FIXTURE_IDS.showtimeBDay,
      B03_FIXTURE_IDS.showtimeACutoff,
      B03_FIXTURE_IDS.cinemaA,
      B03_FIXTURE_IDS.cinemaB,
    ]
  );

  await pool.query(
    `INSERT INTO "booking_ticket_pricing_rules" ("showtime_id", "pricing_version", "seat_type", "price_vnd")
     VALUES
       ($1, 'pv-1', 'standard', 100000),
       ($1, 'pv-1', 'vip', 120000),
       ($2, 'pv-1', 'standard', 100000),
       ($3, 'pv-1', 'standard', 100000),
       ($4, 'pv-1', 'standard', 90000),
       ($5, 'pv-1', 'standard', 100000)
     ON CONFLICT DO NOTHING`,
    [
      B03_FIXTURE_IDS.showtimeADay,
      B03_FIXTURE_IDS.showtimeANight,
      B03_FIXTURE_IDS.showtimeANoShift,
      B03_FIXTURE_IDS.showtimeBDay,
      B03_FIXTURE_IDS.showtimeACutoff,
    ]
  );

const SEED_LOCK_BUDGET = {
  totalBudgetMs: 10_000,
  commitReserveMs: 500,
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 5_000,
  idleInTxTimeoutMs: 5_000,
  maxReevalAttempts: 3,
} as const;

  // Publish shifts and link showtimes (intentionally omitting showtimeANoShift for missing-shift test)
  await writeCinemaShiftAndLinks(
    pool,
    {
      shifts: [
      {
        shiftId: B03_FIXTURE_IDS.shiftADay,
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        businessDate: B03_FIXTURE_IDS.businessDate,
        timezone: B03_FIXTURE_IDS.timezone,
        opensAtUtc: '2026-12-03T06:00:00Z',
        closesAtUtc: '2026-12-03T16:59:59Z',
      },
      {
        shiftId: B03_FIXTURE_IDS.shiftADayAlt,
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        businessDate: B03_FIXTURE_IDS.businessDate,
        timezone: B03_FIXTURE_IDS.timezone,
        opensAtUtc: '2026-12-03T07:00:00Z',
        closesAtUtc: '2026-12-03T17:30:00Z',
      },
      {
        shiftId: B03_FIXTURE_IDS.shiftANight,
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        businessDate: B03_FIXTURE_IDS.businessDate,
        timezone: B03_FIXTURE_IDS.timezone,
        opensAtUtc: '2026-12-03T16:30:00Z',
        closesAtUtc: '2026-12-04T02:00:00Z',
      },
      {
        shiftId: B03_FIXTURE_IDS.shiftADayNext,
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        businessDate: B03_FIXTURE_IDS.nextBusinessDate,
        timezone: B03_FIXTURE_IDS.timezone,
        opensAtUtc: '2026-12-04T06:00:00Z',
        closesAtUtc: '2026-12-04T16:59:59Z',
      },
      {
        shiftId: B03_FIXTURE_IDS.shiftBDay,
        cinemaId: B03_FIXTURE_IDS.cinemaB,
        businessDate: B03_FIXTURE_IDS.businessDate,
        timezone: B03_FIXTURE_IDS.timezone,
        opensAtUtc: '2026-12-03T06:00:00Z',
        closesAtUtc: '2026-12-03T16:59:59Z',
      },
    ],
    showtimeLinks: [
      {
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        targetCinemaId: B03_FIXTURE_IDS.cinemaA,
        targetBusinessDate: B03_FIXTURE_IDS.businessDate,
        targetShiftId: B03_FIXTURE_IDS.shiftADay,
      },
      {
        showtimeId: B03_FIXTURE_IDS.showtimeANight,
        targetCinemaId: B03_FIXTURE_IDS.cinemaA,
        targetBusinessDate: B03_FIXTURE_IDS.businessDate,
        targetShiftId: B03_FIXTURE_IDS.shiftANight,
      },
      {
        showtimeId: B03_FIXTURE_IDS.showtimeBDay,
        targetCinemaId: B03_FIXTURE_IDS.cinemaB,
        targetBusinessDate: B03_FIXTURE_IDS.businessDate,
        targetShiftId: B03_FIXTURE_IDS.shiftBDay,
      },
      {
        showtimeId: B03_FIXTURE_IDS.showtimeACutoff,
        targetCinemaId: B03_FIXTURE_IDS.cinemaA,
        targetBusinessDate: B03_FIXTURE_IDS.businessDate,
        targetShiftId: B03_FIXTURE_IDS.shiftADay,
      },
    ],
    },
    { budget: SEED_LOCK_BUDGET }
  );

  // Seed M-08 catalog + M-09 cinema offerings via protocol writers
  await writeChainComboCatalog(
    pool,
    {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Bắp lớn 2 nước quầy B-03',
      components: INITIAL_COMBO_X_COMPONENTS,
      unitPriceVnd: 100_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );
  await writeChainComboCatalog(
    pool,
    {
      comboId: B03_FIXTURE_IDS.comboY,
      name: 'Combo Y Tiêu Chuẩn',
      description: 'Bắp vừa + nước suối',
      components: INITIAL_COMBO_Y_COMPONENTS,
      unitPriceVnd: 50_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );
  await writeChainComboCatalog(
    pool,
    {
      comboId: B03_FIXTURE_IDS.comboZInactiveChain,
      name: 'Combo Z Đã Ngừng Chuỗi',
      description: 'Ngừng cấp toàn chuỗi nhưng rạp bật cờ',
      components: [{ name: 'Bắp mini', quantity: 1, unit: 'hộp' }],
      unitPriceVnd: 45_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: false,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );
  await writeChainComboCatalog(
    pool,
    {
      comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
      name: 'Combo Chưa Có Tại Rạp A',
      description: 'Kiểm neo vắng SRC-05',
      components: [{ name: 'Nacho phô mai', quantity: 1, unit: 'phần' }],
      unitPriceVnd: 85_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );

  await writeCinemaComboAvailability(
    pool,
    {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboX,
      action: 'UPSERT',
      isAvailable: true,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );
  await writeCinemaComboAvailability(
    pool,
    {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboY,
      action: 'UPSERT',
      isAvailable: true,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );
  // Intentionally set cinema-a available = true while chain = false (must still be rejected!)
  await writeCinemaComboAvailability(
    pool,
    {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboZInactiveChain,
      action: 'UPSERT',
      isAvailable: true,
      menuVersion: 'menu-v1',
      requireActiveCatalog: false,
    },
    { budget: SEED_LOCK_BUDGET }
  );
  // Cinema B has comboX disabled
  await writeCinemaComboAvailability(
    pool,
    {
      cinemaId: B03_FIXTURE_IDS.cinemaB,
      comboId: B03_FIXTURE_IDS.comboX,
      action: 'UPSERT',
      isAvailable: false,
      menuVersion: 'menu-v1',
    },
    { budget: SEED_LOCK_BUDGET }
  );

  await pool.query(
    `INSERT INTO "booking_vouchers" (
       "voucher_id", "code", "discount_kind", "discount_value", "max_discount_vnd",
       "target_scope", "total_quota", "used_count", "reserved_count", "status",
       "valid_from_utc", "valid_until_utc"
     ) VALUES
       ($1, 'GIAM30K', 'FIXED', 30000, NULL, 'ALL', 100, 0, 0, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z'),
       ($2, 'GIAM10K', 'FIXED', 10000, NULL, 'COMBO_ELIGIBLE', 100, 0, 0, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z'),
       ($3, 'FREEALL', 'FIXED', 1000000, NULL, 'ALL', 100, 0, 0, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z'),
       ($4, 'LASTONE', 'FIXED', 25000, NULL, 'ALL', 1, 0, 0, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z')
     ON CONFLICT ("voucher_id") DO NOTHING`,
    [
      B03_FIXTURE_IDS.voucher30k,
      B03_FIXTURE_IDS.voucher10k,
      B03_FIXTURE_IDS.voucherZero,
      B03_FIXTURE_IDS.voucherLastQuota,
    ]
  );
}

export interface OrderComboDbSnapshot {
  readonly order: Record<string, unknown> | null;
  readonly hold: Record<string, unknown> | null;
  readonly seatAllocations: readonly Record<string, unknown>[];
  readonly revisions: readonly Record<string, unknown>[];
  readonly pricedLines: readonly Record<string, unknown>[];
  readonly comboSnapshots: readonly Record<string, unknown>[];
  readonly voucherReservations: readonly Record<string, unknown>[];
  readonly purchaseOperations: readonly Record<string, unknown>[];
  readonly purchasedHandover: Record<string, unknown> | null;
  readonly purchasedHandoverLines: readonly Record<string, unknown>[];
  readonly quotes: readonly Record<string, unknown>[];
}

/** Captures full DB state snapshot across orders, holds, seats, revisions, snapshots, vouchers, and B-05/B-06 tables. */
export async function readOrderComboDbSnapshot(
  pool: pg.Pool,
  orderId: string | null,
  showtimeId?: string
): Promise<OrderComboDbSnapshot> {
  if (!orderId) {
    const seats = showtimeId
      ? (
          await pool.query<Record<string, unknown>>(
            `SELECT * FROM "booking_showtime_seat_allocations" WHERE "showtime_id" = $1 ORDER BY "seat_id"`,
            [showtimeId]
          )
        ).rows
      : [];
    const quotes = (
      await pool.query<Record<string, unknown>>(
        `SELECT * FROM "booking_quotes" ORDER BY "created_at", "quote_id"`
      )
    ).rows;
    return {
      order: null,
      hold: null,
      seatAllocations: seats,
      revisions: [],
      pricedLines: [],
      comboSnapshots: [],
      voucherReservations: [],
      purchaseOperations: [],
      purchasedHandover: null,
      purchasedHandoverLines: [],
      quotes,
    };
  }

  const orderRes = await pool.query<Record<string, unknown>>(
    `SELECT * FROM "booking_orders" WHERE "order_id" = $1`,
    [orderId]
  );
  const order = orderRes.rows[0] ?? null;
  const holdId = order?.hold_id ? String(order.hold_id) : null;

  const hold = holdId
    ? (
        await pool.query<Record<string, unknown>>(
          `SELECT * FROM "booking_seat_holds" WHERE "hold_id" = $1`,
          [holdId]
        )
      ).rows[0] ?? null
    : null;

  const seatAllocations = holdId
    ? (
        await pool.query<Record<string, unknown>>(
          `SELECT * FROM "booking_showtime_seat_allocations" WHERE "hold_id" = $1 ORDER BY "seat_id"`,
          [holdId]
        )
      ).rows
    : [];

  const revisions = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_order_revisions" WHERE "order_id" = $1 ORDER BY "revision"`,
      [orderId]
    )
  ).rows;

  const pricedLines = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_order_priced_lines" WHERE "order_id" = $1 ORDER BY "revision", "sort_order"`,
      [orderId]
    )
  ).rows;

  const comboSnapshots = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_combo_order_line_snapshots" WHERE "order_id" = $1 ORDER BY "revision", "line_id"`,
      [orderId]
    )
  ).rows;

  const voucherReservations = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_order_voucher_reservations" WHERE "order_id" = $1 ORDER BY "created_at", "reservation_id"`,
      [orderId]
    )
  ).rows;

  const purchaseOperations = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_order_purchase_operations" WHERE "order_id" = $1 ORDER BY "generation"`,
      [orderId]
    )
  ).rows;

  const purchasedHandover =
    (
      await pool.query<Record<string, unknown>>(
        `SELECT * FROM "booking_combo_purchased_handovers" WHERE "order_id" = $1`,
        [orderId]
      )
    ).rows[0] ?? null;

  const purchasedHandoverLines = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_combo_purchased_handover_lines" WHERE "order_id" = $1 ORDER BY "line_id"`,
      [orderId]
    )
  ).rows;

  const quotes = (
    await pool.query<Record<string, unknown>>(
      `SELECT * FROM "booking_quotes" ORDER BY "created_at", "quote_id"`
    )
  ).rows;

  return {
    order,
    hold,
    seatAllocations,
    revisions,
    pricedLines,
    comboSnapshots,
    voucherReservations,
    purchaseOperations,
    purchasedHandover,
    purchasedHandoverLines,
    quotes,
  };
}
