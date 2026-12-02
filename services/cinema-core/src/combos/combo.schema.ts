/**
 * B-03 Add Order Combos — Cinema Core Drizzle Schema & Migration-Ready DDL Extensions (T005).
 *
 * Aligns cleanly with B-01 parent booking tables (`booking_showtimes`, `booking_combos`,
 * `booking_cinema_combos`, `booking_cinema_shifts`, `booking_order_revisions`,
 * `booking_order_priced_lines`) while keeping B-03 tables/DDL isolated under `src/combos/`
 * until T002 integration into `services/cinema-core/src/infrastructure/migrations/`.
 */

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

export interface StoredComboComponent {
  readonly name: string;
  readonly quantity: number;
  readonly unit: string;
}

export interface StoredPickupWindow {
  readonly shiftId: string;
  readonly businessDate: string;
  readonly timezone: string;
  readonly opensAtUtc: string;
  readonly closesAtUtc: string;
}

export interface StoredDiscountAllocationItem {
  readonly sourceKind: 'AUTO_CAMPAIGN' | 'VOUCHER';
  readonly sourceId: string;
  readonly amountVnd: string;
}

/**
 * M-08 Chain Combo Catalog.
 * Keeps durable `comboId` even when `isChainActive = false`; unitPriceVnd >= 0.
 */
export const bookingCombos = pgTable(
  'booking_combos',
  {
    comboId: varchar('combo_id', { length: 128 }).primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    description: text('description').notNull(),
    componentsJson: jsonb('components_json').$type<StoredComboComponent[]>().notNull(),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'bigint' }).notNull(),
    fulfillmentMethod: varchar('fulfillment_method', { length: 120 }).notNull(),
    isChainActive: boolean('is_chain_active').notNull().default(true),
    menuVersion: varchar('menu_version', { length: 64 }).notNull(),
    sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull().default(1n),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('booking_combos_price_nonneg_chk', sql`${t.unitPriceVnd} >= 0`),
    check('booking_combos_source_rev_pos_chk', sql`${t.sourceRevision} >= 1`),
  ]
);

/**
 * M-09 Per-Cinema Combo Availability.
 * Unique `(cinemaId, comboId)`; missing row means cinema does not offer combo when source verified.
 */
export const bookingCinemaCombos = pgTable(
  'booking_cinema_combos',
  {
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    comboId: varchar('combo_id', { length: 128 }).notNull(),
    isAvailable: boolean('is_available').notNull().default(true),
    menuVersion: varchar('menu_version', { length: 64 }).notNull(),
    sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull().default(1n),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'booking_cinema_combos_pk', columns: [t.cinemaId, t.comboId] }),
    foreignKey({
      name: 'booking_cinema_combos_combo_fk',
      columns: [t.comboId],
      foreignColumns: [bookingCombos.comboId],
    }).onDelete('restrict'),
    check('booking_cinema_combos_source_rev_pos_chk', sql`${t.sourceRevision} >= 1`),
  ]
);

/**
 * Published Cinema Service Shifts (Core schedule authority).
 * Increasing UTC window (`closes_at_utc > opens_at_utc`); preserves overnight next-day close.
 */
export const bookingCinemaShifts = pgTable(
  'booking_cinema_shifts',
  {
    shiftId: varchar('shift_id', { length: 128 }).primaryKey(),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    businessDate: date('business_date', { mode: 'string' }).notNull(),
    timezone: varchar('timezone', { length: 64 }).notNull(),
    opensAtUtc: timestamp('opens_at_utc', { withTimezone: true }).notNull(),
    closesAtUtc: timestamp('closes_at_utc', { withTimezone: true }).notNull(),
    sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull().default(1n),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('booking_cinema_shifts_scope_uidx').on(t.shiftId, t.cinemaId, t.businessDate),
    check('booking_cinema_shifts_window_chk', sql`${t.closesAtUtc} > ${t.opensAtUtc}`),
    check('booking_cinema_shifts_source_rev_pos_chk', sql`${t.sourceRevision} >= 1`),
  ]
);

/**
 * Published link between a showtime and its cinema/businessDate pickup shift.
 * Composite FK guarantees the linked shift belongs to the showtime's cinema AND businessDate.
 */
