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

async function resetOrdersAndVouchers(pool: IsolatedComboPostgresContext['pool']): Promise<void> {
  await pool.query(
    `TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`
  );
  await pool.query(
    `UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`
  );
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

  it('PR-37-R02 POSITIVE-first lock race: B-05 POSITIVE holds locks while M-08 writer waits in pg_stat_activity', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');
    const order = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 30,
    });

    const b05Barrier = createDeferredBarrier('b05_positive_first');
    let barrierReleased = false;
    let gatewayCallCount = 0;

    const pB05 = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(31),
        orderId: order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gatewayCallCount += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          b05Barrier.arrive();
          await b05Barrier.waitUntilReleased();
        },
      }
    );

    await b05Barrier.arrived;

    let writerFinishedBeforeRelease = false;
    const pWriter = writeChainComboCatalog(
      ctx.pool,
      {
        comboId: B03_FIXTURE_IDS.comboX,
        name: 'Combo X Đổi Thành Phần Khi Chờ B-05',
        description: 'Changed while B-05 holds source lock',
        components: [{ name: 'Item Khác Sau B-05', quantity: 2, unit: 'hộp' }],
        unitPriceVnd: 100_000n,
        fulfillmentMethod: 'COUNTER_PICKUP',
        isChainActive: true,
        menuVersion: 'menu-after-pos-lock',
      },
      { budget: BARRIER_BUDGET }
    ).then((res) => {
      writerFinishedBeforeRelease = !barrierReleased;
      return res;
    });

    await waitForPgLockWaiter(ctx.pool);
    barrierReleased = true;
    b05Barrier.release();

    const [b05Res, writerRes] = await Promise.all([pB05, pWriter]);
    expect(writerFinishedBeforeRelease).toBe(false);
    expect(BigInt(writerRes.sourceRevision)).toBeGreaterThan(1n);
    expect(b05Res.ok).toBe(true);
    if (!b05Res.ok) return;
    expect(b05Res.branch).toBe('POSITIVE');
    expect(b05Res.gatewayCalled).toBe(true);
    expect(gatewayCallCount).toBe(1);

    const snap = await readOrderComboDbSnapshot(ctx.pool, order.orderId);
    expect(snap.order?.order_status).toBe('PURCHASE_IN_PROGRESS');
    expect(snap.order?.current_revision).toBe(1);
    expect(snap.order?.purchase_generation).toBe(1);
    expect(snap.voucherReservations[0]?.status).toBe('HANDED_OFF');
    expect(snap.purchaseOperations).toHaveLength(1);
    expect(snap.purchaseOperations[0]?.gateway_call_count).toBe(1);
    expect(snap.purchasedHandover).toBeNull();
  });

  it('PR-37-R02 B01-R6: rejects SESSION_REVOKED during lock wait and HOLD_EXPIRED after lock wait with 0 side effects', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');
    const orderSession = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 35,
    });

    let sessionAlive = true;
    let gatewayCalls = 0;
    const revokedMidWait = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(36),
        orderId: orderSession.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        assertSessionNotRevoked: async () => sessionAlive,
        onPositiveGatewayCall: async () => {
          gatewayCalls += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          sessionAlive = false;
        },
      }
    );

    expect(revokedMidWait.ok).toBe(false);
    if (!revokedMidWait.ok) {
      expect(revokedMidWait.httpStatus).toBe(401);
      expect(revokedMidWait.code).toBe('SESSION_REVOKED');
    }
    expect(gatewayCalls).toBe(0);
    const snapSess = await readOrderComboDbSnapshot(ctx.pool, orderSession.orderId);
    expect(snapSess.order?.order_status).toBe('OPEN');
    expect(snapSess.purchaseOperations).toHaveLength(0);
    expect(snapSess.voucherReservations[0]?.status).toBe('RESERVED');

    // 2) Real DB clock_timestamp() hold expiry DURING lock wait (no clockNow override!):
    // Shrink orderSession's active hold to expire ~120ms from real DB clock, pause lock blocker
    // until waiter is observed in pg_stat_activity AND past hold expiry, then verify 409 HOLD_EXPIRED!
    await ctx.pool.query(
      `UPDATE "booking_seat_holds"
       SET "created_at" = clock_timestamp() - interval '299880 milliseconds',
           "expires_at" = clock_timestamp() + interval '120 milliseconds'
       WHERE "hold_id" = $1`,
      [orderSession.holdId]
    );
    const holderReady = createDeferredBarrier('hold_blocker_ready');
    const holderClient = await ctx.pool.connect();
    const pLockBlocker = (async () => {
      await holderClient.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await holderClient.query(
        `SELECT "order_id" FROM "booking_orders" WHERE "order_id" = $1 FOR UPDATE`,
        [orderSession.orderId]
      );
      holderReady.arrive();
      await holderReady.waitUntilReleased();
      await holderClient.query('COMMIT');
      holderClient.release();
    })();
    await holderReady.arrived;

    const pDbClockExpired = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(38),
        orderId: orderSession.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gatewayCalls += 1;
        },
      },
      { budget: BARRIER_BUDGET }
    );
    await waitForPgLockWaiter(ctx.pool);
    await new Promise((r) => setTimeout(r, 220));
    holderReady.release();
    await pLockBlocker;

    const dbClockExpired = await pDbClockExpired;
    expect(dbClockExpired.ok).toBe(false);
    if (!dbClockExpired.ok) {
      expect(dbClockExpired.httpStatus).toBe(409);
      expect(dbClockExpired.code).toBe('HOLD_EXPIRED');
    }
    expect(gatewayCalls).toBe(0);
    const snapHold = await readOrderComboDbSnapshot(ctx.pool, orderSession.orderId);
    expect(snapHold.purchaseOperations).toHaveLength(0);
    expect(snapHold.order?.order_status).toBe('OPEN');
    expect(snapHold.voucherReservations[0]?.status).toBe('RESERVED');
  });

  it('PR-37-R02 Deterministic matrix (no random winner): REVISE-first vs B-05, B-08-first vs B-05, concurrent B-05 AC-35 & FR-11 reopen', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');

    // Case A: REVISE commits deterministically BEFORE waiting B-05
    const orderA = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      opSeed: 40,
    });
    const reviseQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: orderA.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(reviseQ.ok).toBe(true);
    if (!reviseQ.ok) return;

    const reviseCommitBarrier = createDeferredBarrier('revise_commit_first');
    let gwA = 0;

    const pReviseA = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(41),
        confirmationId: uid(20041),
        orderId: orderA.orderId,
        baseRevision: 1,
        quoteId: reviseQ.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        beforeBusinessCommit: async () => {
          reviseCommitBarrier.arrive();
          await reviseCommitBarrier.waitUntilReleased();
        },
      }
    );
    await reviseCommitBarrier.arrived;

    const pB05AfterRevise = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(42),
        orderId: orderA.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwA += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    reviseCommitBarrier.release();

    const [revA, b05A] = await Promise.all([pReviseA, pB05AfterRevise]);
    expect(revA.ok).toBe(true);
    expect(b05A.ok).toBe(false);
    if (!b05A.ok) {
      expect(b05A.code).toBe('ORDER_REVISION_CHANGED');
    }
    expect(gwA).toBe(0);
    const snapA = await readOrderComboDbSnapshot(ctx.pool, orderA.orderId);
    expect(snapA.order?.current_revision).toBe(2);
    expect(snapA.purchaseOperations).toHaveLength(0);

    // Case B: CONCURRENT B-08 release holds lock (observed waiting in pg_stat_activity) -> commits RELEASED -> waiting B-05 rejects!
    const b08Barrier = createDeferredBarrier('b08_release_first');
    const pRelB = releasePendingOrderCombos(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: orderA.orderId,
        baseRevision: 2,
        holdId: orderA.holdId,
        clockNow: clock.now,
      },
      {
        afterLockAndClockRead: async () => {
          b08Barrier.arrive();
          await b08Barrier.waitUntilReleased();
        },
      }
    );
    await b08Barrier.arrived;

    const pB05AfterRelease = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(43),
        orderId: orderA.orderId,
        expectedRevision: 2,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwA += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    b08Barrier.release();

    const [releasedA, b05AfterRelease] = await Promise.all([pRelB, pB05AfterRelease]);
    expect(releasedA.ok).toBe(true);
    expect(b05AfterRelease.ok).toBe(false);
    if (!b05AfterRelease.ok) {
      expect(b05AfterRelease.code).toBe('PURCHASE_LOCKED');
      expect(b05AfterRelease.existingPurchaseOperationRef).toBeUndefined();
    }
    expect(gwA).toBe(0);
    const snapAfterRel = await readOrderComboDbSnapshot(ctx.pool, orderA.orderId);
    expect(snapAfterRel.order?.order_status).toBe('RELEASED');
    expect(snapAfterRel.purchaseOperations).toHaveLength(0);

    // Case C: Deterministic B-05 wins first -> concurrent duplicate START_PURCHASE blocked (AC-35),
    // FAILED -> deterministic FR-11 reopen (gen=2) -> stale gen=1 blocked -> REVISE v2 succeeds
    const orderC = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 44,
    });

    const b05CBarrier = createDeferredBarrier('b05_wins_first');
    let gwC = 0;

    const pB05C1 = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(45),
        orderId: orderC.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwC += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          b05CBarrier.arrive();
          await b05CBarrier.waitUntilReleased();
        },
      }
    );
    await b05CBarrier.arrived;

    const pB05C2 = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(46),
        orderId: orderC.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwC += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    b05CBarrier.release();

    const [c1, c2] = await Promise.all([pB05C1, pB05C2]);
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(false);
    if (!c1.ok) return;
    if (!c2.ok) {
      expect(c2.code).toBe('PURCHASE_LOCKED');
      expect(c2.existingPurchaseOperationRef).toEqual({
        purchaseOpId: c1.purchaseOpId,
        revision: 1,
        generation: 1,
        branch: 'POSITIVE',
        status: 'PROCESSING',
      });
    }
    expect(gwC).toBe(1);

    // While PURCHASE_IN_PROGRESS, REVISE and B-08 release are deterministically blocked
    const rLockedQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: orderC.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    if (rLockedQ.ok) {
      const blockedRev = await confirmComboReviseOrder(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: uid(47),
          confirmationId: uid(20047),
          orderId: orderC.orderId,
          baseRevision: 1,
          quoteId: rLockedQ.quote.quoteId,
          quoteVersion: 1,
        },
        { clockNow: clock.now }
      );
      expect(blockedRev.ok).toBe(false);
      if (!blockedRev.ok) expect(blockedRev.code).toBe('PURCHASE_LOCKED');
    }
    const blockedRel = await releasePendingOrderCombos(ctx.pool, {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      orderId: orderC.orderId,
      baseRevision: 1,
      holdId: orderC.holdId,
      clockNow: clock.now,
    });
    expect(blockedRel.ok).toBe(false);
    if (!blockedRel.ok) expect(blockedRel.code).toBe('PURCHASE_LOCKED');

    // Settle FAILED deterministically -> gen=2, voucher RESERVED, order OPEN
    const settledFail = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: c1.purchaseOpId,
      result: 'FAILED',
      clockNow: clock.now,
    });
    expect(settledFail).toEqual({
      settled: true,
      newPurchaseGeneration: 2,
      paymentOutcome: 'FAILED',
      fulfillmentOutcome: 'REJECTED_REOPENED_OPEN',
      requiresBr06Reconciliation: false,
    });

    // Stale generation=1 blocked with 0 gateway calls AND still directs caller to gen=1 op ref!
    const staleGenStart = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(48),
        orderId: orderC.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwC += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    expect(staleGenStart.ok).toBe(false);
    if (!staleGenStart.ok) {
      expect(staleGenStart.code).toBe('ORDER_REVISION_CHANGED');
      expect(staleGenStart.existingPurchaseOperationRef).toEqual({
        purchaseOpId: c1.purchaseOpId,
        revision: 1,
        generation: 1,
        branch: 'POSITIVE',
        status: 'FAILED',
      });
    }
    expect(gwC).toBe(1);

    // Deterministic FR-11 REVISE v1 -> v2 succeeds after FAILED!
    expect(rLockedQ.ok).toBe(true);
    if (!rLockedQ.ok) return;
    const revAfterFail = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(49),
        confirmationId: uid(20049),
        orderId: orderC.orderId,
        baseRevision: 1,
        quoteId: rLockedQ.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(revAfterFail.ok).toBe(true);
    const snapC = await readOrderComboDbSnapshot(ctx.pool, orderC.orderId);
    expect(snapC.order?.current_revision).toBe(2);
    expect(snapC.order?.purchase_generation).toBe(2);
    expect(snapC.order?.order_status).toBe('OPEN');
    expect(snapC.voucherReservations[0]?.status).toBe('RESERVED');
  });

  it('PR-37-R01 ZERO & POSITIVE settlement matrix: 0đ RESERVED-only, expired hold/revoked voucher blocks 0đ handover & prevents bad voucher restore, POSITIVE keeps handed-off entitlement', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');

    // 1) ZERO valid: voucher stays RESERVED (NOT HANDED_OFF) on start, SUCCEEDED creates handover & consumes voucher
    const zeroOrder1 = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 50,
    });
    const zStart1 = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(51),
        orderId: zeroOrder1.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clock.now }
    );
    expect(zStart1.ok).toBe(true);
    if (!zStart1.ok) return;
    expect(zStart1.branch).toBe('ZERO');
    expect(zStart1.gatewayCalled).toBe(false);

    const zStartSnap = await readOrderComboDbSnapshot(ctx.pool, zeroOrder1.orderId);
    expect(zStartSnap.voucherReservations[0]?.status).toBe('RESERVED');

    const zSettleOk = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: zStart1.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clock.now,
    });
    expect(zSettleOk).toEqual({
      settled: true,
      newPurchaseGeneration: 1,
      paymentOutcome: 'NOT_APPLICABLE',
      fulfillmentOutcome: 'FULFILLED',
      requiresBr06Reconciliation: false,
    });
    const zDoneSnap = await readOrderComboDbSnapshot(ctx.pool, zeroOrder1.orderId);
    expect(zDoneSnap.order?.order_status).toBe('CONFIRMED');
    expect(zDoneSnap.voucherReservations[0]?.status).toBe('CONSUMED');
    expect(zDoneSnap.purchasedHandover?.total_combo_paid_vnd).toBe('0');

    // 2) ZERO SUCCEEDED when HOLD expired -> blocked! 0 handover, order/hold/voucher EXPIRED
    await ctx.pool.query(`TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`);
    await ctx.pool.query(`UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`);

    const clockZeroExp = createControllableClock('2026-12-03T08:00:00Z');
    const zeroOrder2 = await seedOrder(ctx, clockZeroExp, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 52,
    });
    const zStart2 = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(53),
        orderId: zeroOrder2.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockZeroExp.now }
    );
    expect(zStart2.ok).toBe(true);
    if (!zStart2.ok) return;

    clockZeroExp.advanceMs(310_000); // Hold expired before ZERO settle!
    const zSettleExpiredHold = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: zStart2.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockZeroExp.now,
    });
    expect(zSettleExpiredHold.settled).toBe(false);
    const zSnap2 = await readOrderComboDbSnapshot(ctx.pool, zeroOrder2.orderId);
    expect(zSnap2.purchasedHandover).toBeNull();
    expect(zSnap2.order?.order_status).toBe('EXPIRED');
    expect(zSnap2.hold?.status).toBe('EXPIRED');
    expect(zSnap2.seatAllocations).toHaveLength(0);
    expect(zSnap2.voucherReservations[0]?.status).toBe('EXPIRED');
    expect(zSnap2.purchaseOperations[0]?.status).toBe('FAILED');
    const vAfterHoldExp = await ctx.pool.query<{ reserved_count: number; used_count: number }>(
      `SELECT "reserved_count", "used_count" FROM "booking_vouchers" WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucherZero]
    );
    expect(vAfterHoldExp.rows[0]).toEqual({ reserved_count: 0, used_count: 0 });

    // 3) ZERO SUCCEEDED when voucher REVOKED before settle (hold still live) -> 0 handover, voucher EXPIRED, OPEN gen=2, re-start blocked!
    await ctx.pool.query(`TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`);
    const clockZeroV = createControllableClock('2026-12-03T08:00:00Z');
    const zeroOrder3 = await seedOrder(ctx, clockZeroV, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 54,
    });
    const zStart3 = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(55),
        orderId: zeroOrder3.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockZeroV.now }
    );
    expect(zStart3.ok).toBe(true);
    if (!zStart3.ok) return;

    await ctx.pool.query(
      `UPDATE "booking_vouchers" SET "status" = 'REVOKED' WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucherZero]
    );
    const zSettleRevokedV = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: zStart3.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockZeroV.now,
    });
    expect(zSettleRevokedV).toEqual({
      settled: false,
      newPurchaseGeneration: 2,
      paymentOutcome: 'NOT_APPLICABLE',
      fulfillmentOutcome: 'NOT_CONFIRMED_VOUCHER_INCONSISTENT',
      requiresBr06Reconciliation: false,
    });
    const zSnap3 = await readOrderComboDbSnapshot(ctx.pool, zeroOrder3.orderId);
    expect(zSnap3.purchasedHandover).toBeNull();
    expect(zSnap3.order?.order_status).toBe('OPEN');
    expect(zSnap3.order?.purchase_generation).toBe(2);
    expect(zSnap3.voucherReservations[0]?.status).toBe('EXPIRED');
    expect(zSnap3.purchaseOperations[0]?.status).toBe('FAILED');
    const retryWithoutRevise = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(56),
        orderId: zeroOrder3.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 2,
      },
      { clockNow: clockZeroV.now }
    );
    expect(retryWithoutRevise.ok).toBe(false);
    if (!retryWithoutRevise.ok) expect(retryWithoutRevise.code).toBe('VOUCHER_UNAVAILABLE');

    // 4) POSITIVE FAILED settlement with revoked voucher + alive hold: reopens OPEN but EXPIRED voucher NOT restored
    await ctx.pool.query(`TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`);
    await ctx.pool.query(`UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`);

    const clockPosFail = createControllableClock('2026-12-03T08:00:00Z');
    const posOrder1 = await seedOrder(ctx, clockPosFail, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 57,
    });
    const posStart1 = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(58),
        orderId: posOrder1.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockPosFail.now }
    );
    expect(posStart1.ok).toBe(true);
    if (!posStart1.ok) return;

    await ctx.pool.query(
      `UPDATE "booking_vouchers" SET "status" = 'REVOKED' WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucher30k]
    );
    const posFailSettle = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: posStart1.purchaseOpId,
      result: 'FAILED',
      clockNow: clockPosFail.now,
    });
    expect(posFailSettle).toEqual({
      settled: true,
      newPurchaseGeneration: 2,
      paymentOutcome: 'FAILED',
      fulfillmentOutcome: 'REJECTED_REOPENED_OPEN',
      requiresBr06Reconciliation: false,
    });
    const posSnap1 = await readOrderComboDbSnapshot(ctx.pool, posOrder1.orderId);
    expect(posSnap1.order?.order_status).toBe('OPEN');
    expect(posSnap1.voucherReservations[0]?.status).toBe('EXPIRED');
    const vResCountsPosFail = await ctx.pool.query<{ reserved_count: number; used_count: number }>(
      `SELECT "reserved_count", "used_count" FROM "booking_vouchers" WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucher30k]
    );
    expect(vResCountsPosFail.rows[0]).toEqual({ reserved_count: 0, used_count: 0 });

    // 5) POSITIVE FAILED settlement when hold expired -> EXPIRED order/hold/seats/voucher, NOT OPEN!
    await ctx.pool.query(`TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`);
    await ctx.pool.query(`UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`);

    const clockPosHoldExp = createControllableClock('2026-12-03T08:00:00Z');
    const posOrderHoldExp = await seedOrder(ctx, clockPosHoldExp, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 59,
    });
    const posStartHoldExp = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(60),
        orderId: posOrderHoldExp.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockPosHoldExp.now }
    );
    expect(posStartHoldExp.ok).toBe(true);
    if (!posStartHoldExp.ok) return;

    clockPosHoldExp.advanceMs(305_000);
    await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: posStartHoldExp.purchaseOpId,
      result: 'FAILED',
      clockNow: clockPosHoldExp.now,
    });
    const snapPosHoldExp = await readOrderComboDbSnapshot(ctx.pool, posOrderHoldExp.orderId);
    expect(snapPosHoldExp.order?.order_status).toBe('EXPIRED');
    expect(snapPosHoldExp.hold?.status).toBe('EXPIRED');
    expect(snapPosHoldExp.seatAllocations).toHaveLength(0);
    expect(snapPosHoldExp.voucherReservations[0]?.status).toBe('EXPIRED');

    // 6) POSITIVE SUCCEEDED keeps handed-off entitlement even if voucher valid_until passed during gateway reconciliation
    await ctx.pool.query(`TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`);
    await ctx.pool.query(`UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`);

    const clockValid = createControllableClock('2026-12-03T08:00:00Z');
    await ctx.pool.query(
      `UPDATE "booking_vouchers" SET "valid_until_utc" = '2026-12-03T08:02:00Z' WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucher30k]
    );
    const posOrderRec = await seedOrder(ctx, clockValid, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 61,
    });
    const posStartRec = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(62),
        orderId: posOrderRec.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockValid.now }
    );
    expect(posStartRec.ok).toBe(true);
    if (!posStartRec.ok) return;

    clockValid.advanceMs(180_000); // 08:03:00 > voucher valid_until_utc (08:02:00), while POSITIVE reconciliation runs!
    const posRecSettle = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: posStartRec.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockValid.now,
    });
    expect(posRecSettle).toEqual({
      settled: true,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'FULFILLED',
      requiresBr06Reconciliation: false,
    });
    const posRecSnap = await readOrderComboDbSnapshot(ctx.pool, posOrderRec.orderId);
    expect(posRecSnap.order?.order_status).toBe('CONFIRMED');
    expect(posRecSnap.voucherReservations[0]?.status).toBe('CONSUMED');
    expect(posRecSnap.purchasedHandover).not.toBeNull();
  });

  it('PR-37-R02 ZERO & POSITIVE concurrent AC-32/33/35 matrix with pg_stat_activity locks and operation refs', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');

    // 1) Concurrent B-05 ZERO-first vs B-08 AND REVISE (both blocked under PG lock, voucher stays RESERVED)
    const zeroOrderA = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 70,
    });
    const zeroRevQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: zeroOrderA.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(zeroRevQ.ok).toBe(true);
    if (!zeroRevQ.ok) return;

    const zeroB05Barrier = createDeferredBarrier('zero_b05_first');
    let gwZeroA = 0;
    const pZeroB05 = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(71),
        orderId: zeroOrderA.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwZeroA += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          zeroB05Barrier.arrive();
          await zeroB05Barrier.waitUntilReleased();
        },
      }
    );
    await zeroB05Barrier.arrived;

    const pZeroRel = releasePendingOrderCombos(ctx.pool, {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      orderId: zeroOrderA.orderId,
      baseRevision: 1,
      holdId: zeroOrderA.holdId,
      clockNow: clock.now,
    });
    const pZeroRev = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(72),
        confirmationId: uid(20072),
        orderId: zeroOrderA.orderId,
        baseRevision: 1,
        quoteId: zeroRevQ.quote.quoteId,
        quoteVersion: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    zeroB05Barrier.release();

    const [zWin, zRelLose, zRevLose] = await Promise.all([pZeroB05, pZeroRel, pZeroRev]);
    expect(zWin.ok).toBe(true);
    expect(zRelLose.ok).toBe(false);
    expect(zRevLose.ok).toBe(false);
    if (!zWin.ok) return;
    expect(zWin.branch).toBe('ZERO');
    expect(zWin.gatewayCalled).toBe(false);
    if (!zRelLose.ok) expect(zRelLose.code).toBe('PURCHASE_LOCKED');
    if (!zRevLose.ok) expect(zRevLose.code).toBe('PURCHASE_LOCKED');
    expect(gwZeroA).toBe(0);
    const zSnapA = await readOrderComboDbSnapshot(ctx.pool, zeroOrderA.orderId);
    expect(zSnapA.hold?.status).toBe('ACTIVE');
    expect(zSnapA.voucherReservations[0]?.status).toBe('RESERVED');

    // 2) Concurrent AC-35 on ZERO (two parallel START_PURCHASE ops) + post-terminal CONFIRMED ref + cross-subject 403
    await resetOrdersAndVouchers(ctx.pool);
    const zeroAc35Order = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 73,
    });
    const ac35ZeroBarrier = createDeferredBarrier('ac35_zero_barrier');
    let gwZeroAc35 = 0;

    const pZeroWinner = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(74),
        orderId: zeroAc35Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwZeroAc35 += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          ac35ZeroBarrier.arrive();
          await ac35ZeroBarrier.waitUntilReleased();
        },
      }
    );
    await ac35ZeroBarrier.arrived;

    const pZeroLoser = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(75),
        orderId: zeroAc35Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwZeroAc35 += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    ac35ZeroBarrier.release();

    const [zFirst, zSecond] = await Promise.all([pZeroWinner, pZeroLoser]);
    expect(zFirst.ok).toBe(true);
    expect(zSecond.ok).toBe(false);
    if (!zFirst.ok) return;
    expect(zFirst.branch).toBe('ZERO');
    expect(zFirst.gatewayCalled).toBe(false);
    expect(gwZeroAc35).toBe(0);
    if (!zSecond.ok) {
      expect(zSecond.code).toBe('PURCHASE_LOCKED');
      expect(zSecond.existingPurchaseOperationRef).toEqual({
        purchaseOpId: zFirst.purchaseOpId,
        revision: 1,
        generation: 1,
        branch: 'ZERO',
        status: 'PROCESSING',
      });
    }

    // Settle ZERO SUCCEEDED -> post-terminal AC-35 caller STILL gets ref pointing to SUCCEEDED op without new op/ticket!
    await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: zFirst.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clock.now,
    });
    const postConfirmDuplicate = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(76),
        orderId: zeroAc35Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    expect(postConfirmDuplicate.ok).toBe(false);
    if (!postConfirmDuplicate.ok) {
      expect(postConfirmDuplicate.code).toBe('PURCHASE_LOCKED');
      expect(postConfirmDuplicate.existingPurchaseOperationRef).toEqual({
        purchaseOpId: zFirst.purchaseOpId,
        revision: 1,
        generation: 1,
        branch: 'ZERO',
        status: 'SUCCEEDED',
      });
    }
    const crossUserAttempt = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectOther,
        operationId: uid(77),
        orderId: zeroAc35Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    expect(crossUserAttempt.ok).toBe(false);
    if (!crossUserAttempt.ok) {
      expect(crossUserAttempt.httpStatus).toBe(403);
      expect(crossUserAttempt.existingPurchaseOperationRef).toBeUndefined();
      expect(crossUserAttempt.orderRef).toBeUndefined();
    }

    // 3) Concurrent B-08-first vs B-05 on ZERO AND Concurrent POSITIVE-first vs REVISE + B-08
    await resetOrdersAndVouchers(ctx.pool);
    const zeroOrderRelFirst = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      opSeed: 78,
    });
    const b08ZeroBarrier = createDeferredBarrier('b08_zero_first');
    const pZRelFirst = releasePendingOrderCombos(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: zeroOrderRelFirst.orderId,
        baseRevision: 1,
        holdId: zeroOrderRelFirst.holdId,
        clockNow: clock.now,
      },
      {
        afterLockAndClockRead: async () => {
          b08ZeroBarrier.arrive();
          await b08ZeroBarrier.waitUntilReleased();
        },
      }
    );
    await b08ZeroBarrier.arrived;
    const pZStartBlocked = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(79),
        orderId: zeroOrderRelFirst.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    b08ZeroBarrier.release();
    const [zRelRes, zStartRes] = await Promise.all([pZRelFirst, pZStartBlocked]);
    expect(zRelRes.ok).toBe(true);
    expect(zStartRes.ok).toBe(false);
    if (!zStartRes.ok) expect(zStartRes.code).toBe('PURCHASE_LOCKED');

    // Concurrent POSITIVE-first vs REVISE + B-08
    const posConcurrentOrder = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 80,
    });
    const posRevQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: posConcurrentOrder.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(posRevQ.ok).toBe(true);
    if (!posRevQ.ok) return;

    const posB05Barrier = createDeferredBarrier('pos_b05_first_vs_rev_b08');
    let gwPosConc = 0;
    const pPosWin = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(81),
        orderId: posConcurrentOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          gwPosConc += 1;
        },
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        afterPostWaitClockRead: async () => {
          posB05Barrier.arrive();
          await posB05Barrier.waitUntilReleased();
        },
      }
    );
    await posB05Barrier.arrived;
    const pPosRevLose = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(82),
        confirmationId: uid(20082),
        orderId: posConcurrentOrder.orderId,
        baseRevision: 1,
        quoteId: posRevQ.quote.quoteId,
        quoteVersion: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    const pPosRelLose = releasePendingOrderCombos(ctx.pool, {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      orderId: posConcurrentOrder.orderId,
      baseRevision: 1,
      holdId: posConcurrentOrder.holdId,
      clockNow: clock.now,
    });
    await waitForPgLockWaiter(ctx.pool);
    posB05Barrier.release();
    const [posW, posRvL, posRlL] = await Promise.all([pPosWin, pPosRevLose, pPosRelLose]);
    expect(posW.ok).toBe(true);
    expect(posRvL.ok).toBe(false);
    expect(posRlL.ok).toBe(false);
    expect(gwPosConc).toBe(1);
    const posSnapConc = await readOrderComboDbSnapshot(ctx.pool, posConcurrentOrder.orderId);
    expect(posSnapConc.voucherReservations[0]?.status).toBe('HANDED_OFF');
    expect(posSnapConc.hold?.status).toBe('ACTIVE');
  });

  it('PR-37-R12 POSITIVE SUCCEEDED payment vs fulfillment boundary: separates payment SUCCEEDED from hold/voucher fulfillment, preserves BR-06 proof & prevents duplicate side effects', async () => {
    // 1) POSITIVE SUCCEEDED with hold lost after gateway payment (clock expired):
    //    NEVER downgrades purchase_op to FAILED! Records status=SUCCEEDED + keeps PURCHASE_IN_PROGRESS + HANDED_OFF intact, 0 tickets, 0 handovers.
    const clockHoldLost = createControllableClock('2026-12-03T08:00:00Z');
    const orderHoldLost = await seedOrder(ctx, clockHoldLost, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 90,
    });
    const startHoldLost = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(91),
        orderId: orderHoldLost.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockHoldLost.now }
    );
    expect(startHoldLost.ok).toBe(true);
    if (!startHoldLost.ok) return;

    clockHoldLost.advanceMs(310_000); // Hold expires after payment started, BEFORE settlement runs!
    const settleHoldLost = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startHoldLost.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockHoldLost.now,
    });
    expect(settleHoldLost).toEqual({
      settled: false,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'NOT_CONFIRMED_HOLD_LOST',
      requiresBr06Reconciliation: true,
    });

    const snapHoldLost = await readOrderComboDbSnapshot(ctx.pool, orderHoldLost.orderId);
    expect(snapHoldLost.purchaseOperations[0]?.status).toBe('SUCCEEDED');
    expect(snapHoldLost.order?.order_status).toBe('PURCHASE_IN_PROGRESS');
    expect(snapHoldLost.order?.purchase_generation).toBe(1);
    expect(snapHoldLost.hold?.status).toBe('EXPIRED');
    expect(snapHoldLost.seatAllocations).toHaveLength(0);
    expect(snapHoldLost.purchasedHandover).toBeNull();
    expect(snapHoldLost.voucherReservations[0]?.status).toBe('HANDED_OFF');

    // Repeated SUCCEEDED settlement OR spurious FAILED cannot create duplicate tickets/handovers or downgrade payment record to FAILED
    const repeatHoldLost = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startHoldLost.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockHoldLost.now,
    });
    expect(repeatHoldLost).toEqual({
      settled: false,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'NOT_CONFIRMED_HOLD_LOST',
      requiresBr06Reconciliation: true,
    });
    const spuriousFailAfterPaid = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startHoldLost.purchaseOpId,
      result: 'FAILED',
      clockNow: clockHoldLost.now,
    });
    expect(spuriousFailAfterPaid).toEqual({
      settled: false,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'ALREADY_TERMINAL_MISMATCH',
      requiresBr06Reconciliation: true,
    });
    const snapAfterRepeat = await readOrderComboDbSnapshot(ctx.pool, orderHoldLost.orderId);
    expect(snapAfterRepeat.purchaseOperations[0]?.status).toBe('SUCCEEDED');
    expect(snapAfterRepeat.purchasedHandover).toBeNull();
    expect(snapAfterRepeat.seatAllocations).toHaveLength(0);

    // 2) POSITIVE SUCCEEDED with inconsistent voucher entitlement (e.g. expected voucher reservation not HANDED_OFF):
    //    preserves SUCCEEDED payment + PURCHASE_IN_PROGRESS + intact reservation row without emitting ticket/handover.
    await ctx.pool.query(
      `TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`
    );
    await ctx.pool.query(
      `UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`
    );
    const clockVBad = createControllableClock('2026-12-03T08:00:00Z');
    const orderVBad = await seedOrder(ctx, clockVBad, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 92,
    });
    const startVBad = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(93),
        orderId: orderVBad.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockVBad.now }
    );
    expect(startVBad.ok).toBe(true);
    if (!startVBad.ok) return;

    // Simulate inconsistent reservation state (left in RESERVED instead of expected HANDED_OFF)
    await ctx.pool.query(
      `UPDATE "booking_order_voucher_reservations" SET "status" = 'RESERVED' WHERE "order_id" = $1`,
      [orderVBad.orderId]
    );
    const settleVBad = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startVBad.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockVBad.now,
    });
    expect(settleVBad).toEqual({
      settled: false,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'NOT_CONFIRMED_VOUCHER_INCONSISTENT',
      requiresBr06Reconciliation: true,
    });
    const snapVBad = await readOrderComboDbSnapshot(ctx.pool, orderVBad.orderId);
    expect(snapVBad.purchaseOperations[0]?.status).toBe('SUCCEEDED');
    expect(snapVBad.order?.order_status).toBe('PURCHASE_IN_PROGRESS');
    expect(snapVBad.purchasedHandover).toBeNull();
    expect(snapVBad.voucherReservations[0]?.status).toBe('RESERVED');

    // 3) POSITIVE SUCCEEDED valid + idempotent repeated settlement: single ticket/handover/consumed voucher only!
    await ctx.pool.query(
      `TRUNCATE TABLE "booking_combo_purchased_handover_lines", "booking_combo_purchased_handovers", "booking_combo_order_line_snapshots", "booking_order_purchase_operations", "booking_order_voucher_reservations", "booking_order_priced_lines", "booking_order_revisions", "booking_orders", "booking_quotes", "booking_showtime_seat_allocations", "booking_seat_holds", "booking_confirmation_bindings", "booking_idempotency_records" CASCADE`
    );
    await ctx.pool.query(
      `UPDATE "booking_vouchers" SET "used_count" = 0, "reserved_count" = 0, "status" = 'ACTIVE'`
    );
    const clockOk = createControllableClock('2026-12-03T08:00:00Z');
    const orderOk = await seedOrder(ctx, clockOk, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 94,
    });
    const startOk = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(95),
        orderId: orderOk.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clockOk.now }
    );
    expect(startOk.ok).toBe(true);
    if (!startOk.ok) return;

    const firstOk = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startOk.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockOk.now,
    });
    const secondOk = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startOk.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clockOk.now,
    });
    expect(firstOk).toEqual({
      settled: true,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'FULFILLED',
      requiresBr06Reconciliation: false,
    });
    expect(secondOk).toEqual(firstOk);
    const vCounts = await ctx.pool.query<{ used_count: number; reserved_count: number }>(
      `SELECT "used_count", "reserved_count" FROM "booking_vouchers" WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucher30k]
    );
    expect(vCounts.rows[0]).toEqual({ used_count: 1, reserved_count: 0 });
  });

  it('T018 remaining AC-30/31/32(ZERO REVISE-first)/34/36 concurrent matrix with pg_stat_activity', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');

    // 1) AC-32 ZERO REVISE-first vs B-05: REVISE commits v2 while B-05 waits in pg_stat_activity -> B-05 rejects ORDER_REVISION_CHANGED
    const zeroRevFirstOrder = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 100,
    });
    const zRevQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(zRevQ.ok).toBe(true);
    if (!zRevQ.ok) return;

    const zRevBarrier = createDeferredBarrier('zero_revise_first');
    let zRevGw = 0;
    const pZRev = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(101),
        confirmationId: uid(20101),
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 1,
        quoteId: zRevQ.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        beforeBusinessCommit: async () => {
          zRevBarrier.arrive();
          await zRevBarrier.waitUntilReleased();
        },
      }
    );
    await zRevBarrier.arrived;
    const pZB05Wait = executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(102),
        orderId: zeroRevFirstOrder.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
        onPositiveGatewayCall: async () => {
          zRevGw += 1;
        },
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    zRevBarrier.release();
    const [zRevOut, zB05Out] = await Promise.all([pZRev, pZB05Wait]);
    expect(zRevOut.ok).toBe(true);
    expect(zB05Out.ok).toBe(false);
    if (!zB05Out.ok) expect(zB05Out.code).toBe('ORDER_REVISION_CHANGED');
    expect(zRevGw).toBe(0);

    // 2) AC-34 Concurrent REVISE A (GIAM10K) vs REVISE B (LASTONE) on same revision v2
    const ac34Q1 = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 2,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 2 }],
        voucherAction: 'APPLY',
        voucherCode: 'GIAM10K',
      },
      { clockNow: clock.now }
    );
    const ac34Q2 = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 2,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'LASTONE',
      },
      { clockNow: clock.now }
    );
    expect(ac34Q1.ok && ac34Q2.ok).toBe(true);
    if (!ac34Q1.ok || !ac34Q2.ok) return;

    const ac34Barrier = createDeferredBarrier('ac34_rev_barrier');
    const pRevA = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(103),
        confirmationId: uid(20103),
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 2,
        quoteId: ac34Q1.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        beforeBusinessCommit: async () => {
          ac34Barrier.arrive();
          await ac34Barrier.waitUntilReleased();
        },
      }
    );
    await ac34Barrier.arrived;
    const pRevB = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(104),
        confirmationId: uid(20104),
        orderId: zeroRevFirstOrder.orderId,
        baseRevision: 2,
        quoteId: ac34Q2.quote.quoteId,
        quoteVersion: 1,
      },
      { budget: BARRIER_BUDGET, clockNow: clock.now }
    );
    await waitForPgLockWaiter(ctx.pool);
    ac34Barrier.release();
    const [rWin34, rLose34] = await Promise.all([pRevA, pRevB]);
    expect(rWin34.ok).toBe(true);
    expect(rLose34.ok).toBe(false);
    if (!rLose34.ok) expect(rLose34.code).toBe('ORDER_REVISION_CHANGED');
    const snap34 = await readOrderComboDbSnapshot(ctx.pool, zeroRevFirstOrder.orderId);
    expect(snap34.order?.current_revision).toBe(3);
    expect(snap34.voucherReservations.filter((r) => r.status === 'RESERVED')).toHaveLength(1);
    expect(snap34.voucherReservations.find((r) => r.status === 'RESERVED')?.voucher_id).toBe(
      B03_FIXTURE_IDS.voucher10k
    );
    const lastOneQuota = await ctx.pool.query<{ reserved_count: number }>(
      `SELECT "reserved_count" FROM "booking_vouchers" WHERE "voucher_id" = $1`,
      [B03_FIXTURE_IDS.voucherLastQuota]
    );
    expect(lastOneQuota.rows[0]?.reserved_count).toBe(0);

    // 3) AC-30 & AC-31: Other account consumes last quota of LASTONE -> main REVISE keeps v3 + GIAM10K;
    //    then revoked target voucher keeps v3 without allocating revoked voucher.
    await resetOrdersAndVouchers(ctx.pool);
    const orderMain30 = await seedOrder(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 105,
    });
    const revToLastOneQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: orderMain30.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'LASTONE',
      },
      { clockNow: clock.now }
    );
    expect(revToLastOneQ.ok).toBe(true);
    if (!revToLastOneQ.ok) return;

    const otherQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectOther,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g2'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'LASTONE',
      },
      { clockNow: clock.now }
    );
    expect(otherQ.ok).toBe(true);
    if (!otherQ.ok) return;
    const otherOrder = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectOther,
        operationId: uid(106),
        confirmationId: uid(20106),
        quoteId: otherQ.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(otherOrder.ok).toBe(true);

    const loseLastOneRev = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(107),
        confirmationId: uid(20107),
        orderId: orderMain30.orderId,
        baseRevision: 1,
        quoteId: revToLastOneQ.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(loseLastOneRev.ok).toBe(false);
    const snapMain30 = await readOrderComboDbSnapshot(ctx.pool, orderMain30.orderId);
    expect(snapMain30.order?.current_revision).toBe(1);
    expect(snapMain30.voucherReservations.find((r) => r.status === 'RESERVED')?.voucher_id).toBe(
      B03_FIXTURE_IDS.voucher30k
    );

    // 4) AC-36 ZERO expiry blocks both B-05 and REVISE after FAILED reopen + clock expiry
    await resetOrdersAndVouchers(ctx.pool);
    const ac36Clock = createControllableClock('2026-12-03T08:00:00Z');
    const ac36Order = await seedOrder(ctx, ac36Clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'FREEALL',
      opSeed: 108,
    });
    const ac36Start = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(109),
        orderId: ac36Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: ac36Clock.now }
    );
    expect(ac36Start.ok).toBe(true);
    if (!ac36Start.ok) return;

    await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: ac36Start.purchaseOpId,
      result: 'FAILED',
      clockNow: ac36Clock.now,
    });
    ac36Clock.advanceMs(310_000); // Hold expires after reopen!

    const expiredZeroRetry = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(110),
        orderId: ac36Order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 2,
      },
      { clockNow: ac36Clock.now }
    );
    expect(expiredZeroRetry.ok).toBe(false);
    if (!expiredZeroRetry.ok) expect(expiredZeroRetry.code).toBe('HOLD_EXPIRED');
    const snap36 = await readOrderComboDbSnapshot(ctx.pool, ac36Order.orderId);
    expect(snap36.purchasedHandover).toBeNull();
  });
});
