/**
 * T018 [US2] SRC-08 Method B Purchase Races & B01-R6 AC-30..36 Contention Matrix (PostgreSQL 16).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  confirmComboCreateOrder,
  confirmComboReviseOrder,
  createAuthoritativeComboQuote,
  executeComboPurchaseStartWithMethodBGuard,
  releasePendingOrderCombos,
  settlePurchaseOperationOutcome,
  writeChainComboCatalog,
  writeCinemaComboAvailability,
  writeCinemaShiftAndLinks,
  type SourceLockBudget,
} from '../src/combos/index.ts';
import {
  B03_FIXTURE_IDS,
  createControllableClock,
  readOrderComboDbSnapshot,
  seedComboScenarioFixtures,
  startIsolatedComboPostgres,
  type IsolatedComboPostgresContext,
} from './fixtures/booking-combos.ts';
import {
  createDeferredBarrier,
  waitForPgLockWaiter,
} from './fixtures/combo-source-barriers.ts';

const BARRIER_BUDGET: SourceLockBudget = {
  totalBudgetMs: 8_000,
  commitReserveMs: 500,
  lockTimeoutMs: 6_000,
  statementTimeoutMs: 6_000,
  idleInTxTimeoutMs: 6_000,
  maxReevalAttempts: 3,
};

function uid(n: number): string {
  return `01950f4b-0003-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

async function seedOrder(
  ctx: IsolatedComboPostgresContext,
  clock: ReturnType<typeof createControllableClock>,
  options: { readonly combos: Array<{ comboId: string; quantity: number }>; readonly voucherCode?: string; readonly opSeed: number }
) {
  const q = await createAuthoritativeComboQuote(
    ctx.pool,
    {
      kind: 'CREATE',
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      showtimeId: B03_FIXTURE_IDS.showtimeADay,
      seatIds: ['g1'],
      combos: options.combos,
      voucherCode: options.voucherCode,
    },
    { clockNow: clock.now }
  );
  if (!q.ok) throw new Error(`Quote setup failed: ${q.code}`);
  const c = await confirmComboCreateOrder(
    ctx.pool,
    {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      operationId: uid(options.opSeed),
      confirmationId: uid(options.opSeed + 20_000),
      quoteId: q.quote.quoteId,
      quoteVersion: 1,
      admissionPolicyVersion: 1,
      acknowledgedGroupEligibility: true,
    },
    { clockNow: clock.now }
  );
  if (!c.ok) throw new Error(`Create setup failed: ${c.code}`);
  return c.order;
}

describe('T018 — Core SRC-08 & B01-R6 AC-30..36 Purchase Boundaries (PostgreSQL 16)', () => {
  let ctx: IsolatedComboPostgresContext;

  beforeAll(async () => {
    ctx = await startIsolatedComboPostgres('core_b03_t018');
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

  it('SRC-08 POSITIVE & ZERO (writer commits first): blocks purchase when component or shift changes even at equal total; keeps locked price if only price changed', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const posOrder = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      opSeed: 1,
    });
    expect(posOrder.branch).toBe('POSITIVE');
    expect(posOrder.totalPayableVnd).toBe('200000');

    // Pure list price increase (unitPriceVnd 100k -> 140k, active & components & shift unchanged) -> Method B ALLOWS keeping locked P1!
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Chỉ đổi giá niêm yết',
      components: [
        { name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' },
        { name: 'Nước ngọt vừa', quantity: 2, unit: 'ly' },
      ],
      unitPriceVnd: 140_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-price-only',
    });

    let gwCountPos = 0;
    const priceOnlyStart = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(2),
        orderId: posOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwCountPos += 1;
        },
      },
      { clockNow: clock.now }
    );
    expect(priceOnlyStart.ok).toBe(true);
    if (priceOnlyStart.ok) {
      expect(priceOnlyStart.payableVnd).toBe('200000');
      expect(gwCountPos).toBe(1);
    }

    // Reopen via FAILED gateway outcome (FR-11 -> generation = 2)
    if (!priceOnlyStart.ok) return;
    const reopen = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: priceOnlyStart.purchaseOpId,
      result: 'FAILED',
      clockNow: clock.now,
    });
    expect(reopen.newPurchaseGeneration).toBe(2);

    // Now writer mutates component WITH equal price -> Method B MUST block POSITIVE start purchase
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Đổi thành phần cùng giá',
      components: [
        { name: 'Bắp Caramel lớn', quantity: 1, unit: 'hộp' },
        { name: 'Trà sữa', quantity: 2, unit: 'ly' },
      ],
      unitPriceVnd: 140_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-comp-change',
    });

    let gwCountBlocked = 0;
    const blockedPos = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(3),
        orderId: posOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 2,
        onPositiveGatewayCall: async () => {
          gwCountBlocked += 1;
        },
      },
      { clockNow: clock.now }
    );
    expect(blockedPos.ok).toBe(false);
    if (!blockedPos.ok) {
      expect(blockedPos.httpStatus).toBe(409);
      expect(blockedPos.code).toBe('COMBO_REVIEW_REQUIRED');
      expect(blockedPos.lineChanges[0]?.reasonCodes).toContain('COMPONENTS_CHANGED');
    }
    expect(gwCountBlocked).toBe(0);

    // Release posOrder and test ZERO branch (FREEALL 100% discount) against shift change + M-09 disable
    await releasePendingOrderCombos(ctx.pool, {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      orderId: posOrder.orderId,
      baseRevision: 1,
      holdId: posOrder.holdId,
      clockNow: clock.now,
    });

    // Reset comboX active & seed ZERO order using FREEALL
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Reset',
      components: [{ name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' }],
      unitPriceVnd: 100_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-reset',
    });

    const zeroOrder = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 4,
    });
    expect(zeroOrder.branch).toBe('ZERO');
    expect(zeroOrder.totalPayableVnd).toBe('0');

    // Change shift window ONLY (price 0đ unchanged!) -> ZERO start purchase MUST STILL BLOCK (409 COMBO_REVIEW_REQUIRED)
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
    await writeCinemaComboAvailability(ctx.pool, {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboX,
      action: 'UPSERT',
      isAvailable: false,
      menuVersion: 'menu-off',
    });

    let zeroGatewayCalls = 0;
    const blockedZero = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(5),
        orderId: zeroOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          zeroGatewayCalls += 1;
        },
      },
      { clockNow: clock.now }
    );
    expect(blockedZero.ok).toBe(false);
    if (!blockedZero.ok) {
      expect(blockedZero.code).toBe('COMBO_REVIEW_REQUIRED');
      expect(blockedZero.lineChanges[0]?.reasonCodes).toEqual(
        expect.arrayContaining(['CINEMA_UNAVAILABLE', 'PICKUP_WINDOW_CHANGED'])
      );
    }
    expect(zeroGatewayCalls).toBe(0);
    const snapZero = await readOrderComboDbSnapshot(ctx.pool, zeroOrder.orderId);
    expect(snapZero.purchaseOperations).toHaveLength(0);
    expect(snapZero.order?.order_status).toBe('OPEN');
  });

  it('SRC-08 ZERO branch (B-05 holds lock first): allows valid 0đ start with 0 gateway calls while writer waits', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const zeroOrder = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 10,
    });
    expect(zeroOrder.branch).toBe('ZERO');

    const guardBarrier = createDeferredBarrier('src08-zero-guard-first');
    let guardPid: number | undefined;
    let gwCalls = 0;

    const startPromise = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(11),
        orderId: zeroOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwCalls += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async ({ client }) => {
          const p = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
          guardPid = p.rows[0]!.pid;
          guardBarrier.arrive();
          await guardBarrier.waitUntilReleased();
        },
      }
    );

    await guardBarrier.arrived;
    const writerPromise = writeChainComboCatalog(
      ctx.pool,
      {
        comboId: B03_FIXTURE_IDS.comboX,
        name: 'Combo X Bị Sửa Sau B-05 ZERO',
        description: 'Chờ khóa B-05',
        components: [{ name: 'Combo khác', quantity: 1, unit: 'phần' }],
        unitPriceVnd: 100_000n,
        fulfillmentMethod: 'COUNTER_PICKUP',
        isChainActive: true,
        menuVersion: 'menu-src08',
      },
      { budget: BARRIER_BUDGET }
    );

    const waitObs = await waitForPgLockWaiter(ctx.pool, {
      requiredBlockerPid: guardPid,
      timeoutMs: 5_000,
    });
    expect(waitObs.blockerPid).toBe(guardPid);

    guardBarrier.release();
    const [startRes] = await Promise.all([startPromise, writerPromise]);
    expect(startRes.ok).toBe(true);
    expect(gwCalls).toBe(0);
    if (startRes.ok) {
      expect(startRes.gatewayCalled).toBe(false);
      expect(startRes.branch).toBe('ZERO');
    }
    const snap = await readOrderComboDbSnapshot(ctx.pool, zeroOrder.orderId);
    expect(snap.purchaseOperations).toHaveLength(1);
    expect(snap.purchaseOperations[0]?.gateway_call_count).toBe(0);
    expect(snap.purchaseOperations[0]?.revision).toBe(1);
  });

  it('B01-R6 AC-30..36: REVISE vs B-08 vs START_PURCHASE concurrency, session revocation & FR-11 reopen', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const order = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 20,
    });

    const reviseQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(reviseQ.ok).toBe(true);
    if (!reviseQ.ok) return;

    // 1. Revoked session inside lock fails with SESSION_REVOKED and 0 purchase ops
    const revokedAttempt = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(21),
        orderId: order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        assertSessionNotRevoked: async () => false,
      },
      { clockNow: clock.now }
    );
    expect(revokedAttempt.ok).toBe(false);
    if (!revokedAttempt.ok) {
      expect(revokedAttempt.code).toBe('SESSION_REVOKED');
    }

    // 2. Concurrent REVISE vs B-08 vs START_PURCHASE on same order -> single winner; losers rejected cleanly
    const [rRes, pRes, relRes] = await Promise.all([
      confirmComboReviseOrder(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: uid(22),
          confirmationId: uid(20022),
          orderId: order.orderId,
          baseRevision: 1,
          quoteId: reviseQ.quote.quoteId,
          quoteVersion: 1,
        },
        { budget: BARRIER_BUDGET, clockNow: clock.now }
      ),
      executeComboPurchaseStartWithMethodBGuard(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: uid(23),
          orderId: order.orderId,
          expectedRevision: 1,
          expectedPurchaseGeneration: 1,
        },
        { budget: BARRIER_BUDGET, clockNow: clock.now }
      ),
      releasePendingOrderCombos(ctx.pool, {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        holdId: order.holdId,
        clockNow: clock.now,
      }),
    ]);

    const okCount = [rRes.ok, pRes.ok, relRes.ok].filter(Boolean).length;
    expect(okCount).toBe(1);
    const snap = await readOrderComboDbSnapshot(ctx.pool, order.orderId);
    expect(snap.purchaseOperations.length).toBeLessThanOrEqual(1);
    if (pRes.ok) {
      expect(rRes.ok).toBe(false);
      expect(relRes.ok).toBe(false);
      // Settle purchase attempt as FAILED -> FR-11 increments generation & unlocks OPEN for valid REVISE
      await settlePurchaseOperationOutcome(ctx.pool, {
        purchaseOpId: pRes.purchaseOpId,
        result: 'FAILED',
        clockNow: clock.now,
      });
      const freshReviseQ = await createAuthoritativeComboQuote(
        ctx.pool,
        {
          kind: 'REVISE',
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          orderId: order.orderId,
          baseRevision: 1,
          combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
          voucherAction: 'KEEP',
        },
        { clockNow: clock.now }
      );
      if (freshReviseQ.ok) {
        const afterFailRevise = await confirmComboReviseOrder(
          ctx.pool,
          {
            subjectUserId: B03_FIXTURE_IDS.subjectMain,
            operationId: uid(24),
            confirmationId: uid(20024),
            orderId: order.orderId,
            baseRevision: 1,
            quoteId: freshReviseQ.quote.quoteId,
            quoteVersion: 1,
          },
          { clockNow: clock.now }
        );
        expect(afterFailRevise.ok).toBe(true);
      }
    }
  });
});