export const bookingShowtimeComboShifts = pgTable(
  'booking_showtime_combo_shifts',
  {
    showtimeId: varchar('showtime_id', { length: 128 }).primaryKey(),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    businessDate: date('business_date', { mode: 'string' }).notNull(),
    shiftId: varchar('shift_id', { length: 128 }).notNull(),
    sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull().default(1n),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'booking_showtime_combo_shifts_shift_fk',
      columns: [t.shiftId, t.cinemaId, t.businessDate],
      foreignColumns: [
        bookingCinemaShifts.shiftId,
        bookingCinemaShifts.cinemaId,
        bookingCinemaShifts.businessDate,
      ],
    }).onDelete('restrict'),
    check('booking_showtime_combo_shifts_rev_pos_chk', sql`${t.sourceRevision} >= 1`),
  ]
);

/**
 * Stable Source Lock Anchors independent of protected source data rows.
 * Survives insert/delete/re-create of `booking_cinema_combos` or schedule shifts.
 */
export const bookingSourceLockAnchors = pgTable(
  'booking_source_lock_anchors',
  {
    anchorId: bigint('anchor_id', { mode: 'bigint' }).primaryKey(),
    anchorKind: varchar('anchor_kind', { length: 32 }).notNull(),
    canonicalKey: text('canonical_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('booking_source_lock_anchors_kind_key_uidx').on(t.anchorKind, t.canonicalKey),
    check(
      'booking_source_lock_anchors_kind_chk',
      sql`${t.anchorKind} IN ('SHOWTIME', 'COMBO_CATALOG', 'CINEMA_COMBO', 'CINEMA_SHIFT')`
    ),
  ]
);

/**
 * Immutable B-03 line snapshot attached to B-01 `order_revisions` / `order_priced_lines`.
 * `lineId` is unique within `(orderId, revision)` and stores components, pickupWindow,
 * and source revisions needed for Method B start-purchase comparisons.
 */
export const bookingComboOrderLineSnapshots = pgTable(
  'booking_combo_order_line_snapshots',
  {
    orderId: varchar('order_id', { length: 128 }).notNull(),
    revision: integer('revision').notNull(),
    lineId: varchar('line_id', { length: 128 }).notNull(),
    comboId: varchar('combo_id', { length: 128 }).notNull(),
    comboName: varchar('combo_name', { length: 160 }).notNull(),
    componentsJson: jsonb('components_json').$type<StoredComboComponent[]>().notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'bigint' }).notNull(),
    fulfillmentMethod: varchar('fulfillment_method', { length: 120 }).notNull(),
    pickupShiftId: varchar('pickup_shift_id', { length: 128 }).notNull(),
    pickupBusinessDate: date('pickup_business_date', { mode: 'string' }).notNull(),
    pickupTimezone: varchar('pickup_timezone', { length: 64 }).notNull(),
    pickupOpensAtUtc: timestamp('pickup_opens_at_utc', { withTimezone: true }).notNull(),
    pickupClosesAtUtc: timestamp('pickup_closes_at_utc', { withTimezone: true }).notNull(),
    baseAmountVnd: bigint('base_amount_vnd', { mode: 'bigint' }).notNull(),
    discountBreakdownJson: jsonb('discount_breakdown_json')
      .$type<StoredDiscountAllocationItem[]>()
      .notNull(),
    payableAmountVnd: bigint('payable_amount_vnd', { mode: 'bigint' }).notNull(),
    sourceComboRevision: bigint('source_combo_revision', { mode: 'bigint' }).notNull(),
    sourceCinemaComboRevision: bigint('source_cinema_combo_revision', { mode: 'bigint' }).notNull(),
    sourceShiftRevision: bigint('source_shift_revision', { mode: 'bigint' }).notNull(),
    sourceShowtimeShiftRevision: bigint('source_showtime_shift_revision', {
      mode: 'bigint',
    }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'booking_combo_order_line_snapshots_pk',
      columns: [t.orderId, t.revision, t.lineId],
    }),
    index('booking_combo_order_line_snapshots_combo_idx').on(t.orderId, t.revision, t.comboId),
    check('booking_combo_line_snap_rev_pos_chk', sql`${t.revision} >= 1 AND ${t.quantity} >= 1`),
    check(
      'booking_combo_line_snap_amounts_chk',
      sql`${t.unitPriceVnd} >= 0 AND ${t.baseAmountVnd} >= 0 AND ${t.payableAmountVnd} >= 0`
    ),
    check(
      'booking_combo_line_snap_shift_window_chk',
      sql`${t.pickupClosesAtUtc} > ${t.pickupOpensAtUtc}`
    ),
  ]
);

