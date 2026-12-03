/**
 * T023 & T024 [US3] Line-Level Allocation AC-10/AC-14, Zero Entitlement Before Purchase,
 * Immutable O-04/O-07 Purchased Handover & Overnight Single Claim (PostgreSQL 16).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  claimPurchasedOrderCombosOnce,
  confirmComboCreateOrder,
  createAuthoritativeComboQuote,
  deterministicOrderAllocationCalculator,
  executeComboPurchaseStartWithMethodBGuard,
  getPurchasedComboHandoverForOrder,
  settlePurchaseOperationOutcome,
  writeChainComboCatalog,
  writeCinemaComboAvailability,
  writeCinemaShiftAndLinks,
} from '../src/combos/index.ts';
import {
  B03_FIXTURE_IDS,
  createControllableClock,
  INITIAL_COMBO_X_COMPONENTS,
  seedComboScenarioFixtures,
  startIsolatedComboPostgres,
  type IsolatedComboPostgresContext,
} from './fixtures/booking-combos.ts';

function uid(n: number): string {
  return `01950f4b-0004-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

describe('T023/T024/T025 — Financial Allocation (AC-10/AC-14) & Immutable O-04/O-07 Purchased Handover', () => {
  let ctx: IsolatedComboPostgresContext;

  beforeAll(async () => {
    ctx = await startIsolatedComboPostgres('core_b03_t023');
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

  it('AC-10 & AC-14: matches exact proportional discount, rounding tie-break, ineligible 0đ line & end-to-end quote -> pending -> paid handover', async () => {
    const clock = createControllableClock('2026-12-03T06:00:00Z');

    // Pure AC-10 allocation check: 100,000đ ticket + 50,000đ combo, GIAM30K => 20,000 / 10,000 discount; 80,000 / 40,000 payable; total 120,000
    const quoteAc10 = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboY, quantity: 1 }],
        voucherCode: 'GIAM30K',
      },
      { clockNow: clock.now }
    );
    expect(quoteAc10.ok).toBe(true);
    if (!quoteAc10.ok) return;

    expect(quoteAc10.allocation.ticketLines[0]?.voucherDiscountVnd).toBe(20_000n);
    expect(quoteAc10.allocation.ticketLines[0]?.payableAmountVnd).toBe(80_000n);
    expect(quoteAc10.allocation.comboLines[0]?.voucherDiscountVnd).toBe(10_000n);
    expect(quoteAc10.allocation.comboLines[0]?.payableAmountVnd).toBe(40_000n);
    expect(quoteAc10.quote.totalPayableVnd).toBe('120000');

    // Confirm pending order: check pending view carries payableAmountVnd = 40000 & O-04 handover returns 0 entitlement!
    const createdAc10 = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(1),
        confirmationId: uid(30001),
        quoteId: quoteAc10.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(createdAc10.ok).toBe(true);
    if (!createdAc10.ok) return;

    expect(createdAc10.order.comboLines[0]?.payableAmountVnd).toBe('40000');
    const beforePurchase = await getPurchasedComboHandoverForOrder(
      ctx.pool,
      createdAc10.order.orderId
    );
    expect(beforePurchase).toEqual({ eligible: false, handover: null });

    // Start B-05 & Settle B-06 SUCCEEDED
    const started = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(2),
        orderId: createdAc10.order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clock.now }
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Even while PURCHASE_IN_PROGRESS before B-06 confirms -> 0 entitlement!
    expect(
      await getPurchasedComboHandoverForOrder(ctx.pool, createdAc10.order.orderId)
    ).toEqual({ eligible: false, handover: null });

    await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: started.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clock.now,
    });

    const paidHandover = await getPurchasedComboHandoverForOrder(
      ctx.pool,
      createdAc10.order.orderId
    );
    expect(paidHandover.eligible).toBe(true);
    expect(paidHandover.handover?.totalComboPaidVnd).toBe('40000');
    expect(paidHandover.handover?.lines[0]?.paidAmountVnd).toBe('40000');
    expect(paidHandover.handover?.lines[0]?.discountBreakdown).toEqual([
      {
        sourceKind: 'VOUCHER',
        sourceId: B03_FIXTURE_IDS.voucher30k,
        amountVnd: '10000',
      },
    ]);

    // AC-14: 100k + 100k + 100k eligible + 20k out-of-scope with 10,000đ discount => 3334 / 3333 / 3333 / 0; payable total 310,000
    const ac14 = deterministicOrderAllocationCalculator.allocate({
      ticketLines: [
        { lineId: 't1', seatIds: ['g1'], label: 'Ghế g1', baseAmountVnd: 100_000n, eligibleForVoucher: true },
        { lineId: 't2', seatIds: ['g2'], label: 'Ghế g2', baseAmountVnd: 100_000n, eligibleForVoucher: true },
      ],
      comboLines: [
        {
          lineId: 'c1',
          comboId: 'combo-eligible',
          comboVersion: 'v1',
          name: 'Combo A',
          components: INITIAL_COMBO_X_COMPONENTS,
          quantity: 1,
          unitPriceVnd: 100_000n,
          pickupWindow: createdAc10.order.pickupWindow!,
          fulfillmentMethod: 'COUNTER_PICKUP',
          baseAmountVnd: 100_000n,
          eligibleForVoucher: true,
        },
        {
          lineId: 'c2',
          comboId: 'combo-excluded',
          comboVersion: 'v1',
          name: 'Nước đóng chai ngoài phạm vi',
          components: [{ name: 'Nước suối', quantity: 1, unit: 'chai' }],
          quantity: 1,
          unitPriceVnd: 20_000n,
          pickupWindow: createdAc10.order.pickupWindow!,
          fulfillmentMethod: 'COUNTER_PICKUP',
          baseAmountVnd: 20_000n,
          eligibleForVoucher: false,
        },
      ],
      autoCampaign: null,
      voucher: {
        voucherId: B03_FIXTURE_IDS.voucher10k,
        code: 'GIAM10K',
        targetScope: 'ALL',
        discountKind: 'FIXED',
        discountValue: 10_000n,
        maxDiscountVnd: null,
      },
    });
    expect(ac14.ticketLines[0]?.voucherDiscountVnd).toBe(3_334n);
    expect(ac14.ticketLines[1]?.voucherDiscountVnd).toBe(3_333n);
    expect(ac14.comboLines[0]?.voucherDiscountVnd).toBe(3_333n);
    expect(ac14.comboLines[1]?.voucherDiscountVnd).toBe(0n);
    expect(ac14.totalPayableVnd).toBe(310_000n);
  });

  it('AC-09 & SC-04: ZERO (0đ) confirmed order & overnight next-day pickup remain immutable after catalog/shift mutations and allow single claim', async () => {
    const clock = createControllableClock('2026-12-03T16:35:00Z');
    const qZeroNight = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeANight,
        seatIds: ['g1'],
        combos: [{ comboId: B03_FIXTURE_IDS.comboX, quantity: 1 }],
        voucherCode: 'FREEALL',
      },
      { clockNow: clock.now }
    );
    expect(qZeroNight.ok).toBe(true);
    if (!qZeroNight.ok) return;

    const created = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(10),
        confirmationId: uid(30010),
        quoteId: qZeroNight.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.order.branch).toBe('ZERO');

    const startZero = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(11),
        orderId: created.order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clock.now }
    );
    expect(startZero.ok).toBe(true);
    if (!startZero.ok) return;
    expect(startZero.gatewayCalled).toBe(false);

    await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startZero.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clock.now,
    });

    // Mutate EVERYTHING post-purchase: disable chain combo, change price/components, disable at cinema, alter shift!
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboX,
      name: 'Tên Mới Đã Tắt',
      description: 'Mutated post purchase',
      components: [{ name: 'Item Khác Hẳn', quantity: 5, unit: 'phần' }],
      unitPriceVnd: 999_000n,
      fulfillmentMethod: 'DELIVERY',
      isChainActive: false,
      menuVersion: 'menu-mutated',
    });
    await writeCinemaComboAvailability(ctx.pool, {
      cinemaId: B03_FIXTURE_IDS.cinemaA,
      comboId: B03_FIXTURE_IDS.comboX,
      action: 'UPSERT',
      isAvailable: false,
      menuVersion: 'menu-mutated',
    });
    await writeCinemaShiftAndLinks(ctx.pool, {
      shifts: [
        {
          shiftId: B03_FIXTURE_IDS.shiftANight,
          cinemaId: B03_FIXTURE_IDS.cinemaA,
          businessDate: B03_FIXTURE_IDS.businessDate,
          timezone: B03_FIXTURE_IDS.timezone,
          opensAtUtc: '2026-12-03T18:00:00Z',
          closesAtUtc: '2026-12-03T20:00:00Z',
        },
      ],
    });

    // O-04/O-07 handover MUST remain completely immutable!
    const immutableHandover = await getPurchasedComboHandoverForOrder(
      ctx.pool,
      created.order.orderId
    );
    expect(immutableHandover.eligible).toBe(true);
    expect(immutableHandover.handover?.branch).toBe('ZERO');
    expect(immutableHandover.handover?.totalComboPaidVnd).toBe('0');
    expect(immutableHandover.handover?.lines[0]?.name).toBe('Combo X Bắp Lớn + 2 Nước');
    expect(immutableHandover.handover?.lines[0]?.components).toEqual(INITIAL_COMBO_X_COMPONENTS);
    expect(immutableHandover.handover?.pickupWindow.closesAtUtc).toBe('2026-12-04T02:00:00.000Z');

    // Out-of-window claim rejected (e.g., after overnight closesAtUtc 2026-12-04T02:30:00Z)
    const afterCloseClock = createControllableClock('2026-12-04T02:30:00Z');
    const expiredClaim = await claimPurchasedOrderCombosOnce(ctx.pool, {
      orderId: created.order.orderId,
      clockNow: afterCloseClock.now,
    });
    expect(expiredClaim.ok).toBe(false);
    expect(expiredClaim.reason).toBe('OUTSIDE_PICKUP_WINDOW');

    // Claim during overnight window on NEXT calendar day (2026-12-04T01:30:00Z) succeeds ONCE, rejects 2nd claim!
    const overnightValidClock = createControllableClock('2026-12-04T01:30:00Z');
    const firstClaim = await claimPurchasedOrderCombosOnce(ctx.pool, {
      orderId: created.order.orderId,
      clockNow: overnightValidClock.now,
    });
    expect(firstClaim.ok).toBe(true);
    expect(firstClaim.reason).toBe('CLAIMED_NOW');
    expect(firstClaim.handover?.claimStatus).toBe('CLAIMED');

    const secondClaim = await claimPurchasedOrderCombosOnce(ctx.pool, {
      orderId: created.order.orderId,
      clockNow: overnightValidClock.now,
    });
    expect(secondClaim.ok).toBe(false);
    expect(secondClaim.reason).toBe('ALREADY_CLAIMED');
  });

  it('PR-37-R10 AC-14 full E2E PostgreSQL flow (quote -> confirm -> start -> settle -> handover) without hardcoded eligibility bypass & rejects eligibility drift', async () => {
    const clock = createControllableClock('2026-12-03T08:00:00Z');
    // Seed exact AC-14 pricing: seats g1, g2 @ 100k each; comboX @ 100k (eligible); comboY @ 20k (ineligible); FIXED 10k ALL voucher
    await ctx.pool.query(
      `UPDATE "booking_ticket_pricing_rules"
       SET "price_vnd" = 100000
       WHERE "showtime_id" = $1 AND "pricing_version" = 'pv-1' AND "seat_type" = 'standard'`,
      [B03_FIXTURE_IDS.showtimeADay]
    );
    await writeChainComboCatalog(ctx.pool, {
      comboId: B03_FIXTURE_IDS.comboY,
      name: 'Combo Y Không Giảm Voucher',
      description: 'Ineligible line for AC-14 E2E test',
      components: [{ name: 'Nước suối', quantity: 1, unit: 'chai' }],
      unitPriceVnd: 20_000n,
      fulfillmentMethod: 'COUNTER_PICKUP',
      isChainActive: true,
      menuVersion: 'menu-ac14-e2e',
    });
    await ctx.pool.query(
      `INSERT INTO "booking_vouchers" (
         "voucher_id", "code", "discount_kind", "discount_value", "max_discount_vnd",
         "target_scope", "total_quota", "used_count", "reserved_count", "status",
         "valid_from_utc", "valid_until_utc"
       ) VALUES (
         'voucher-ac14-all', 'AC14VOUCH', 'FIXED', 10000, NULL,
         'ALL', 10, 0, 0, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z'
       ) ON CONFLICT ("voucher_id") DO NOTHING`
    );

    const quoteRes = await createAuthoritativeComboQuote(
      ctx.pool,
      {
        kind: 'CREATE',
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        showtimeId: B03_FIXTURE_IDS.showtimeADay,
        seatIds: ['g1', 'g2'],
        combos: [
          { comboId: B03_FIXTURE_IDS.comboX, quantity: 1 },
          { comboId: B03_FIXTURE_IDS.comboY, quantity: 1 },
        ],
        voucherCode: 'AC14VOUCH',
        comboLineEligibility: {
          [`combo-${B03_FIXTURE_IDS.comboY}`]: false,
        },
      },
      { clockNow: clock.now }
    );
    expect(quoteRes.ok).toBe(true);
    if (!quoteRes.ok) return;

    expect(quoteRes.allocation.ticketLines.map((t) => Number(t.voucherDiscountVnd))).toEqual([
      3334, 3333,
    ]);
    expect(quoteRes.allocation.comboLines.map((c) => Number(c.voucherDiscountVnd))).toEqual([
      3333, 0,
    ]);
    expect(quoteRes.quote.totalPayableVnd).toBe('310000');

    // If eligibilityResolver flips combo-y -> true before confirm, confirm MUST reject 409 QUOTE_STALE!
    const rejectedFlip = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(40),
        confirmationId: uid(40040),
        quoteId: quoteRes.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      {
        clockNow: clock.now,
        eligibilityResolver: async () => ({
          comboLineEligibility: { [`combo-${B03_FIXTURE_IDS.comboY}`]: true },
        }),
      }
    );
    expect(rejectedFlip.ok).toBe(false);
    if (!rejectedFlip.ok) {
      expect(rejectedFlip.code).toBe('QUOTE_STALE');
    }

    // Real full E2E confirm (WITHOUT any eligibility override or manual allocation bypass!)
    const confirmed = await confirmComboCreateOrder(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(41),
        confirmationId: uid(40041),
        quoteId: quoteRes.quote.quoteId,
        quoteVersion: 1,
        admissionPolicyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
      { clockNow: clock.now }
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.order.totalPayableVnd).toBe('310000');

    const startRes = await executeComboPurchaseStartWithMethodBGuard(
      ctx.pool,
      {
        subjectUserId: B03_FIXTURE_IDS.subjectMain,
        operationId: uid(42),
        orderId: confirmed.order.orderId,
        expectedRevision: 1,
        expectedPurchaseGeneration: 1,
      },
      { clockNow: clock.now }
    );
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;

    const settled = await settlePurchaseOperationOutcome(ctx.pool, {
      purchaseOpId: startRes.purchaseOpId,
      result: 'SUCCEEDED',
      clockNow: clock.now,
    });
    expect(settled).toEqual({
      settled: true,
      newPurchaseGeneration: 1,
      paymentOutcome: 'SUCCEEDED',
      fulfillmentOutcome: 'FULFILLED',
      requiresBr06Reconciliation: false,
    });

    const handover = await getPurchasedComboHandoverForOrder(ctx.pool, confirmed.order.orderId);
    expect(handover.eligible).toBe(true);
    expect(handover.handover?.totalComboPaidVnd).toBe('116667');
    const paidByCombo = new Map(
      handover.handover?.lines.map((l) => [l.comboId, Number(l.paidAmountVnd)])
    );
    expect(paidByCombo.get(B03_FIXTURE_IDS.comboX)).toBe(96_667);
    expect(paidByCombo.get(B03_FIXTURE_IDS.comboY)).toBe(20_000);
  });
});
