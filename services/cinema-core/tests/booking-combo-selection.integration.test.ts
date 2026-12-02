/**
 * T009 [US1] Core Combo Selection, Validation & SRC-01/02 Real PostgreSQL Tests.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  confirmComboCreateOrder,
  createAuthoritativeComboQuote,
  getAuthoritativeComboSnapshotForShowtime,
  writeChainComboCatalog,
  writeCinemaComboAvailability,
  writeCinemaShiftAndLinks,
  type SourceLockBudget,
} from '../src/combos/index.ts';
import {
  B03_FIXTURE_IDS,
  createControllableClock,
  INITIAL_COMBO_X_COMPONENTS,
  readOrderComboDbSnapshot,
  seedComboScenarioFixtures,
  startIsolatedComboPostgres,
  type IsolatedComboPostgresContext,
} from './fixtures/booking-combos.ts';
import {
  createDeferredBarrier,
  waitForPgLockWaiter,
} from './fixtures/combo-source-barriers.ts';

const BARRIER_TEST_BUDGET: SourceLockBudget = {
  totalBudgetMs: 8_000,
  commitReserveMs: 500,
  lockTimeoutMs: 6_000,
  statementTimeoutMs: 6_000,
  idleInTxTimeoutMs: 6_000,
  maxReevalAttempts: 3,
};

function makeUuidV7(seq: number): string {
  const hex = seq.toString(16).padStart(12, '0');
  return `01950f4b-0001-7000-8000-${hex}`;
}

describe('T009 — Core Combo Selection, Quotes, Ticket-Only & SRC-01/02 Races (PostgreSQL 16)', () => {
  let ctx: IsolatedComboPostgresContext;

  beforeAll(async () => {
    ctx = await startIsolatedComboPostgres('core_b03_t009');
  }, 120_000);

  afterAll(async () => {
    await ctx?.close();
  }, 30_000);

  beforeEach(async () => {
    await ctx.pool.query(
      `TRUNCATE TABLE
         "booking_combo_purchased_handover_lines",
         "booking_combo_purchased_handovers",
         "booking_combo_order_line_snapshots",
         "booking_order_purchase_operations",
         "booking_order_voucher_reservations",
         "booking_order_priced_lines",
         "booking_order_revisions",
         "booking_orders",
         "booking_quotes",
         "booking_showtime_seat_allocations",
         "booking_seat_holds",
         "booking_showtime_combo_shifts",
         "booking_cinema_shifts",
         "booking_cinema_combos",
         "booking_combos",
         "booking_ticket_pricing_rules",
         "booking_showtimes",
         "booking_layout_seats",
         "booking_seat_layouts",
         "booking_vouchers",
         "booking_idempotency_records",
         "booking_confirmation_bindings",
         "booking_source_lock_anchors"
       CASCADE`
    );
    await seedComboScenarioFixtures(ctx.pool);
  });

  it('AC-01/02/03: filters offers strictly by showtime cinema + chain active + published shift (incl. overnight & UNVERIFIED)', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');

    // Cinema A daytime showtime: returns combo-x & combo-y; excludes chain-inactive combo-z even though M-09 is true!
    const snapA = await getAuthoritativeComboSnapshotForShowtime(
      ctx.pool,
      B03_FIXTURE_IDS.showtimeADay,
      { clockNow: clock.now }
    );
    expect(snapA.comboAvailability).toBe('AVAILABLE');
    expect(snapA.comboOffers.map((o) => o.comboId)).toEqual(['combo-x', 'combo-y']);
    expect(snapA.comboOffers.find((o) => o.comboId === 'combo-z-inactive-chain')).toBeUndefined();
    expect(snapA.pickupWindow?.shiftId).toBe(B03_FIXTURE_IDS.shiftADay);

    // Cinema B daytime showtime: combo-x is disabled at B, combo-y has no row at B => confirmed EMPTY
    const snapB = await getAuthoritativeComboSnapshotForShowtime(
      ctx.pool,
      B03_FIXTURE_IDS.showtimeBDay,
      { clockNow: clock.now }
    );
    expect(snapB.comboAvailability).toBe('EMPTY');
    expect(snapB.comboOffers).toEqual([]);

    // Overnight shift preserves businessDate 2026-12-03 and next-day closesAtUtc 2026-12-04T02:00:00Z
    const snapNight = await getAuthoritativeComboSnapshotForShowtime(
      ctx.pool,
      B03_FIXTURE_IDS.showtimeANight,
      { clockNow: clock.now }
    );
    expect(snapNight.comboAvailability).toBe('AVAILABLE');
    expect(snapNight.pickupWindow?.businessDate).toBe('2026-12-03');
    expect(snapNight.pickupWindow?.closesAtUtc).toBe('2026-12-04T02:00:00.000Z');

    // Showtime missing published shift => confirmed EMPTY
    const snapNoShift = await getAuthoritativeComboSnapshotForShowtime(
      ctx.pool,
      B03_FIXTURE_IDS.showtimeANoShift,
      { clockNow: clock.now }
    );
    expect(snapNoShift.comboAvailability).toBe('EMPTY');
    expect(snapNoShift.pickupWindow).toBeNull();

    // Source read failure => UNVERIFIED (never EMPTY fallback, 0 offers exposed)
    const snapUnverified = await getAuthoritativeComboSnapshotForShowtime(
      ctx.pool,
      B03_FIXTURE_IDS.showtimeADay,
      {
        clockNow: clock.now,
        simulateSourceReadFailure: async () => {
          throw new Error('COMBO_CATALOG_READ_TIMEOUT');
        },
      }
    );
    expect(snapUnverified.comboAvailability).toBe('UNVERIFIED');
    expect(snapUnverified.comboOffers).toEqual([]);
    expect(snapUnverified.comboMenuVersion).toBeNull();
  });

  it('AC-04/07/08: rejects invalid/duplicate/overflow quantities, supports multi-combo edits & valid ticket-only orders', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');

    // Duplicate comboId rejected
    const dupQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [
          { comboId: B03_FIXTURE_IDS.comboX, quantity: 1 },
          { comboId: B03_FIXTURE_IDS.comboX, quantity: 2 },
        ],
      },
      { clockNow: clock.now }
    );
    expect(dupQuote.ok).toBe(false);
    if (!dupQuote.ok) {
      expect(dupQuote.code).toBe('INVALID_INPUT');
    }

    // Wrong-cinema / inactive combo rejected in quote
    const inactiveQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboZInactiveChain, quantity: 1 }],
      },
      { clockNow: clock.now }
    );
    expect(inactiveQuote.ok).toBe(false);
    if (!inactiveQuote.ok) {
      expect(inactiveQuote.code).toBe('COMBO_UNAVAILABLE');
      expect(inactiveQuote.lineChanges[0]?.reasonCodes).toEqual(['CATALOG_INACTIVE']);
    }

    // Multiple combos + quantity updates priced strictly by Core
    const multiQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1', 'g2'],
        combos: [
          { comboId: B03_FIXTURE_IDS.comboY, quantity: 2 },
          { comboId: B03_FIXTURE_IDS.comboX, quantity: 3 },
        ],
      },
      { clockNow: clock.now }
    );
    expect(multiQuote.ok).toBe(true);
    if (multiQuote.ok) {
      // 2 standard seats (200,000) + 3*comboX (300,000) + 2*comboY (100,000) = 600,000
      expect(multiQuote.quote.totalBaseVnd).toBe('600000');
      expect(multiQuote.quote.totalPayableVnd).toBe('600000');
      // Canonical UTF-8 sort puts combo-x before combo-y
      expect(multiQuote.quote.comboLines.map((c) => c.comboId)).toEqual(['combo-x', 'combo-y']);
    }

    // Ticket-only flow (combos: []) succeeds cleanly even when showtime lacks combo shift
    const ticketOnlyQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeANoShift,
        seatIds: ['g1'],
        combos: [],
      },
      { clockNow: clock.now }
    );
    expect(ticketOnlyQuote.ok).toBe(true);
    if (!ticketOnlyQuote.ok) return;

    const ticketOnlyConfirm = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: makeUuidV7(1),
        confirmationId: makeUuidV7(101),
        quoteId: ticketOnlyQuote.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(ticketOnlyConfirm.ok).toBe(true);
    if (ticketOnlyConfirm.ok) {
      expect(ticketOnlyConfirm.order.comboLines).toEqual([]);
      expect(ticketOnlyConfirm.order.totalPayableVnd).toBe('100000');
    }
  });

  it('SRC-01 (M-08 component change with equal total): blocks CREATE after writer commits first, leaves 0 hold/order/voucher, then accepts fresh quote', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const quoteRes = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1', 'g2'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'GIAM30K',
      },
      { clockNow: clock.now }
    );
    expect(quoteRes.ok).toBe(true);
    if (!quoteRes.ok) return;

    // Writer changes combo components WHILE keeping exact same 100,000 VND unit price!
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Đổi nước ngọt sang trà đào nhưng giữ nguyên 100k',
      components: [
        { name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' },
        { name: 'Trà đào', quantity: 2, unit: 'ly' },
      ],
      unitPriceVnd: 100_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-v2',
    });

    const staleConfirm = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: makeUuidV7(2),
        confirmationId: makeUuidV7(102),
        quoteId: quoteRes.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(staleConfirm.ok).toBe(false);
    if (!staleConfirm.ok) {
      expect(staleConfirm.httpStatus).toBe(409);
      expect(staleConfirm.code).toBe('QUOTE_STALE');
      expect(staleConfirm.lineChanges[0]?.reasonCodes).toContain('COMPONENTS_CHANGED');
    }

    // 0 orders, 0 holds, 0 seat allocations, 0 voucher quota consumed, quote remains ACTIVE
    const dbCheck = await readOrderComboDbSnapshot(
      ctx.pool,
      null,
      B03_FIXTURE_IDS.showtimeADay
    );
    expect(dbCheck.seatAllocations).toEqual([]);
    expect(dbCheck.quotes[0]?.status).toBe('ACTIVE');
    const vRes = await ctx.pool.query<{ reserved_count: number }>(
      `SELECT "reserved_count" FROM "booking_vouchers" WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucher30k]
    );
    expect(vRes.rows[0]?.reserved_count).toBe(0);

    // Subsequent fresh quote & confirmation succeeds cleanly
    const freshQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1', 'g2'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'GIAM30K',
      },
      { clockNow: clock.now }
    );
    expect(freshQuote.ok).toBe(true);
    if (!freshQuote.ok) return;

    const freshConfirm = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: makeUuidV7(3),
        confirmationId: makeUuidV7(103),
        quoteId: freshQuote.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(freshConfirm.ok).toBe(true);
  });

  it('SRC-01 (M-09 cinema disable & schedule shift change): rejects stale CREATE with typed line reasons', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const q1 = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      },
      { clockNow: clock.now }
    );
    expect(q1.ok).toBe(true);
    if (!q1.ok) return;

    await writeCinemaComboAvailability(ctx.pool, {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboX,
      action: 'UPSERT',
      isAvailable: false,
      menuVersion: 'menu-v2',
    });
    await writeCinemaShiftAndLinks(ctx.pool, {
      shifts: [],
      showtimeLinks: [
        {
          showtimeId: B03_FIXTURE_IDS.showtimeADay,
          targetCinemaId: B03_FIXTURE_IDS.cinemaA,
          targetBusinessDate: B03_FIXTURE_IDS.businessDate,
          targetShiftId: B03_FIXTURE_IDS.shiftADayAlt,
        },
      ],
    });

    const stale = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: makeUuidV7(4),
        confirmationId: makeUuidV7(104),
        quoteId: q1.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('QUOTE_STALE');
      expect(stale.lineChanges[0]?.reasonCodes).toEqual(
        expect.arrayContaining(['CINEMA_UNAVAILABLE', 'PICKUP_WINDOW_CHANGED'])
      );
    }
  });

  it('SRC-02: CREATE holds source locks first while M-08 writer waits in PostgreSQL (pg_stat_activity proof), then preserves v1 snapshot', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const quoteRes = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1', 'g2'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'GIAM30K',
      },
      { clockNow: clock.now }
    );
    expect(quoteRes.ok).toBe(true);
    if (!quoteRes.ok) return;

    const createHeldLocks = createDeferredBarrier('src02-create-held-locks');
    let createBackendPid: number | undefined;

    const createPromise = confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: makeUuidV7(5),
        confirmationId: makeUuidV7(105),
        quoteId: quoteRes.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      {
        budget: BARRIER_TEST_BUDGET,
        clockNow: clock.now,
        beforeBusinessCommit: async ({ client }) => {
          const pidRes = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
          createBackendPid = pidRes.rows[0]!.pid;
          createHeldLocks.arrive();
          await createHeldLocks.waitUntilReleased();
        },
      }
    );

    await createHeldLocks.arrived;
    const writerPromise = writeChainComboCatalog(
      ctx.pool,
      {
        comboId: B03_FIXTURE_IDS.comboX,
        name: 'Combo X Mới Sau SRC-02',
        description: 'Thay đổi giá và thành phần sau khi CREATE đã giữ khóa',
        components: [{ name: 'Bắp khổng lồ', quantity: 1, unit: 'hộp' }],
        unitPriceVnd: 150_000n,
        fulfillmentMethod: 'COUNTER_PICKUP',
        isChainActive: true,
        menuVersion: 'menu-v3',
      },
      { budget: BARRIER_TEST_BUDGET }
    );

    // Prove M-08 writer is genuinely waiting in PostgreSQL on lock held by CREATE PID
    const waitObs = await waitForPgLockWaiter(ctx.pool, {
      requiredBlockerPid: createBackendPid,
      timeoutMs: 5_000,
    });
    expect(waitObs.waitEventType).toBe('Lock');
    expect(waitObs.blockerPid).toBe(createBackendPid);

    createHeldLocks.release();
    const [createRes, writerRes] = await Promise.all([createPromise, writerPromise]);
    expect(createRes.ok).toBe(true);
    expect(Number(writerRes.sourceRevision)).toBeGreaterThan(1);

    if (!createRes.ok) return;
    const dbSnap = await readOrderComboDbSnapshot(ctx.pool, createRes.order.orderId);
    expect(dbSnap.order?.current_revision).toBe(1);
    expect(dbSnap.seatAllocations.map((s) => s.seat_id)).toEqual(['g1', 'g2']);
    expect(dbSnap.voucherReservations).toHaveLength(1);
    expect(dbSnap.purchaseOperations).toHaveLength(0);
    // Locked-in v1 retains original INITIAL_COMBO_X_COMPONENTS & 100,000đ price despite writer commit
    expect(dbSnap.comboSnapshots[0]?.unit_price_vnd).toBe('100000');
    expect(dbSnap.comboSnapshots[0]?.components_json).toEqual(INITIAL_COMBO_X_COMPONENTS);
  });
});