/**
 * Immutable B-06 Purchased Combo Handover Header (for O-04 pickup claim and O-07 incidents).
 * Created ONLY once Core confirms purchase of a revision containing combo lines (POSITIVE or ZERO).
 */
export const bookingComboPurchasedHandovers = pgTable(
  'booking_combo_purchased_handovers',
  {
    orderId: varchar('order_id', { length: 128 }).primaryKey(),
    paidRevision: integer('paid_revision').notNull(),
    purchaseGeneration: integer('purchase_generation').notNull(),
    branch: varchar('branch', { length: 16 }).notNull(),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    showtimeId: varchar('showtime_id', { length: 128 }).notNull(),
    pickupShiftId: varchar('pickup_shift_id', { length: 128 }).notNull(),
    pickupBusinessDate: date('pickup_business_date', { mode: 'string' }).notNull(),
    pickupTimezone: varchar('pickup_timezone', { length: 64 }).notNull(),
    pickupOpensAtUtc: timestamp('pickup_opens_at_utc', { withTimezone: true }).notNull(),
    pickupClosesAtUtc: timestamp('pickup_closes_at_utc', { withTimezone: true }).notNull(),
    totalComboPaidVnd: bigint('total_combo_paid_vnd', { mode: 'bigint' }).notNull(),
    claimStatus: varchar('claim_status', { length: 32 }).notNull().default('READY_FOR_PICKUP'),
    claimedAtUtc: timestamp('claimed_at_utc', { withTimezone: true }),
    confirmedAtUtc: timestamp('confirmed_at_utc', { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      'booking_combo_handover_branch_chk',
      sql`${t.branch} IN ('POSITIVE', 'ZERO')`
    ),
    check(
      'booking_combo_handover_claim_chk',
      sql`${t.claimStatus} IN ('READY_FOR_PICKUP', 'CLAIMED')`
    ),
    check(
      'booking_combo_handover_pos_chk',
      sql`${t.paidRevision} >= 1 AND ${t.purchaseGeneration} >= 1 AND ${t.totalComboPaidVnd} >= 0`
    ),
    check(
      'booking_combo_handover_shift_chk',
      sql`${t.pickupClosesAtUtc} > ${t.pickupOpensAtUtc}`
    ),
  ]
);

/**
 * Immutable B-06 Purchased Combo Handover Lines keyed by `(orderId, lineId)`.
 */
export const bookingComboPurchasedHandoverLines = pgTable(
  'booking_combo_purchased_handover_lines',
  {
    orderId: varchar('order_id', { length: 128 }).notNull(),
    paidRevision: integer('paid_revision').notNull(),
    lineId: varchar('line_id', { length: 128 }).notNull(),
    comboId: varchar('combo_id', { length: 128 }).notNull(),
    comboName: varchar('combo_name', { length: 160 }).notNull(),
    componentsJson: jsonb('components_json').$type<StoredComboComponent[]>().notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'bigint' }).notNull(),
    baseAmountVnd: bigint('base_amount_vnd', { mode: 'bigint' }).notNull(),
    discountBreakdownJson: jsonb('discount_breakdown_json')
      .$type<StoredDiscountAllocationItem[]>()
      .notNull(),
    paidAmountVnd: bigint('paid_amount_vnd', { mode: 'bigint' }).notNull(),
    fulfillmentMethod: varchar('fulfillment_method', { length: 120 }).notNull(),
  },
  (t) => [
    primaryKey({
      name: 'booking_combo_purchased_handover_lines_pk',
      columns: [t.orderId, t.lineId],
    }),
    foreignKey({
      name: 'booking_combo_handover_lines_hdr_fk',
      columns: [t.orderId],
      foreignColumns: [bookingComboPurchasedHandovers.orderId],
    }).onDelete('restrict'),
    check(
      'booking_combo_handover_line_amounts_chk',
      sql`${t.quantity} >= 1 AND ${t.unitPriceVnd} >= 0 AND ${t.baseAmountVnd} >= 0 AND ${t.paidAmountVnd} >= 0`
    ),
  ]
);

