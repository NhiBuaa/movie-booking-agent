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
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

// ============================================================================
// Migration Ledger
// ============================================================================

export const coreSchemaMigrations = pgTable('core_schema_migrations', {
  version: varchar('version', { length: 32 }).primaryKey(),
  filename: text('filename').notNull().unique(),
  checksumSha256: varchar('checksum_sha256', { length: 64 }).notNull(),
  adoptedPreexisting: boolean('adopted_preexisting').notNull().default(false),
  appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .default(sql`clock_timestamp()`),
});

// ============================================================================
// Showtimes, Layouts, Seats & Sweetbox Pairs (M-03 / M-04 Core Snapshots)
// ============================================================================

export const bookingSeatLayouts = pgTable(
  'booking_seat_layouts',
  {
    layoutId: varchar('layout_id', { length: 128 }).primaryKey(),
    layoutVersion: integer('layout_version').notNull().default(1),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    cinemaName: varchar('cinema_name', { length: 160 }).notNull(),
    auditoriumId: varchar('auditorium_id', { length: 128 }).notNull(),
    auditoriumName: varchar('auditorium_name', { length: 160 }).notNull(),
    totalRows: integer('total_rows').notNull(),
    totalCols: integer('total_cols').notNull(),
    totalSeats: integer('total_seats').notNull(),
    metadataJson: jsonb('metadata_json').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check('booking_seat_layouts_pos_chk', sql`${table.layoutVersion} >= 1 AND ${table.totalSeats} >= 1`),
  ]
);

export const bookingLayoutSeats = pgTable(
  'booking_layout_seats',
  {
    layoutId: varchar('layout_id', { length: 128 })
      .notNull()
      .references(() => bookingSeatLayouts.layoutId, { onDelete: 'restrict' }),
    seatId: varchar('seat_id', { length: 32 }).notNull(),
    rowLabel: varchar('row_label', { length: 16 }).notNull(),
    colNumber: integer('col_number').notNull(),
    seatType: varchar('seat_type', { length: 24 }).notNull(),
    pairId: varchar('pair_id', { length: 64 }),
    isMaintenance: boolean('is_maintenance').notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.layoutId, table.seatId], name: 'booking_layout_seats_pk' }),
    check('booking_layout_seats_type_chk', sql`${table.seatType} IN ('standard', 'vip', 'sweetbox')`),
    check('booking_layout_seats_col_chk', sql`${table.colNumber} >= 1`),
  ]
);

export const bookingSweetboxPairs = pgTable(
  'booking_sweetbox_pairs',
  {
    layoutId: varchar('layout_id', { length: 128 }).notNull(),
    pairId: varchar('pair_id', { length: 64 }).notNull(),
    firstSeatId: varchar('first_seat_id', { length: 32 }).notNull(),
    secondSeatId: varchar('second_seat_id', { length: 32 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.layoutId, table.pairId], name: 'booking_sweetbox_pairs_pk' }),
    check('booking_sweetbox_pairs_distinct_chk', sql`${table.firstSeatId} <> ${table.secondSeatId}`),
    foreignKey({
      columns: [table.layoutId, table.firstSeatId],
      foreignColumns: [bookingLayoutSeats.layoutId, bookingLayoutSeats.seatId],
      name: 'booking_sweetbox_first_seat_fk',
    }),
    foreignKey({
      columns: [table.layoutId, table.secondSeatId],
      foreignColumns: [bookingLayoutSeats.layoutId, bookingLayoutSeats.seatId],
      name: 'booking_sweetbox_second_seat_fk',
    }),
    uniqueIndex('booking_sweetbox_first_seat_uidx').on(table.layoutId, table.firstSeatId),
    uniqueIndex('booking_sweetbox_second_seat_uidx').on(table.layoutId, table.secondSeatId),
  ]
);

