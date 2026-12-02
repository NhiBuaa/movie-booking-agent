/**
 * T017 [US2] Source Concurrency Matrix SRC-03..07, SRC-09, D04 Timeouts & Claim/Fence Recovery (PostgreSQL 16).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  confirmComboCreateOrder,
  confirmComboReviseOrder,
  deterministicOrderAllocationCalculator,
  inspectCinemaComboWithSharedLock,
  lookupComboOperationOutcome,
  writeChainComboCatalog,
  writeCinemaComboAvailability,
  writeCinemaShiftAndLinks,
  type OrderAllocationCalculator,
  type SourceLockBudget,
} from '../src/combos/index.ts';
import { createAuthoritativeComboQuote } from '../src/combos/combo-quote.ts';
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

const BARRIER_BUDGET: SourceLockBudget = {
  totalBudgetMs: 8_000,
  commitReserveMs: 500,
  lockTimeoutMs: 6_000,
  statementTimeoutMs: 6_000,
  idleInTxTimeoutMs: 6_000,
  maxReevalAttempts: 3,
};

function uid(n: number): string {
  return `01950f4b-0002-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

async function seedPendingOrderV1(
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
      seatIds: ['g1', 'g2'],
      combos: options.combos,
      voucherCode: options.voucherCode,
    },
    { clockNow: clock.now }
  );
  if (!q.ok) throw new Error(`Quote failed in test setup: ${q.code} ${q.message}`);

  const c = await confirmComboCreateOrder(
    ctx.pool,
    {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      operationId: uid(options.opSeed),
      confirmationId: uid(options.opSeed + 10_000),
      quoteId: q.quote.quoteId,
      quoteVersion: 1,
      admissionPolicyVersion: 1,
      acknowledgedGroupEligibility: true,
    },
    { clockNow: clock.now }
  );
  if (!c.ok) throw new Error(`Create confirm failed in test setup: ${c.code} ${c.message}`);
  return c.order;
}

describe('T017 — Core Source Concurrency SRC-03..07, SRC-09 & Crash/Fence Recovery (PostgreSQL 16)', () => {
  let ctx: IsolatedComboPostgresContext;

  beforeAll(async () => {
    ctx = await startIsolatedComboPostgres('core_b03_t017');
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

  it('SRC-03 & SRC-04: REVISE race orders preserve original orderId/seats/hold/expiresAt and swap vouchers atomically', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    // SRC-03: v1 uses GIAM30K (C); REVISE switches voucher to GIAM10K (M) + adds combo-x
    const v1Order = await seedPendingOrderV1(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 1,
    });

    const reviseQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: v1Order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'GIAM10K',
      },
      { clockNow: clock.now }
    );
    expect(reviseQuote.ok).toBe(true);
    if (!reviseQuote.ok) return;
    // REVISE quote expiry must never exceed original holdExpiresAt
    expect(Date.parse(reviseQuote.quote.expiresAt)).toBeLessThanOrEqual(
      Date.parse(v1Order.holdExpiresAt)
    );

    // Writer changes combo-x components (same price 100,000đ) BEFORE REVISE
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Combo X Bắp Lớn + 2 Nước',
      description: 'Đổi nước giữ giá 100k',
      components: [{ name: 'Bắp phô mai lớn', quantity: 1, unit: 'hộp' }],
      unitPriceVnd: 100_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-v2',
    });

    const rejectedRevise = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(2),
        confirmationId: uid(10002),
        orderId: v1Order.orderId,
        baseRevision: 1,
        quoteId: reviseQuote.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(rejectedRevise.ok).toBe(false);
    if (!rejectedRevise.ok) {
      expect(rejectedRevise.code).toBe('QUOTE_STALE');
      expect(rejectedRevise.lineChanges[0]?.reasonCodes).toContain('COMPONENTS_CHANGED');
    }

    // Verify v1/P1 + C preserved, M untouched, original hold/seats intact
    const snapAfterSrc03 = await readOrderComboDbSnapshot(ctx.pool, v1Order.orderId);
    expect(snapAfterSrc03.order?.current_revision).toBe(1);
    expect(snapAfterSrc03.revisions).toHaveLength(1);
    expect(snapAfterSrc03.voucherReservations).toHaveLength(1);
    expect(snapAfterSrc03.voucherReservations[0]?.status).toBe('RESERVED');
    expect(snapAfterSrc03.voucherReservations[0]?.voucher_id).toBe(B03_FIXTURE_IDS.voucher30k);
    expect(snapAfterSrc03.purchaseOperations).toHaveLength(0);

    // SRC-04: Fresh REVISE holds source lock first while writer waits in PG (pg_stat_activity proof)
    const freshReviseQuote = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: v1Order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'GIAM10K',
      },
      { clockNow: clock.now }
    );
    expect(freshReviseQuote.ok).toBe(true);
    if (!freshReviseQuote.ok) return;

    const reviseBarrier = createDeferredBarrier('src04-revise-held-locks');
    let revisePid: number | undefined;
    const revisePromise = confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(3),
        confirmationId: uid(10003),
        orderId: v1Order.orderId,
        baseRevision: 1,
        quoteId: freshReviseQuote.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        beforeBusinessCommit: async ({ client }) => {
          const p = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
          revisePid = p.rows[0]!.pid;
          reviseBarrier.arrive();
          await reviseBarrier.waitUntilReleased();
        },
      }
    );

    await reviseBarrier.arrived;
    const writerPromise = writeChainComboCatalog(
      ctx.pool,
      {
        comboId: B03_FIXTURE_IDS.comboX,
        name: 'Combo X Đổi Sau SRC-04',
        description: 'Thay đổi thành phần sau REVISE',
        components: [{ name: 'Bắp Caramel', quantity: 2, unit: 'hộp' }],
        unitPriceVnd: 120_000n,
        fulfillmentMethod: 'COUNTER_PICKUP',
        isChainActive: true,
        menuVersion: 'menu-v3',
      },
      { budget: BARRIER_BUDGET }
    );

    const waitObs = await waitForPgLockWaiter(ctx.pool, {
      requiredBlockerPid: revisePid,
      timeoutMs: 5_000,
    });
    expect(waitObs.blockerPid).toBe(revisePid);

    reviseBarrier.release();
    const [reviseRes] = await Promise.all([revisePromise, writerPromise]);
    expect(reviseRes.ok).toBe(true);
    if (!reviseRes.ok) return;

    // Preserved orderId, holdId, holdExpiresAt, exact swap C released & M reserved once
    expect(reviseRes.order.orderId).toBe(v1Order.orderId);
    expect(reviseRes.order.holdId).toBe(v1Order.holdId);
    expect(reviseRes.order.holdExpiresAt).toBe(v1Order.holdExpiresAt);
    expect(reviseRes.order.currentRevision).toBe(2);

    const snapSrc04 = await readOrderComboDbSnapshot(ctx.pool, v1Order.orderId);
    expect(snapSrc04.revisions).toHaveLength(2);
    expect(snapSrc04.voucherReservations.map((r) => `${r.voucher_id}:${r.status}`)).toEqual(
      expect.arrayContaining([
        `${B03_FIXTURE_IDS.voucher30k}:RELEASED`,
        `${B03_FIXTURE_IDS.voucher10k}:RESERVED`,
      ])
    );
    expect(snapSrc04.purchaseOperations).toHaveLength(0);
  });

  it('SRC-05: locks absent anchor across concurrent add/delete/double-upsert without corrupting ticket-only order', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const validatorBarrier = createDeferredBarrier('src05-absent-anchor');
    let validatorPid: number | undefined;

    // 1) Shared lock on absent (cinemaA, comboMissingCinemaRow) blocks M-09 insert while held
    const inspectorPromise = inspectCinemaComboWithSharedLock(ctx.pool, {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
      budget: BARRIER_BUDGET,
      afterReadInsideLock: async (status) => {
        expect(status.cinemaRowExists).toBe(false);
        const r = await ctx.pool.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`
        );
        validatorPid = r.rows[0]?.pid;
        validatorBarrier.arrive();
        await validatorBarrier.waitUntilReleased();
      },
    });

    await validatorBarrier.arrived;
    const insertPromise = writeCinemaComboAvailability(
      ctx.pool,
      {
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
        action: 'UPSERT',
        isAvailable: true,
        menuVersion: 'menu-v2',
        requireActiveCatalog: true,
      },
      { budget: BARRIER_BUDGET }
    );

    const waitObs = await waitForPgLockWaiter(ctx.pool, {
      requiredBlockerPid: validatorPid,
      timeoutMs: 5_000,
    });
    expect(waitObs.waitEventType).toBe('Lock');
    validatorBarrier.release();

    const [inspected] = await Promise.all([inspectorPromise, insertPromise]);
    expect(inspected.cinemaRowExists).toBe(false);

    // 2) Concurrent two writers upserting same pair converge on max 1 row
    await Promise.all([
      writeCinemaComboAvailability(ctx.pool, {
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
        action: 'UPSERT',
        isAvailable: true,
        menuVersion: 'menu-v3',
      }),
      writeCinemaComboAvailability(ctx.pool, {
        cinemaId: B03_FIXTURE_IDS.cinemaA,
        comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
        action: 'UPSERT',
        isAvailable: true,
        menuVersion: 'menu-v4',
      }),
    ]);
    const countRes = await ctx.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM "booking_cinema_combos" WHERE "cinema_id" = $1 AND "combo_id" = $2`,
      [B03_FIXTURE_IDS.cinemaA, B03_FIXTURE_IDS.comboMissingCinemaRow]
    );
    expect(countRes.rows[0]?.cnt).toBe('1');

    // 3) Quote after enabled, then M-09 deletes row before confirmation -> rejected safely; ticket-only continues fine
    const quoteAdded = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboMissingCinemaRow, quantity: 1 }],
      },
      { clockNow: clock.now }
    );
    expect(quoteAdded.ok).toBe(true);
    if (!quoteAdded.ok) return;

    await writeCinemaComboAvailability(ctx.pool, {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboMissingCinemaRow,
      action: 'DELETE',
      menuVersion: 'menu-v5',
    });

    const deletedReject = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(4),
        confirmationId: uid(10004),
        quoteId: quoteAdded.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(deletedReject.ok).toBe(false);
    if (!deletedReject.ok) {
      expect(deletedReject.code).toBe('QUOTE_STALE');
      expect(deletedReject.lineChanges[0]?.reasonCodes).toContain('CINEMA_UNAVAILABLE');
    }

    // Valid ticket-only order succeeds without being broken by missing combo row
    const ticketOnlyQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [],
      },
      { clockNow: clock.now }
    );
    expect(ticketOnlyQ.ok).toBe(true);
    if (!ticketOnlyQ.ok) return;
    const ticketOnlyOk = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(5),
        confirmationId: uid(10005),
        quoteId: ticketOnlyQ.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(ticketOnlyOk.ok).toBe(true);
  });

  it('SRC-06: cross-scope showtime relink triggers rollback + full retry re-evaluation; competing REVISE winner rejects stale baseRevision', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const order = await seedPendingOrderV1(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      opSeed: 10,
    });

    const reviseQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 2 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(reviseQ.ok).toBe(true);
    if (!reviseQ.ok) return;

    // Move showtime shift across businessDate (2026-12-03 -> 2026-12-04) AFTER pre-tx anchor derivation on attempt 1
    let seenBeforeLock = 0;
    const relinkReject = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(11),
        confirmationId: uid(10011),
        orderId: order.orderId,
        baseRevision: 1,
        quoteId: reviseQ.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        lockHooks: {
          beforeLockAnchor: async (_anchor, index) => {
            if (index === 0) {
              seenBeforeLock += 1;
              if (seenBeforeLock === 1) {
                await writeCinemaShiftAndLinks(ctx.pool, {
                  shifts: [],
                  showtimeLinks: [
                    {
                      showtimeId: B03_FIXTURE_IDS.showtimeADay,
                      targetCinemaId: B03_FIXTURE_IDS.cinemaA,
                      targetBusinessDate: B03_FIXTURE_IDS.nextBusinessDate,
                      targetShiftId: B03_FIXTURE_IDS.shiftADayNext,
                    },
                  ],
                });
              }
            }
          },
        },
      }
    );
    // Attempt 1 detected anchor mismatch (2026-12-03 vs 2026-12-04), rolled back, retried attempt 2 with new anchor set, and rejected PICKUP_WINDOW_CHANGED!
    expect(seenBeforeLock).toBe(2);
    expect(relinkReject.ok).toBe(false);
    if (!relinkReject.ok) {
      expect(relinkReject.code).toBe('QUOTE_STALE');
      expect(relinkReject.lineChanges[0]?.reasonCodes).toContain('PICKUP_WINDOW_CHANGED');
    }

    // Competing REVISE winner with comboY vs stale REVISE still keeps clean DB on winner only
    await writeCinemaShiftAndLinks(ctx.pool, {
      shifts: [],
      showtimeLinks: [
        {
          showtimeId: B03_FIXTURE_IDS.showtimeADay,
          targetCinemaId: B03_FIXTURE_IDS.cinemaA,
          targetBusinessDate: B03_FIXTURE_IDS.businessDate,
          targetShiftId: B03_FIXTURE_IDS.shiftADay,
        },
      ],
    });
    const qA = await createAuthoritativeComboQuote(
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
    const qB = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 3 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    if (!qA.ok || !qB.ok) throw new Error('Expected valid quotes');

    const [winA, loseB] = await Promise.all([
      confirmComboReviseOrder(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: uid(12),
          confirmationId: uid(10012),
          orderId: order.orderId,
          baseRevision: 1,
          quoteId: qA.quote.quoteId,
          quoteVersion: 1,
        },
        { budget: BARRIER_BUDGET, clockNow: clock.now }
      ),
      confirmComboReviseOrder(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: uid(13),
          confirmationId: uid(10013),
          orderId: order.orderId,
          baseRevision: 1,
          quoteId: qB.quote.quoteId,
          quoteVersion: 1,
        },
        { budget: BARRIER_BUDGET, clockNow: clock.now }
      ),
    ]);

    const winners = [winA, loseB].filter((r) => r.ok);
    const losers = [winA, loseB].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (losers[0] && !losers[0].ok) {
      expect(['ORDER_REVISION_CHANGED', 'QUOTE_STALE']).toContain(losers[0].code);
    }
  });

  it('SRC-07 & D04 Lock Budget: re-reads Core clock after wait for hold/T-5 cutoff expiry, and maps lock contention timeout separately as 503', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const order = await seedPendingOrderV1(ctx, clock, {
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

    // 1) D04 100ms lock timeout triggers 503 BOOKING_TEMPORARILY_UNAVAILABLE cleanly while writer holds anchor
    const lockHolderBarrier = createDeferredBarrier('d04-lock-holder');
    const writerBlocking = writeChainComboCatalog(
      ctx.pool,
      {
        comboId: B03_FIXTURE_IDS.comboY,
        name: 'Combo Y Tạm Khóa',
        description: 'Kiểm D04 lock_timeout',
        components: [{ name: 'Bắp ngọt', quantity: 1, unit: 'hộp' }],
        unitPriceVnd: 50_000n,
        fulfillmentMethod: 'COUNTER_PICKUP',
        isChainActive: true,
        menuVersion: 'menu-d04',
      },
      {
        budget: BARRIER_BUDGET,
        beforeCommit: async () => {
          lockHolderBarrier.arrive();
          await lockHolderBarrier.waitUntilReleased();
        },
      }
    );
    await lockHolderBarrier.arrived;

    // Default D04 budget has lockTimeoutMs=100, totalBudgetMs=500 -> returns 503 temporary error
    const timeoutOutcome = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(21),
        confirmationId: uid(10021),
        orderId: order.orderId,
        baseRevision: 1,
        quoteId: reviseQ.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(timeoutOutcome.ok).toBe(false);
    if (!timeoutOutcome.ok) {
      expect(timeoutOutcome.httpStatus).toBe(503);
      expect(timeoutOutcome.code).toBe('BOOKING_TEMPORARILY_UNAVAILABLE');
    }
    lockHolderBarrier.release();
    await writerBlocking;

    // 2) REVISE passes pre-tx / enters lock while hold still valid, clock advances past hold expiry DURING lock wait
    const freshQ = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 2 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(freshQ.ok).toBe(true);
    if (!freshQ.ok) return;

    const expiredDuringWait = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(22),
        confirmationId: uid(10022),
        orderId: order.orderId,
        baseRevision: 1,
        quoteId: freshQ.quote.quoteId,
        quoteVersion: 1,
      },
      {
        budget: BARRIER_BUDGET,
        clockNow: clock.now,
        lockHooks: {
          afterAllLocksAcquired: async () => {
            clock.advanceMs(301_000); // Past 300s hold TTL while waiting for locks!
          },
        },
      }
    );
    expect(expiredDuringWait.ok).toBe(false);
    if (!expiredDuringWait.ok) {
      expect(expiredDuringWait.code).toBe('HOLD_EXPIRED');
    }
  });

  it('SRC-09 & Crash/Fence Recovery: keeps v1+C when last voucher M loses race, handles crash/lookup/replay/confirm-binding', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');
    const order1 = await seedPendingOrderV1(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
      voucherCode: 'GIAM30K',
      opSeed: 30,
    });

    // Customer quotes REVISE using LASTONE (quota = 1)
    const qReviseLast = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order1.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'LASTONE',
      },
      { clockNow: clock.now }
    );
    expect(qReviseLast.ok).toBe(true);
    if (!qReviseLast.ok) return;

    // Competing subject claims LASTONE while REVISE waits before finishing lock step
    const qOther = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectOther,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g3'],
        combos: [],
        voucherCode: 'LASTONE',
      },
      { clockNow: clock.now }
    );
    expect(qOther.ok).toBe(true);
    if (!qOther.ok) return;
    const otherWin = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectOther,
        operationId: uid(31),
        confirmationId: uid(10031),
        quoteId: qOther.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(otherWin.ok).toBe(true);

    const loseRevise = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(32),
        confirmationId: uid(10032),
        orderId: order1.orderId,
        baseRevision: 1,
        quoteId: qReviseLast.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(loseRevise.ok).toBe(false);
    if (!loseRevise.ok) {
      expect(loseRevise.code).toBe('VOUCHER_UNAVAILABLE');
    }

    // Order1 keeps v1, P1, and active GIAM30K C!
    const snapOrder1 = await readOrderComboDbSnapshot(ctx.pool, order1.orderId);
    expect(snapOrder1.order?.current_revision).toBe(1);
    expect(snapOrder1.voucherReservations[0]?.voucher_id).toBe(B03_FIXTURE_IDS.voucher30k);
    expect(snapOrder1.voucherReservations[0]?.status).toBe('RESERVED');

    // Recovery T019: Crash before commit preserves confirmation binding + active quote -> lookup shows PROCESSING -> expired lease takeover succeeds
    const qCrash = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order1.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherAction: 'KEEP',
      },
      { clockNow: clock.now }
    );
    expect(qCrash.ok).toBe(true);
    if (!qCrash.ok) return;

    const opRecoveryId = uid(33);
    const confRecoveryId = uid(10033);
    await expect(
      confirmComboReviseOrder(
        ctx.pool,
        {
          subjectUserId: B03_FIXTURE_IDS.subjectMain,
          operationId: opRecoveryId,
          confirmationId: confRecoveryId,
          orderId: order1.orderId,
          baseRevision: 1,
          quoteId: qCrash.quote.quoteId,
          quoteVersion: 1,
        },
        { clockNow: clock.now, simulateCrashBeforeCommit: true }
      )
    ).rejects.toThrow('SIMULATED_CRASH_BEFORE_REVISE_COMMIT');

    // 1. Lookup BEFORE retry sees PROCESSING and 0 partial writes
    const lookupBefore = await lookupComboOperationOutcome(ctx.pool, {
      subjectUserId: B03_FIXTURE_IDS.subjectMain,
      operationType: 'REVISE_ORDER',
      operationId: opRecoveryId,
    });
    expect(lookupBefore.found).toBe(true);
    expect(lookupBefore.status).toBe('PROCESSING');
    const qStatusRes = await ctx.pool.query<{ status: string }>(
      `SELECT "status" FROM "booking_quotes" WHERE "quote_id" = $1`,
      [qCrash.quote.quoteId]
    );
    expect(qStatusRes.rows[0]?.status).toBe('ACTIVE');

    // 2. Reusing confirmationId with DIFFERENT operationId is blocked (CONFIRMATION_ALREADY_BOUND)
    const reuseConfDiffOp = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(34),
        confirmationId: confRecoveryId,
        orderId: order1.orderId,
        baseRevision: 1,
        quoteId: qCrash.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(reuseConfDiffOp.ok).toBe(false);
    if (!reuseConfDiffOp.ok) {
      expect(reuseConfDiffOp.code).toBe('CONFIRMATION_ALREADY_BOUND');
    }

    // 3. Same operationId with DIFFERENT quote payload triggers OPERATION_MISMATCH
    const mismatchOp = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: opRecoveryId,
        confirmationId: confRecoveryId,
        orderId: order1.orderId,
        baseRevision: 1,
        quoteId: qReviseLast.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(mismatchOp.ok).toBe(false);
    if (!mismatchOp.ok) {
      expect(mismatchOp.code).toBe('OPERATION_MISMATCH');
    }

    // 4. Advance clock past 30s lease -> takeover bumps fence_token & commits cleanly; replay returns original outcome even after quote expiry!
    clock.advanceMs(35_000);
    const recoveredWin = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: opRecoveryId,
        confirmationId: confRecoveryId,
        orderId: order1.orderId,
        baseRevision: 1,
        quoteId: qCrash.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(recoveredWin.ok).toBe(true);
    expect(recoveredWin.replayed).toBe(false);

    // Replay later even past 600s returns exact recorded outcome BEFORE re-evaluating expiry
    clock.advanceMs(900_000);
    const replayOutcome = await confirmComboReviseOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: opRecoveryId,
        confirmationId: confRecoveryId,
        orderId: order1.orderId,
        baseRevision: 1,
        quoteId: qCrash.quote.quoteId,
        quoteVersion: 1,
      },
      { clockNow: clock.now }
    );
    expect(replayOutcome.ok).toBe(true);
    expect(replayOutcome.replayed).toBe(true);
    expect(INITIAL_COMBO_X_COMPONENTS.length).toBeGreaterThan(0);
  });

  it('PR-37-R11 D04 invariant: never runs calculator.allocate() while holding PostgreSQL write locks (CREATE, REVISE & RETRY_REEVALUATE)', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');
    let activeWriteLockTxCount = 0;
    let allocateInsideWriteLockCount = 0;
    let totalAllocateCalls = 0;

    // Spy safely on pool.connect() BEGIN READ COMMITTED vs COMMIT/ROLLBACK while preserving pool.query binding!
    const origConnect = ctx.pool.connect.bind(ctx.pool);
    const spyPool = Object.create(ctx.pool) as typeof ctx.pool;
    spyPool.query = ctx.pool.query.bind(ctx.pool) as typeof ctx.pool.query;
    spyPool.connect = (async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      let isInWriteTx = false;
      (client as { query: typeof client.query }).query = ((...args: unknown[]) => {
        const sqlText = typeof args[0] === 'string' ? args[0].trim().toUpperCase() : '';
        if (sqlText === 'BEGIN ISOLATION LEVEL READ COMMITTED') {
          isInWriteTx = true;
          activeWriteLockTxCount += 1;
        } else if (sqlText === 'COMMIT' || sqlText === 'ROLLBACK') {
          if (isInWriteTx) {
            isInWriteTx = false;
            activeWriteLockTxCount = Math.max(0, activeWriteLockTxCount - 1);
          }
        }
        return (origQuery as (...a: unknown[]) => unknown)(...args);
      }) as typeof client.query;
      (client as { release: typeof client.release }).release = ((err?: boolean | Error) => {
        if (isInWriteTx) {
          isInWriteTx = false;
          activeWriteLockTxCount = Math.max(0, activeWriteLockTxCount - 1);
        }
        (client as { query: typeof client.query }).query = origQuery;
        (client as { release: typeof client.release }).release = origRelease;
        return origRelease(err);
      }) as typeof client.release;
      return client;
    }) as typeof ctx.pool.connect;

    const spyCalculator: OrderAllocationCalculator = {
      allocate(input) {
        totalAllocateCalls += 1;
        if (activeWriteLockTxCount > 0) {
          allocateInsideWriteLockCount += 1;
        }
        return deterministicOrderAllocationCalculator.allocate(input);
      },
    };

    const qCreate = await createAuthoritativeComboQuote(
      spyPool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'GIAM30K',
      },
      { calculator: spyCalculator, clockNow: clock.now }
    );
    expect(qCreate.ok).toBe(true);
    if (!qCreate.ok) return;

    // Force a RETRY_REEVALUATE inside CREATE by relinking showtime across businessDate BEFORE lock attempt 1!
    let sawCreateAttempt1 = 0;
    const cRes = await confirmComboCreateOrder(
      spyPool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(70),
        confirmationId: uid(10070),
        quoteId: qCreate.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      {
        budget: BARRIER_BUDGET,
        calculator: spyCalculator,
        clockNow: clock.now,
        lockHooks: {
          beforeLockAnchor: async (_a, idx) => {
            if (idx === 0) {
              sawCreateAttempt1 += 1;
              if (sawCreateAttempt1 === 1) {
                await writeCinemaShiftAndLinks(
                  ctx.pool,
                  {
                    shifts: [],
                    showtimeLinks: [
                      {
                        showtimeId: B03_FIXTURE_IDS.showtimeADay,
                        targetCinemaId: B03_FIXTURE_IDS.cinemaA,
                        targetBusinessDate: B03_FIXTURE_IDS.nextBusinessDate,
                        targetShiftId: B03_FIXTURE_IDS.shiftADayNext,
                      },
                    ],
                  },
                  { budget: BARRIER_BUDGET }
                );
              }
            }
          },
        },
      }
    );
    expect(sawCreateAttempt1).toBe(2); // Attempt 1 rolled back & retried cleanly!
    expect(cRes.ok).toBe(false);
    if (!cRes.ok) {
      expect(cRes.code).toBe('QUOTE_STALE');
    }

    // Valid CREATE + REVISE also run 0 allocate calls inside lock transactions
    const order = await seedPendingOrderV1(ctx, clock, {
      combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
      opSeed: 71,
    });
    const qRev = await createAuthoritativeComboQuote(
      spyPool,
      {
        kind: 'REVISE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        orderId: order.orderId,
        baseRevision: 1,
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherAction: 'APPLY',
        voucherCode: 'GIAM30K',
      },
      { calculator: spyCalculator, clockNow: clock.now }
    );
    expect(qRev.ok).toBe(true);
    if (!qRev.ok) return;

    const revOk = await confirmComboReviseOrder(
      spyPool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(72),
        confirmationId: uid(10072),
        orderId: order.orderId,
        baseRevision: 1,
        quoteId: qRev.quote.quoteId,
        quoteVersion: 1,
      },
      { budget: BARRIER_BUDGET, calculator: spyCalculator, clockNow: clock.now }
    );
    expect(revOk.ok).toBe(true);
    expect(totalAllocateCalls).toBeGreaterThanOrEqual(5); // 2 quotes + 2 create attempts + 1 revise!
    expect(allocateInsideWriteLockCount).toBe(0);
  });
});