/**
 * Idempotent SQL DDL extension script aligned with B-01 `0005_booking_order_schema.sql`.
 * Safe to execute against clean B-01 DBs, legacy running DBs with existing `booking_combos`
 * / `booking_order_revisions` rows, or re-executed repeatedly without losing historical data.
 */
export const BOOKING_COMBO_EXTENSIONS_MIGRATION_SQL = `
ALTER TABLE IF EXISTS "booking_combos"
  ADD COLUMN IF NOT EXISTS "source_revision" bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_combos')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'booking_combos_source_rev_pos_chk') THEN
    ALTER TABLE "booking_combos"
      ADD CONSTRAINT "booking_combos_source_rev_pos_chk" CHECK ("source_revision" >= 1);
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE IF EXISTS "booking_cinema_combos"
  ADD COLUMN IF NOT EXISTS "source_revision" bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_cinema_combos')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'booking_cinema_combos_source_rev_pos_chk') THEN
    ALTER TABLE "booking_cinema_combos"
      ADD CONSTRAINT "booking_cinema_combos_source_rev_pos_chk" CHECK ("source_revision" >= 1);
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE IF EXISTS "booking_cinema_shifts"
  ADD COLUMN IF NOT EXISTS "source_revision" bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_cinema_shifts')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'booking_cinema_shifts_source_rev_pos_chk') THEN
    ALTER TABLE "booking_cinema_shifts"
      ADD CONSTRAINT "booking_cinema_shifts_source_rev_pos_chk" CHECK ("source_revision" >= 1);
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_cinema_shifts_scope_uidx"
  ON "booking_cinema_shifts" ("shift_id", "cinema_id", "business_date");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_showtime_combo_shifts" (
  "showtime_id" varchar(128) PRIMARY KEY REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "cinema_id" varchar(128) NOT NULL,
  "business_date" date NOT NULL,
  "shift_id" varchar(128) NOT NULL,
  "source_revision" bigint NOT NULL DEFAULT 1,
  "updated_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_showtime_combo_shifts_rev_pos_chk" CHECK ("source_revision" >= 1),
  CONSTRAINT "booking_showtime_combo_shifts_shift_fk"
    FOREIGN KEY ("shift_id", "cinema_id", "business_date")
    REFERENCES "booking_cinema_shifts"("shift_id", "cinema_id", "business_date") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_source_lock_anchors" (
  "anchor_id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "anchor_kind" varchar(32) NOT NULL,
  "canonical_key" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_source_lock_anchors_kind_chk"
    CHECK ("anchor_kind" IN ('SHOWTIME', 'COMBO_CATALOG', 'CINEMA_COMBO', 'CINEMA_SHIFT'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_source_lock_anchors_kind_key_uidx"
  ON "booking_source_lock_anchors" ("anchor_kind", "canonical_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_combo_order_line_snapshots" (
  "order_id" varchar(128) NOT NULL,
  "revision" integer NOT NULL,
  "line_id" varchar(128) NOT NULL,
  "combo_id" varchar(128) NOT NULL,
  "combo_name" varchar(160) NOT NULL,
  "components_json" jsonb NOT NULL,
  "quantity" integer NOT NULL,
  "unit_price_vnd" bigint NOT NULL,
  "fulfillment_method" varchar(120) NOT NULL,
  "pickup_shift_id" varchar(128) NOT NULL,
  "pickup_business_date" date NOT NULL,
  "pickup_timezone" varchar(64) NOT NULL,
  "pickup_opens_at_utc" timestamptz NOT NULL,
  "pickup_closes_at_utc" timestamptz NOT NULL,
  "base_amount_vnd" bigint NOT NULL,
  "discount_breakdown_json" jsonb NOT NULL,
  "payable_amount_vnd" bigint NOT NULL,
  "source_combo_revision" bigint NOT NULL,
  "source_cinema_combo_revision" bigint NOT NULL,
  "source_shift_revision" bigint NOT NULL,
  "source_showtime_shift_revision" bigint NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "booking_combo_order_line_snapshots_pk" PRIMARY KEY ("order_id", "revision", "line_id"),
  CONSTRAINT "booking_combo_order_line_snapshots_rev_fk"
    FOREIGN KEY ("order_id", "revision")
    REFERENCES "booking_order_revisions"("order_id", "revision") ON DELETE RESTRICT,
  CONSTRAINT "booking_combo_line_snap_rev_pos_chk" CHECK ("revision" >= 1 AND "quantity" >= 1),
  CONSTRAINT "booking_combo_line_snap_amounts_chk"
    CHECK ("unit_price_vnd" >= 0 AND "base_amount_vnd" >= 0 AND "payable_amount_vnd" >= 0),
  CONSTRAINT "booking_combo_line_snap_shift_window_chk" CHECK ("pickup_closes_at_utc" > "pickup_opens_at_utc")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "booking_combo_order_line_snapshots_combo_idx"
  ON "booking_combo_order_line_snapshots" ("order_id", "revision", "combo_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_combo_purchased_handovers" (
  "order_id" varchar(128) PRIMARY KEY REFERENCES "booking_orders"("order_id") ON DELETE RESTRICT,
  "paid_revision" integer NOT NULL,
  "purchase_generation" integer NOT NULL,
  "branch" varchar(16) NOT NULL,
  "cinema_id" varchar(128) NOT NULL,
  "showtime_id" varchar(128) NOT NULL REFERENCES "booking_showtimes"("showtime_id") ON DELETE RESTRICT,
  "pickup_shift_id" varchar(128) NOT NULL,
  "pickup_business_date" date NOT NULL,
  "pickup_timezone" varchar(64) NOT NULL,
  "pickup_opens_at_utc" timestamptz NOT NULL,
  "pickup_closes_at_utc" timestamptz NOT NULL,
  "total_combo_paid_vnd" bigint NOT NULL,
  "claim_status" varchar(32) NOT NULL DEFAULT 'READY_FOR_PICKUP',
  "claimed_at_utc" timestamptz,
  "confirmed_at_utc" timestamptz NOT NULL,
  CONSTRAINT "booking_combo_handover_rev_fk"
    FOREIGN KEY ("order_id", "paid_revision")
    REFERENCES "booking_order_revisions"("order_id", "revision") ON DELETE RESTRICT,
  CONSTRAINT "booking_combo_handover_branch_chk" CHECK ("branch" IN ('POSITIVE', 'ZERO')),
  CONSTRAINT "booking_combo_handover_claim_chk" CHECK ("claim_status" IN ('READY_FOR_PICKUP', 'CLAIMED')),
  CONSTRAINT "booking_combo_handover_pos_chk"
    CHECK ("paid_revision" >= 1 AND "purchase_generation" >= 1 AND "total_combo_paid_vnd" >= 0),
  CONSTRAINT "booking_combo_handover_shift_chk" CHECK ("pickup_closes_at_utc" > "pickup_opens_at_utc")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "booking_combo_purchased_handover_lines" (
  "order_id" varchar(128) NOT NULL REFERENCES "booking_combo_purchased_handovers"("order_id") ON DELETE RESTRICT,
  "paid_revision" integer NOT NULL,
  "line_id" varchar(128) NOT NULL,
  "combo_id" varchar(128) NOT NULL,
  "combo_name" varchar(160) NOT NULL,
  "components_json" jsonb NOT NULL,
  "quantity" integer NOT NULL,
  "unit_price_vnd" bigint NOT NULL,
  "base_amount_vnd" bigint NOT NULL,
  "discount_breakdown_json" jsonb NOT NULL,
  "paid_amount_vnd" bigint NOT NULL,
  "fulfillment_method" varchar(120) NOT NULL,
  CONSTRAINT "booking_combo_purchased_handover_lines_pk" PRIMARY KEY ("order_id", "line_id"),
  CONSTRAINT "booking_combo_handover_line_amounts_chk"
    CHECK ("quantity" >= 1 AND "unit_price_vnd" >= 0 AND "base_amount_vnd" >= 0 AND "paid_amount_vnd" >= 0)
);
`;