export const bookingShowtimes = pgTable(
  'booking_showtimes',
  {
    showtimeId: varchar('showtime_id', { length: 128 }).primaryKey(),
    layoutId: varchar('layout_id', { length: 128 })
      .notNull()
      .references(() => bookingSeatLayouts.layoutId, { onDelete: 'restrict' }),
    layoutVersion: integer('layout_version').notNull(),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    auditoriumId: varchar('auditorium_id', { length: 128 }).notNull(),
    startsAtUtc: timestamp('starts_at_utc', { withTimezone: true, mode: 'date' }).notNull(),
    saleCutoffAtUtc: timestamp('sale_cutoff_at_utc', { withTimezone: true, mode: 'date' }).notNull(),
    saleStatus: varchar('sale_status', { length: 24 }).notNull().default('ACTIVE'),
    pricingVersion: varchar('pricing_version', { length: 64 }).notNull(),
    comboMenuVersion: varchar('combo_menu_version', { length: 64 }).notNull(),
    admissionPolicyVersion: integer('admission_policy_version').notNull().default(1),
    admissionAgeRating: varchar('admission_age_rating', { length: 32 }).notNull(),
    admissionChildCurfewNotice: text('admission_child_curfew_notice').notNull(),
    admissionIdRequirementNotice: text('admission_id_requirement_notice').notNull(),
    sourceUpdatedAt: timestamp('source_updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      'booking_showtimes_status_chk',
      sql`${table.saleStatus} IN ('ACTIVE', 'SUSPENDED', 'CANCELLED')`
    ),
    check('booking_showtimes_cutoff_chk', sql`${table.saleCutoffAtUtc} <= ${table.startsAtUtc}`),
    check('booking_showtimes_versions_chk', sql`${table.layoutVersion} >= 1 AND ${table.admissionPolicyVersion} >= 1`),
  ]
);

// ============================================================================
// Pricing Rules, Auto Campaigns, Combos & Shifts (M-02 / M-08 / M-09)
// ============================================================================

export const bookingTicketPricingRules = pgTable(
  'booking_ticket_pricing_rules',
  {
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
    pricingVersion: varchar('pricing_version', { length: 64 }).notNull(),
    seatType: varchar('seat_type', { length: 24 }).notNull(),
    priceVnd: bigint('price_vnd', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.showtimeId, table.pricingVersion, table.seatType],
      name: 'booking_ticket_pricing_rules_pk',
    }),
    check('booking_ticket_pricing_seat_type_chk', sql`${table.seatType} IN ('standard', 'vip', 'sweetbox')`),
    check('booking_ticket_pricing_nonneg_chk', sql`${table.priceVnd} >= 0`),
  ]
);

export const bookingDiscountCampaigns = pgTable(
  'booking_discount_campaigns',
  {
    campaignId: varchar('campaign_id', { length: 128 }).primaryKey(),
    pricingVersion: varchar('pricing_version', { length: 64 }).notNull(),
    targetKind: varchar('target_kind', { length: 24 }).notNull(),
    seatTypeFilter: varchar('seat_type_filter', { length: 24 }),
    discountKind: varchar('discount_kind', { length: 24 }).notNull(),
    discountValue: bigint('discount_value', { mode: 'bigint' }).notNull(),
    maxDiscountVnd: bigint('max_discount_vnd', { mode: 'bigint' }),
    stackableWithVoucher: boolean('stackable_with_voucher').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
  },
  (table) => [
    check('booking_discount_target_chk', sql`${table.targetKind} IN ('TICKET', 'COMBO', 'ALL')`),
    check('booking_discount_kind_chk', sql`${table.discountKind} IN ('FIXED', 'PERCENT')`),
    check('booking_discount_nonneg_chk', sql`${table.discountValue} >= 0`),
  ]
);

export const bookingCombos = pgTable(
  'booking_combos',
  {
    comboId: varchar('combo_id', { length: 128 }).primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    description: text('description').notNull(),
    componentsJson: jsonb('components_json').notNull(),
    unitPriceVnd: bigint('unit_price_vnd', { mode: 'bigint' }).notNull(),
    fulfillmentMethod: varchar('fulfillment_method', { length: 120 }).notNull(),
    isChainActive: boolean('is_chain_active').notNull().default(true),
    menuVersion: varchar('menu_version', { length: 64 }).notNull(),
  },
  (table) => [check('booking_combos_price_nonneg_chk', sql`${table.unitPriceVnd} >= 0`)]
);

export const bookingCinemaCombos = pgTable(
  'booking_cinema_combos',
  {
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    comboId: varchar('combo_id', { length: 128 })
      .notNull()
      .references(() => bookingCombos.comboId, { onDelete: 'restrict' }),
    isAvailable: boolean('is_available').notNull().default(true),
    menuVersion: varchar('menu_version', { length: 64 }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.cinemaId, table.comboId], name: 'booking_cinema_combos_pk' })]
);

export const bookingCinemaShifts = pgTable(
  'booking_cinema_shifts',
  {
    shiftId: varchar('shift_id', { length: 128 }).primaryKey(),
    cinemaId: varchar('cinema_id', { length: 128 }).notNull(),
    businessDate: date('business_date', { mode: 'string' }).notNull(),
    timezone: varchar('timezone', { length: 64 }).notNull(),
    opensAtUtc: timestamp('opens_at_utc', { withTimezone: true, mode: 'date' }).notNull(),
    closesAtUtc: timestamp('closes_at_utc', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [check('booking_cinema_shifts_window_chk', sql`${table.closesAtUtc} > ${table.opensAtUtc}`)]
);

// ============================================================================
// Holds, Allocations, Quotes & Orders (Authoritative Booking Core)
// ============================================================================

export const bookingSeatHolds = pgTable(
  'booking_seat_holds',
  {
    holdId: varchar('hold_id', { length: 128 }).primaryKey(),
    subjectUserId: uuid('subject_user_id').notNull(),
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
    seatCount: integer('seat_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp() + interval '300 seconds'`),
    status: varchar('status', { length: 24 }).notNull().default('ACTIVE'),
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('booking_seat_holds_count_chk', sql`${table.seatCount} BETWEEN 1 AND 6`),
    check(
      'booking_seat_holds_status_chk',
      sql`${table.status} IN ('ACTIVE', 'RELEASED', 'CONVERTED', 'EXPIRED')`
    ),
    check(
      'booking_seat_holds_ttl_chk',
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '301 seconds'`
    ),
    uniqueIndex('booking_seat_holds_one_active_per_subject_uidx')
      .on(table.subjectUserId)
      .where(sql`${table.status} = 'ACTIVE'`),
    index('booking_seat_holds_showtime_status_idx').on(table.showtimeId, table.status, table.expiresAt),
  ]
);

export const bookingSeatHoldItems = pgTable(
  'booking_seat_hold_items',
  {
    holdId: varchar('hold_id', { length: 128 })
      .notNull()
      .references(() => bookingSeatHolds.holdId, { onDelete: 'restrict' }),
    seatId: varchar('seat_id', { length: 32 }).notNull(),
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
  },
  (table) => [primaryKey({ columns: [table.holdId, table.seatId], name: 'booking_seat_hold_items_pk' })]
);

export const bookingShowtimeSeatAllocations = pgTable(
  'booking_showtime_seat_allocations',
  {
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
    seatId: varchar('seat_id', { length: 32 }).notNull(),
    allocationType: varchar('allocation_type', { length: 16 }).notNull(),
    holdId: varchar('hold_id', { length: 128 }).references(() => bookingSeatHolds.holdId, {
      onDelete: 'restrict',
    }),
    ticketId: varchar('ticket_id', { length: 128 }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    primaryKey({
      columns: [table.showtimeId, table.seatId],
      name: 'booking_showtime_seat_allocations_pk',
    }),
    check('booking_seat_alloc_type_chk', sql`${table.allocationType} IN ('HOLD', 'TICKET')`),
    check(
      'booking_seat_alloc_variant_chk',
      sql`(${table.allocationType} = 'HOLD' AND ${table.holdId} IS NOT NULL AND ${table.expiresAt} IS NOT NULL AND ${table.ticketId} IS NULL) OR (${table.allocationType} = 'TICKET' AND ${table.ticketId} IS NOT NULL AND ${table.holdId} IS NULL)`
    ),
    index('booking_seat_alloc_hold_idx').on(table.holdId),
  ]
);

export const bookingQuotes = pgTable(
  'booking_quotes',
  {
    quoteId: varchar('quote_id', { length: 128 }).primaryKey(),
    quoteVersion: integer('quote_version').notNull().default(1),
    kind: varchar('kind', { length: 16 }).notNull(),
    subjectUserId: uuid('subject_user_id').notNull(),
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
    orderId: varchar('order_id', { length: 128 }),
    holdId: varchar('hold_id', { length: 128 }),
    baseRevision: integer('base_revision'),
    seatIdsJson: jsonb('seat_ids_json').notNull(),
    comboSelectionsJson: jsonb('combo_selections_json').notNull(),
    voucherCodeHash: varchar('voucher_code_hash', { length: 128 }),
    voucherId: varchar('voucher_id', { length: 128 }),
    canonicalDigest: varchar('canonical_digest', { length: 128 }).notNull(),
    pricingVersion: varchar('pricing_version', { length: 64 }).notNull(),
    comboMenuVersion: varchar('combo_menu_version', { length: 64 }).notNull(),
    admissionPolicyVersion: integer('admission_policy_version').notNull(),
    admissionPolicySnapshotJson: jsonb('admission_policy_snapshot_json').notNull(),
    linesJson: jsonb('lines_json').notNull(),
    betterWithoutVoucherJson: jsonb('better_without_voucher_json'),
    totalBaseVnd: bigint('total_base_vnd', { mode: 'bigint' }).notNull(),
    totalAutoDiscountVnd: bigint('total_auto_discount_vnd', { mode: 'bigint' }).notNull(),
    totalVoucherDiscountVnd: bigint('total_voucher_discount_vnd', { mode: 'bigint' }).notNull(),
    totalPayableVnd: bigint('total_payable_vnd', { mode: 'bigint' }).notNull(),
    status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
    consumedByOperationId: uuid('consumed_by_operation_id'),
    consumedOrderId: varchar('consumed_order_id', { length: 128 }),
    consumedRevision: integer('consumed_revision'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check('booking_quotes_kind_chk', sql`${table.kind} IN ('CREATE', 'REVISE')`),
    check('booking_quotes_status_chk', sql`${table.status} IN ('ACTIVE', 'CONSUMED', 'EXPIRED')`),
    check(
      'booking_quotes_math_chk',
      sql`${table.totalBaseVnd} >= 0 AND ${table.totalAutoDiscountVnd} >= 0 AND ${table.totalVoucherDiscountVnd} >= 0 AND ${table.totalPayableVnd} >= 0 AND ${table.totalBaseVnd} - ${table.totalAutoDiscountVnd} - ${table.totalVoucherDiscountVnd} = ${table.totalPayableVnd}`
    ),
    check('booking_quotes_ttl_chk', sql`${table.expiresAt} <= ${table.createdAt} + interval '601 seconds'`),
    index('booking_quotes_subject_status_idx').on(table.subjectUserId, table.status, table.expiresAt),
  ]
);

export const bookingOrders = pgTable(
  'booking_orders',
  {
    orderId: varchar('order_id', { length: 128 }).primaryKey(),
    subjectUserId: uuid('subject_user_id').notNull(),
    showtimeId: varchar('showtime_id', { length: 128 })
      .notNull()
      .references(() => bookingShowtimes.showtimeId, { onDelete: 'restrict' }),
    holdId: varchar('hold_id', { length: 128 })
      .notNull()
      .unique()
      .references(() => bookingSeatHolds.holdId, { onDelete: 'restrict' }),
    currentRevision: integer('current_revision').notNull().default(1),
    purchaseGeneration: integer('purchase_generation').notNull().default(1),
    orderStatus: varchar('order_status', { length: 32 }).notNull().default('OPEN'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      'booking_orders_status_chk',
      sql`${table.orderStatus} IN ('OPEN', 'PURCHASE_IN_PROGRESS', 'CONFIRMED', 'RELEASED', 'EXPIRED')`
    ),
    check(
      'booking_orders_counters_chk',
      sql`${table.currentRevision} >= 1 AND ${table.purchaseGeneration} >= 1`
    ),
    index('booking_orders_subject_idx').on(table.subjectUserId, table.orderStatus),
  ]
);

export const bookingOrderRevisions = pgTable(
  'booking_order_revisions',
  {
    revisionId: varchar('revision_id', { length: 128 }).primaryKey(),
    orderId: varchar('order_id', { length: 128 })
      .notNull()
      .references(() => bookingOrders.orderId, { onDelete: 'restrict' }),
    revision: integer('revision').notNull(),
    quoteId: varchar('quote_id', { length: 128 })
      .notNull()
      .references(() => bookingQuotes.quoteId, { onDelete: 'restrict' }),
    canonicalDigest: varchar('canonical_digest', { length: 128 }).notNull(),
    totalBaseVnd: bigint('total_base_vnd', { mode: 'bigint' }).notNull(),
    totalDiscountVnd: bigint('total_discount_vnd', { mode: 'bigint' }).notNull(),
    totalPayableVnd: bigint('total_payable_vnd', { mode: 'bigint' }).notNull(),
    branch: varchar('branch', { length: 16 }).notNull(),
    admissionPolicyVersion: integer('admission_policy_version').notNull(),
    admissionPolicySnapshotJson: jsonb('admission_policy_snapshot_json').notNull(),
    confirmedAdmissionGroupAck: boolean('confirmed_admission_group_ack').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    uniqueIndex('booking_order_revisions_order_rev_uidx').on(table.orderId, table.revision),
    check('booking_order_rev_branch_chk', sql`${table.branch} IN ('POSITIVE', 'ZERO')`),
    check('booking_order_rev_ack_chk', sql`${table.confirmedAdmissionGroupAck} = true`),
    check(
      'booking_order_rev_math_chk',
      sql`${table.totalBaseVnd} >= 0 AND ${table.totalDiscountVnd} >= 0 AND ${table.totalPayableVnd} >= 0 AND ${table.totalBaseVnd} - ${table.totalDiscountVnd} = ${table.totalPayableVnd}`
    ),
  ]
);

export const bookingOrderPricedLines = pgTable(
  'booking_order_priced_lines',
  {
    linePk: varchar('line_pk', { length: 160 }).primaryKey(),
    orderId: varchar('order_id', { length: 128 }).notNull(),
    revision: integer('revision').notNull(),
    lineId: varchar('line_id', { length: 128 }).notNull(),
    lineKind: varchar('line_kind', { length: 16 }).notNull(),
    refId: varchar('ref_id', { length: 128 }).notNull(),
    label: varchar('label', { length: 160 }).notNull(),
    unitKind: varchar('unit_kind', { length: 24 }),
    quantity: integer('quantity').notNull(),
    sortOrder: integer('sort_order').notNull(),
    baseAmountVnd: bigint('base_amount_vnd', { mode: 'bigint' }).notNull(),
    autoDiscountVnd: bigint('auto_discount_vnd', { mode: 'bigint' }).notNull(),
    autoDiscountCampaignId: varchar('auto_discount_campaign_id', { length: 128 }),
    voucherDiscountVnd: bigint('voucher_discount_vnd', { mode: 'bigint' }).notNull(),
    finalAmountVnd: bigint('final_amount_vnd', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orderId, table.revision],
      foreignColumns: [bookingOrderRevisions.orderId, bookingOrderRevisions.revision],
      name: 'booking_priced_lines_rev_fk',
    }),
    uniqueIndex('booking_priced_lines_order_rev_line_uidx').on(table.orderId, table.revision, table.lineId),
    check('booking_priced_lines_kind_chk', sql`${table.lineKind} IN ('TICKET', 'COMBO')`),
    check(
      'booking_priced_lines_math_chk',
      sql`${table.quantity} >= 1 AND ${table.baseAmountVnd} >= 0 AND ${table.autoDiscountVnd} >= 0 AND ${table.voucherDiscountVnd} >= 0 AND ${table.finalAmountVnd} >= 0 AND ${table.baseAmountVnd} - ${table.autoDiscountVnd} - ${table.voucherDiscountVnd} = ${table.finalAmountVnd}`
    ),
  ]
);

export const bookingOrderLineSeats = pgTable(
  'booking_order_line_seats',
  {
    linePk: varchar('line_pk', { length: 160 })
      .notNull()
      .references(() => bookingOrderPricedLines.linePk, { onDelete: 'restrict' }),
    seatId: varchar('seat_id', { length: 32 }).notNull(),
    seatPosition: integer('seat_position').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.linePk, table.seatId], name: 'booking_order_line_seats_pk' }),
    check('booking_order_line_seats_pos_chk', sql`${table.seatPosition} >= 1`),
  ]
);

export const bookingOrderDiscounts = pgTable(
  'booking_order_discounts',
  {
    discountPk: varchar('discount_pk', { length: 160 }).primaryKey(),
    orderId: varchar('order_id', { length: 128 }).notNull(),
    revision: integer('revision').notNull(),
    lineId: varchar('line_id', { length: 128 }).notNull(),
    sourceKind: varchar('source_kind', { length: 24 }).notNull(),
    sourceId: varchar('source_id', { length: 128 }).notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orderId, table.revision],
      foreignColumns: [bookingOrderRevisions.orderId, bookingOrderRevisions.revision],
      name: 'booking_order_discounts_rev_fk',
    }),
    check('booking_order_discounts_source_chk', sql`${table.sourceKind} IN ('AUTO_CAMPAIGN', 'VOUCHER')`),
    check('booking_order_discounts_nonneg_chk', sql`${table.amountVnd} >= 0`),
  ]
);

// ============================================================================
// Vouchers & Purchase Handoff Seam (L-02 / M-10 / B-05 / B-06 Boundaries)
// ============================================================================

export const bookingVouchers = pgTable(
  'booking_vouchers',
  {
    voucherId: varchar('voucher_id', { length: 128 }).primaryKey(),
    code: varchar('code', { length: 64 }).notNull().unique(),
    ownerUserId: uuid('owner_user_id'),
    isPersonal: boolean('is_personal').notNull().default(false),
    isPointsExchange: boolean('is_points_exchange').notNull().default(false),
    discountKind: varchar('discount_kind', { length: 16 }).notNull(),
    discountValue: bigint('discount_value', { mode: 'bigint' }).notNull(),
    maxDiscountVnd: bigint('max_discount_vnd', { mode: 'bigint' }),
    minSpendAfterAutoVnd: bigint('min_spend_after_auto_vnd', { mode: 'bigint' }).notNull().default(0n),
    totalQuota: integer('total_quota').notNull(),
    usedCount: integer('used_count').notNull().default(0),
    reservedCount: integer('reserved_count').notNull().default(0),
    status: varchar('status', { length: 24 }).notNull().default('ACTIVE'),
    conditionVersion: integer('condition_version').notNull().default(1),
    validFromUtc: timestamp('valid_from_utc', { withTimezone: true, mode: 'date' }).notNull(),
    validUntilUtc: timestamp('valid_until_utc', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    check(
      'booking_vouchers_personal_owner_chk',
      sql`(${table.isPersonal} = false) OR (${table.ownerUserId} IS NOT NULL)`
    ),
    check('booking_vouchers_kind_chk', sql`${table.discountKind} IN ('FIXED', 'PERCENT')`),
    check(
      'booking_vouchers_status_chk',
      sql`${table.status} IN ('ACTIVE', 'REVOKED', 'EXHAUSTED', 'EXPIRED')`
    ),
    check(
      'booking_vouchers_quota_chk',
      sql`${table.totalQuota} >= 1 AND ${table.usedCount} >= 0 AND ${table.reservedCount} >= 0 AND (${table.usedCount} + ${table.reservedCount}) <= ${table.totalQuota}`
    ),
  ]
);

export const bookingOrderVoucherReservations = pgTable(
  'booking_order_voucher_reservations',
  {
    reservationId: varchar('reservation_id', { length: 128 }).primaryKey(),
    voucherId: varchar('voucher_id', { length: 128 })
      .notNull()
      .references(() => bookingVouchers.voucherId, { onDelete: 'restrict' }),
    orderId: varchar('order_id', { length: 128 })
      .notNull()
      .references(() => bookingOrders.orderId, { onDelete: 'restrict' }),
    revision: integer('revision').notNull(),
    subjectUserId: uuid('subject_user_id').notNull(),
    status: varchar('status', { length: 24 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    handedOffPurchaseOpId: varchar('handed_off_purchase_op_id', { length: 128 }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      'booking_voucher_res_status_chk',
      sql`${table.status} IN ('RESERVED', 'HANDED_OFF', 'CONSUMED', 'RELEASED', 'EXPIRED')`
    ),
    uniqueIndex('booking_voucher_res_one_current_per_order_uidx')
      .on(table.orderId)
      .where(sql`${table.status} IN ('RESERVED', 'HANDED_OFF', 'CONSUMED')`),
    index('booking_voucher_res_voucher_idx').on(table.voucherId, table.status),
  ]
);

export const bookingOrderPurchaseOperations = pgTable(
  'booking_order_purchase_operations',
  {
    purchaseOpId: varchar('purchase_op_id', { length: 128 }).primaryKey(),
    orderId: varchar('order_id', { length: 128 })
      .notNull()
      .references(() => bookingOrders.orderId, { onDelete: 'restrict' }),
    revision: integer('revision').notNull(),
    generation: integer('generation').notNull(),
    payableVnd: bigint('payable_vnd', { mode: 'bigint' }).notNull(),
    branch: varchar('branch', { length: 16 }).notNull(),
    paymentMethod: varchar('payment_method', { length: 32 }),
    partnerTxnId: varchar('partner_txn_id', { length: 128 }),
    status: varchar('status', { length: 24 }).notNull(),
    resultPayloadJson: jsonb('result_payload_json'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    uniqueIndex('booking_purchase_ops_order_gen_uidx').on(table.orderId, table.generation),
    uniqueIndex('booking_purchase_ops_one_inflight_uidx')
      .on(table.orderId)
      .where(sql`${table.status} IN ('PROCESSING', 'AMBIGUOUS')`),
    check('booking_purchase_ops_branch_chk', sql`${table.branch} IN ('POSITIVE', 'ZERO')`),
    check(
      'booking_purchase_ops_status_chk',
      sql`${table.status} IN ('PROCESSING', 'AMBIGUOUS', 'SUCCEEDED', 'FAILED', 'CANCELLED')`
    ),
    check('booking_purchase_ops_gen_chk', sql`${table.generation} >= 1 AND ${table.payableVnd} >= 0`),
  ]
);

// ============================================================================
// Idempotency, Confirmation Bindings, Mandatory Audit & Outbox
// ============================================================================

export const bookingIdempotencyRecords = pgTable(
  'booking_idempotency_records',
  {
    subjectUserId: uuid('subject_user_id').notNull(),
    operationType: varchar('operation_type', { length: 32 }).notNull(),
    operationId: uuid('operation_id').notNull(),
    requestHash: varchar('request_hash', { length: 128 }).notNull(),
    confirmationId: uuid('confirmation_id'),
    status: varchar('status', { length: 16 }).notNull().default('PROCESSING'),
    ownerInstanceId: varchar('owner_instance_id', { length: 128 }).notNull(),
    fenceToken: bigint('fence_token', { mode: 'number' }).notNull().default(1),
    attemptCount: integer('attempt_count').notNull().default(1),
    lockedUntil: timestamp('locked_until', { withTimezone: true, mode: 'date' }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
    admissionUntil: timestamp('admission_until', { withTimezone: true, mode: 'date' }).notNull(),
    terminalAt: timestamp('terminal_at', { withTimezone: true, mode: 'date' }),
    cleanupAfter: timestamp('cleanup_after', { withTimezone: true, mode: 'date' }),
    httpStatus: integer('http_status'),
    orderId: varchar('order_id', { length: 128 }),
    holdId: varchar('hold_id', { length: 128 }),
    orderRevision: integer('order_revision'),
    errorCode: varchar('error_code', { length: 64 }),
    outcomeJson: jsonb('outcome_json'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    primaryKey({
      columns: [table.subjectUserId, table.operationType, table.operationId],
      name: 'booking_idempotency_records_pk',
    }),
    check(
      'booking_idemp_op_type_chk',
      sql`${table.operationType} IN ('CREATE_ORDER', 'REVISE_ORDER', 'RELEASE_ORDER')`
    ),
    check('booking_idemp_status_chk', sql`${table.status} IN ('PROCESSING', 'COMMITTED', 'FAILED')`),
    check(
      'booking_idemp_cleanup_chk',
      sql`(${table.status} = 'PROCESSING' AND ${table.terminalAt} IS NULL AND ${table.cleanupAfter} IS NULL) OR (${table.status} IN ('COMMITTED', 'FAILED') AND ${table.terminalAt} IS NOT NULL AND ${table.cleanupAfter} IS NOT NULL AND ${table.cleanupAfter} >= ${table.admissionUntil} AND ${table.cleanupAfter} >= ${table.terminalAt} + interval '24 hours')`
    ),
    index('booking_idemp_cleanup_idx').on(table.status, table.cleanupAfter),
  ]
);

export const bookingConfirmationBindings = pgTable(
  'booking_confirmation_bindings',
  {
    subjectUserId: uuid('subject_user_id').notNull(),
    confirmationId: uuid('confirmation_id').notNull(),
    operationType: varchar('operation_type', { length: 32 }).notNull(),
    operationId: uuid('operation_id').notNull(),
    quoteId: varchar('quote_id', { length: 128 }).notNull(),
    quoteVersion: integer('quote_version').notNull(),
    canonicalDigest: varchar('canonical_digest', { length: 128 }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull(),
    retainUntil: timestamp('retain_until', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    primaryKey({
      columns: [table.subjectUserId, table.confirmationId],
      name: 'booking_confirmation_bindings_pk',
    }),
    index('booking_confirm_retain_idx').on(table.retainUntil),
  ]
);

export const bookingAuditEvents = pgTable(
  'booking_audit_events',
  {
    eventId: uuid('event_id').primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    retainUntil: timestamp('retain_until', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp() + interval '30 days'`),
    serviceName: varchar('service_name', { length: 64 }).notNull(),
    environment: varchar('environment', { length: 32 }).notNull(),
    subjectUserId: uuid('subject_user_id'),
    isAuthenticated: boolean('is_authenticated').notNull(),
    entitlementScope: varchar('entitlement_scope', { length: 64 }),
    actionCode: varchar('action_code', { length: 64 }).notNull(),
    targetRef: varchar('target_ref', { length: 256 }),
    decisionOutcome: varchar('decision_outcome', { length: 32 }).notNull(),
    reasonCode: varchar('reason_code', { length: 64 }).notNull(),
    requestRef: varchar('request_ref', { length: 128 }),
    operationId: uuid('operation_id'),
    attemptNumber: integer('attempt_number').notNull().default(1),
    deliveryStatus: varchar('delivery_status', { length: 32 }).notNull().default('PENDING'),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
    lastDeliveryErrorCode: varchar('last_delivery_error_code', { length: 64 }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check(
      'booking_audit_outcome_chk',
      sql`${table.decisionOutcome} IN ('ALLOWED', 'DENIED', 'FAILED')`
    ),
    check(
      'booking_audit_delivery_chk',
      sql`${table.deliveryStatus} IN ('PENDING', 'DELIVERED', 'RETRYING')`
    ),
    check(
      'booking_audit_retain_chk',
      sql`${table.retainUntil} <= ${table.occurredAt} + interval '30 days'`
    ),
    index('booking_audit_delivery_idx').on(table.deliveryStatus, table.occurredAt),
    index('booking_audit_retain_idx').on(table.retainUntil),
  ]
);

export const bookingOutboxEvents = pgTable(
  'booking_outbox_events',
  {
    eventId: uuid('event_id').primaryKey(),
    aggregateType: varchar('aggregate_type', { length: 64 }).notNull(),
    aggregateId: varchar('aggregate_id', { length: 128 }).notNull(),
    eventType: varchar('event_type', { length: 128 }).notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [index('booking_outbox_unpublished_idx').on(table.publishedAt, table.createdAt)]
);

export const bookingDiagnosticsEvents = pgTable(
  'booking_diagnostics_events',
  {
    diagId: uuid('diag_id').primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    retainUntil: timestamp('retain_until', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp() + interval '7 days'`),
    serviceName: varchar('service_name', { length: 64 }).notNull(),
    environment: varchar('environment', { length: 32 }).notNull(),
    component: varchar('component', { length: 64 }).notNull(),
    eventName: varchar('event_name', { length: 128 }).notNull(),
    severity: varchar('severity', { length: 16 }).notNull(),
    correlationRef: varchar('correlation_ref', { length: 128 }),
    metadataJson: jsonb('metadata_json').notNull().default(sql`'{}'::jsonb`),
  },
  (table) => [
    check('booking_diag_severity_chk', sql`${table.severity} IN ('INFO', 'WARN', 'ERROR')`),
    check(
      'booking_diag_retain_chk',
      sql`${table.retainUntil} <= ${table.occurredAt} + interval '7 days'`
    ),
    index('booking_diag_retain_idx').on(table.retainUntil),
  ]
);
