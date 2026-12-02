/**
 * B-03 Add Order Combos — Quote Service, Intent Validation & Shared Order Allocation (T012).
 *
 * Implements:
 * - Deterministic `OrderAllocationCalculator` matching BR-20 & B-01 R5 proportional integer rounding
 *   (covers AC-10: 20,000/10,000 -> 80,000/40,000 = 120,000; AC-14: 3,334/3,333/3,333/0 = 310,000;
 *   0đ branch, non-negative bounds, and 0 allocation for ineligible lines).
 * - Non-locking consistent read quote generation (`CREATE` & `REVISE`) inserting into `booking_quotes`
 *   with `REVISE.expiresAt <= original holdExpiresAt` and 0 side effects on seats/holds/vouchers.
 */

import crypto from 'node:crypto';
import type pg from 'pg';
import {
  COMBO_INT8_MAX_BIGINT,
  ComboCreateQuoteInputSchema,
  ComboReviseQuoteInputSchema,
  validateComboSelectionIntent,
  type ComboDiscountBreakdownItem,
  type ComboLineChangeDetail,
  type ComboQuoteLineAllocation,
  type ComboQuoteView,
  type ComboSelectionItem,
  type ComboServiceShift,
} from '../../../../packages/contracts/src/booking/combo.ts';
import type { StoredComboComponent } from './combo.schema.ts';
import {
  buildComboOfferVersionToken,
  readComboSourceRecordsByIds,
  readShowtimeAndShiftContext,
} from './combo-offers.ts';

export interface AllocatableTicketLineInput {
  readonly lineId: string;
  readonly seatIds: readonly string[];
  readonly label: string;
  readonly baseAmountVnd: bigint;
  readonly eligibleForVoucher?: boolean;
}

export interface AllocatableComboLineInput {
  readonly lineId: string;
  readonly comboId: string;
  readonly comboVersion: string;
  readonly name: string;
  readonly components: readonly StoredComboComponent[];
  readonly quantity: number;
  readonly unitPriceVnd: bigint;
  readonly pickupWindow: ComboServiceShift;
  readonly fulfillmentMethod: string;
  readonly baseAmountVnd: bigint;
  readonly eligibleForVoucher?: boolean;
}

export interface AutoDiscountCampaignRule {
  readonly campaignId: string;
  readonly targetKind: 'ALL' | 'TICKET' | 'COMBO';
  readonly amountVnd: bigint;
}

export interface VoucherDiscountSpec {
  readonly voucherId: string;
  readonly code: string;
  readonly targetScope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
  readonly discountKind: 'FIXED' | 'PERCENT';
  readonly discountValue: bigint;
  readonly maxDiscountVnd: bigint | null;
}

export interface OrderAllocationCalculatorInput {
  readonly ticketLines: readonly AllocatableTicketLineInput[];
  readonly comboLines: readonly AllocatableComboLineInput[];
  readonly autoCampaign: AutoDiscountCampaignRule | null;
  readonly voucher: VoucherDiscountSpec | null;
}

export interface AllocatedTicketLineResult {
  readonly lineId: string;
  readonly seatIds: readonly string[];
  readonly label: string;
  readonly baseAmountVnd: bigint;
  readonly autoDiscountVnd: bigint;
  readonly autoDiscountCampaignId: string | null;
  readonly voucherDiscountVnd: bigint;
  readonly payableAmountVnd: bigint;
  readonly discountBreakdown: readonly ComboDiscountBreakdownItem[];
  readonly eligibleForVoucher: boolean;
}

export interface AllocatedComboLineResult {
  readonly lineId: string;
  readonly comboId: string;
  readonly comboVersion: string;
  readonly name: string;
  readonly components: readonly StoredComboComponent[];
  readonly quantity: number;
  readonly unitPriceVnd: bigint;
  readonly pickupWindow: ComboServiceShift;
  readonly fulfillmentMethod: string;
  readonly baseAmountVnd: bigint;
  readonly autoDiscountVnd: bigint;
  readonly autoDiscountCampaignId: string | null;
  readonly voucherDiscountVnd: bigint;
  readonly payableAmountVnd: bigint;
  readonly discountBreakdown: readonly ComboDiscountBreakdownItem[];
  readonly eligibleForVoucher: boolean;
}

export interface OrderAllocationResult {
  readonly ticketLines: readonly AllocatedTicketLineResult[];
  readonly comboLines: readonly AllocatedComboLineResult[];
  readonly totalBaseVnd: bigint;
  readonly totalAutoDiscountVnd: bigint;
  readonly totalVoucherDiscountVnd: bigint;
  readonly totalPayableVnd: bigint;
}

export interface OrderAllocationCalculator {
  allocate(input: OrderAllocationCalculatorInput): OrderAllocationResult;
}

/** Distributes integer `discountPool` across `bases` proportionally with largest-remainder + earliest index tie-break. */
export function distributeProportionalFloorWithLargestRemainder(
  bases: readonly bigint[],
  discountPool: bigint
): bigint[] {
  const allocations = bases.map(() => 0n);
  if (discountPool <= 0n || bases.length === 0) {
    return allocations;
  }

  let totalBase = 0n;
  for (const b of bases) {
    if (b < 0n) {
      throw new Error('Base amount cannot be negative during discount allocation.');
    }
    totalBase += b;
  }
  if (totalBase === 0n) {
    return allocations;
  }

  const cappedPool = discountPool > totalBase ? totalBase : discountPool;
  let distributed = 0n;
  const remainders: Array<{ readonly index: number; readonly numeratorRem: bigint }> = [];

  for (let i = 0; i < bases.length; i += 1) {
    const base = bases[i]!;
    const product = cappedPool * base;
    const floorShare = product / totalBase;
    const rem = product % totalBase;
    allocations[i] = floorShare;
    distributed += floorShare;
    remainders.push({ index: i, numeratorRem: rem });
  }

  let leftover = cappedPool - distributed;
  remainders.sort((a, b) => {
    if (a.numeratorRem !== b.numeratorRem) {
      return a.numeratorRem > b.numeratorRem ? -1 : 1;
    }
    return a.index - b.index;
  });

  for (const entry of remainders) {
    if (leftover <= 0n) {
      break;
    }
    const headroom = bases[entry.index]! - allocations[entry.index]!;
    if (headroom > 0n) {
      allocations[entry.index] = allocations[entry.index]! + 1n;
      leftover -= 1n;
    }
  }

  return allocations;
}

/** Default deterministic allocator satisfying BR-20 and B-01 R5 proportional tie-break rules. */
export const deterministicOrderAllocationCalculator: OrderAllocationCalculator = {
  allocate(input: OrderAllocationCalculatorInput): OrderAllocationResult {
    const unified = [
      ...input.ticketLines.map((t, idx) => ({
        kind: 'TICKET' as const,
        orderIndex: idx,
        eligibleForVoucher: t.eligibleForVoucher !== false,
        baseAmountVnd: t.baseAmountVnd,
        ticket: t,
        combo: null,
      })),
      ...input.comboLines.map((c, idx) => ({
        kind: 'COMBO' as const,
        orderIndex: input.ticketLines.length + idx,
        eligibleForVoucher: c.eligibleForVoucher !== false,
        baseAmountVnd: c.baseAmountVnd,
        ticket: null,
        combo: c,
      })),
    ];

    let sumAllBases = 0n;
    for (const item of unified) {
      sumAllBases += item.baseAmountVnd;
      if (sumAllBases > COMBO_INT8_MAX_BIGINT) {
        throw new Error('Order base VND total overflows signed int8 storage bound.');
      }
    }

    // Step 1: Auto campaign discount allocation
    const autoDiscounts = unified.map(() => 0n);
    if (input.autoCampaign && input.autoCampaign.amountVnd > 0n) {
      const eligibleIndices: number[] = [];
      const eligibleBases: bigint[] = [];
      for (let i = 0; i < unified.length; i += 1) {
        const line = unified[i]!;
        const targetMatches =
          input.autoCampaign.targetKind === 'ALL' ||
          input.autoCampaign.targetKind === line.kind;
        if (targetMatches && line.baseAmountVnd > 0n) {
          eligibleIndices.push(i);
          eligibleBases.push(line.baseAmountVnd);
        }
      }
      const distributedAuto = distributeProportionalFloorWithLargestRemainder(
        eligibleBases,
        input.autoCampaign.amountVnd
      );
      for (let j = 0; j < eligibleIndices.length; j += 1) {
        autoDiscounts[eligibleIndices[j]!] = distributedAuto[j]!;
      }
    }

    // Step 2: Voucher discount allocation on net after-auto eligible bases
    const voucherDiscounts = unified.map(() => 0n);
    if (input.voucher) {
      const vEligibleIndices: number[] = [];
      const vEligibleBases: bigint[] = [];
      let sumEligibleNet = 0n;

      for (let i = 0; i < unified.length; i += 1) {
        const line = unified[i]!;
        const net = line.baseAmountVnd - autoDiscounts[i]!;
        const scopeOk =
          line.eligibleForVoucher &&
          (input.voucher.targetScope === 'ALL' ||
            (input.voucher.targetScope === 'TICKET' && line.kind === 'TICKET') ||
            (input.voucher.targetScope === 'COMBO_ELIGIBLE' &&
              (line.kind === 'COMBO' || line.eligibleForVoucher)));
        if (scopeOk && net > 0n) {
          vEligibleIndices.push(i);
          vEligibleBases.push(net);
          sumEligibleNet += net;
        }
      }

      if (sumEligibleNet > 0n) {
        let desiredDiscount =
          input.voucher.discountKind === 'PERCENT'
            ? (sumEligibleNet * input.voucher.discountValue) / 100n
            : input.voucher.discountValue;
        if (
          input.voucher.maxDiscountVnd !== null &&
          desiredDiscount > input.voucher.maxDiscountVnd
        ) {
          desiredDiscount = input.voucher.maxDiscountVnd;
        }
        if (desiredDiscount > sumEligibleNet) {
          desiredDiscount = sumEligibleNet;
        }

        const distributedVoucher = distributeProportionalFloorWithLargestRemainder(
          vEligibleBases,
          desiredDiscount
        );
        for (let j = 0; j < vEligibleIndices.length; j += 1) {
          voucherDiscounts[vEligibleIndices[j]!] = distributedVoucher[j]!;
        }
      }
    }

    const ticketResults: AllocatedTicketLineResult[] = [];
    const comboResults: AllocatedComboLineResult[] = [];
    let totalAuto = 0n;
    let totalVoucher = 0n;
    let totalPayable = 0n;

    for (let i = 0; i < unified.length; i += 1) {
      const item = unified[i]!;
      const autoAmt = autoDiscounts[i]!;
      const voucherAmt = voucherDiscounts[i]!;
      const payable = item.baseAmountVnd - autoAmt - voucherAmt;
      if (payable < 0n) {
        throw new Error(`Negative payable amount computed on line ${item.ticket?.lineId ?? item.combo?.lineId}.`);
      }

      totalAuto += autoAmt;
      totalVoucher += voucherAmt;
      totalPayable += payable;

      const breakdown: ComboDiscountBreakdownItem[] = [];
      if (autoAmt > 0n && input.autoCampaign) {
        breakdown.push({
          sourceKind: 'AUTO_CAMPAIGN',
          sourceId: input.autoCampaign.campaignId,
          amountVnd: autoAmt.toString(),
        });
      }
      if (voucherAmt > 0n && input.voucher) {
        breakdown.push({
          sourceKind: 'VOUCHER',
          sourceId: input.voucher.voucherId,
          amountVnd: voucherAmt.toString(),
        });
      }

      if (item.kind === 'TICKET' && item.ticket) {
        ticketResults.push({
          lineId: item.ticket.lineId,
          seatIds: item.ticket.seatIds,
          label: item.ticket.label,
          baseAmountVnd: item.baseAmountVnd,
          autoDiscountVnd: autoAmt,
          autoDiscountCampaignId: autoAmt > 0n && input.autoCampaign ? input.autoCampaign.campaignId : null,
          voucherDiscountVnd: voucherAmt,
          payableAmountVnd: payable,
          discountBreakdown: breakdown,
          eligibleForVoucher: item.eligibleForVoucher,
        });
      } else if (item.kind === 'COMBO' && item.combo) {
        comboResults.push({
          lineId: item.combo.lineId,
          comboId: item.combo.comboId,
          comboVersion: item.combo.comboVersion,
          name: item.combo.name,
          components: item.combo.components,
          quantity: item.combo.quantity,
          unitPriceVnd: item.combo.unitPriceVnd,
          pickupWindow: item.combo.pickupWindow,
          fulfillmentMethod: item.combo.fulfillmentMethod,
          baseAmountVnd: item.baseAmountVnd,
          autoDiscountVnd: autoAmt,
          autoDiscountCampaignId: autoAmt > 0n && input.autoCampaign ? input.autoCampaign.campaignId : null,
          voucherDiscountVnd: voucherAmt,
          payableAmountVnd: payable,
          discountBreakdown: breakdown,
          eligibleForVoucher: item.eligibleForVoucher,
        });
      }
    }

    return {
      ticketLines: ticketResults,
      comboLines: comboResults,
      totalBaseVnd: sumAllBases,
      totalAutoDiscountVnd: totalAuto,
      totalVoucherDiscountVnd: totalVoucher,
      totalPayableVnd: totalPayable,
    };
  },
};

export interface QuoteComboFailure {
  readonly ok: false;
  readonly httpStatus: 400 | 404 | 409 | 503;
  readonly code:
    | 'INVALID_INPUT'
    | 'SHOWTIME_NOT_FOUND'
    | 'ORDER_NOT_FOUND'
    | 'SHOWTIME_NOT_BOOKABLE'
    | 'HOLD_EXPIRED'
    | 'ORDER_REVISION_CHANGED'
    | 'COMBO_UNAVAILABLE'
    | 'VOUCHER_UNAVAILABLE'
    | 'BOOKING_TEMPORARILY_UNAVAILABLE';
  readonly message: string;
  readonly lineChanges: readonly ComboLineChangeDetail[];
}

export interface QuoteComboSuccess {
  readonly ok: true;
  readonly quote: ComboQuoteView;
  readonly allocation: OrderAllocationResult;
}

export type QuoteComboOutcome = QuoteComboSuccess | QuoteComboFailure;

/** Canonical UTF-8 ascending sort of selection items before hashing & persisting. */
export function canonicalizeComboSelectionItems(
  items: readonly ComboSelectionItem[]
): ComboSelectionItem[] {
  return [...items].sort((a, b) =>
    Buffer.compare(Buffer.from(a.comboId, 'utf8'), Buffer.from(b.comboId, 'utf8'))
  );
}

/** Computes canonical SHA-256 digest binding seats, combos, components, pickupWindow, price, and voucher. */
export function computeComboQuoteCanonicalDigest(payload: {
  readonly kind: 'CREATE' | 'REVISE';
  readonly showtimeId: string;
  readonly cinemaId: string;
  readonly orderId: string | null;
  readonly baseRevision: number | null;
  readonly seatIds: readonly string[];
  readonly ticketLines: readonly AllocatedTicketLineResult[];
  readonly comboLines: readonly AllocatedComboLineResult[];
  readonly voucherId: string | null;
  readonly totalPayableVnd: bigint;
}): string {
  const canonicalPayload = {
    kind: payload.kind,
    showtimeId: payload.showtimeId,
    cinemaId: payload.cinemaId,
    orderId: payload.orderId,
    baseRevision: payload.baseRevision,
    seatIds: [...payload.seatIds].sort(),
    ticketLines: payload.ticketLines.map((t) => ({
      lineId: t.lineId,
      base: t.baseAmountVnd.toString(),
      auto: t.autoDiscountVnd.toString(),
      voucher: t.voucherDiscountVnd.toString(),
      payable: t.payableAmountVnd.toString(),
    })),
    comboLines: payload.comboLines.map((c) => ({
      comboId: c.comboId,
      version: c.comboVersion,
      name: c.name,
      components: c.components,
      quantity: c.quantity,
      unitPrice: c.unitPriceVnd.toString(),
      pickupWindow: c.pickupWindow,
      fulfillmentMethod: c.fulfillmentMethod,
      base: c.baseAmountVnd.toString(),
      auto: c.autoDiscountVnd.toString(),
      voucher: c.voucherDiscountVnd.toString(),
      payable: c.payableAmountVnd.toString(),
    })),
    voucherId: payload.voucherId,
    totalPayableVnd: payload.totalPayableVnd.toString(),
  };
  return `sha256:${crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex')}`;
}

export interface CreateOrReviseComboQuoteDeps {
  readonly calculator?: OrderAllocationCalculator;
  readonly autoCampaign?: AutoDiscountCampaignRule | null;
  readonly clockNow?: () => Date;
  readonly quoteTtlSeconds?: number;
  readonly simulateSourceReadFailure?: () => Promise<void>;
}

function buildQuoteLineAllocationDto(c: AllocatedComboLineResult): ComboQuoteLineAllocation {
  return {
    lineId: c.lineId,
    lineKind: 'COMBO',
    comboId: c.comboId,
    comboVersion: c.comboVersion,
    name: c.name,
    components: [...c.components],
    quantity: c.quantity,
    unitPriceVnd: c.unitPriceVnd.toString(),
    pickupWindow: c.pickupWindow,
    fulfillmentMethod: c.fulfillmentMethod,
    baseAmountVnd: c.baseAmountVnd.toString(),
    autoDiscountVnd: c.autoDiscountVnd.toString(),
    autoDiscountCampaignId: c.autoDiscountCampaignId,
    voucherDiscountVnd: c.voucherDiscountVnd.toString(),
    discountBreakdown: [...c.discountBreakdown],
    payableAmountVnd: c.payableAmountVnd.toString(),
  };
}

/**
 * Creates a CREATE or REVISE order quote under consistent read snapshot (0 write locks held).
 * Returns quote priced & allocated strictly by Cinema Core.
 */
export async function createAuthoritativeComboQuote(
  pool: pg.Pool,
  params:
    | {
        readonly kind: 'CREATE';
        readonly subjectUserId: string;
        readonly showtimeId: string;
        readonly seatIds: readonly string[];
        readonly combos: readonly ComboSelectionItem[];
        readonly voucherCode?: string;
        readonly ticketLineEligibility?: Readonly<Record<string, boolean>>;
        readonly comboLineEligibility?: Readonly<Record<string, boolean>>;
      }
    | {
        readonly kind: 'REVISE';
        readonly subjectUserId: string;
        readonly orderId: string;
        readonly baseRevision: number;
        readonly combos: readonly ComboSelectionItem[];
        readonly voucherAction: 'KEEP' | 'APPLY' | 'REMOVE';
        readonly voucherCode?: string;
        readonly ticketLineEligibility?: Readonly<Record<string, boolean>>;
        readonly comboLineEligibility?: Readonly<Record<string, boolean>>;
      },
  deps: CreateOrReviseComboQuoteDeps = {}
): Promise<QuoteComboOutcome> {
  // 1. Validate raw client intent shape & domain bounds
  if (params.kind === 'CREATE') {
    const wireCheck = ComboCreateQuoteInputSchema.safeParse({
      seatIds: params.seatIds,
      combos: params.combos,
      voucherCode: params.voucherCode,
    });
    if (!wireCheck.success) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        message: 'Dữ liệu lựa chọn ghế hoặc combo không hợp lệ.',
        lineChanges: [],
      };
    }
  } else {
    const wireCheck = ComboReviseQuoteInputSchema.safeParse({
      baseRevision: params.baseRevision,
      combos: params.combos,
      voucherAction: params.voucherAction,
      voucherCode: params.voucherCode,
    });
    if (!wireCheck.success) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        message: 'Dữ liệu báo giá sửa đơn không hợp lệ.',
        lineChanges: [],
      };
    }
  }

  const intentCheck = validateComboSelectionIntent(params.combos);
  if (!intentCheck.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'INVALID_INPUT',
      message: intentCheck.message,
      lineChanges: [],
    };
  }

  const calculator = deps.calculator ?? deterministicOrderAllocationCalculator;
  const canonicalCombos = canonicalizeComboSelectionItems(params.combos);
  const client = await pool.connect();

  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const dbClockRes = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
    const nowDate = deps.clockNow ? deps.clockNow() : dbClockRes.rows[0]!.db_now;

    let showtimeId: string;
    let resolvedOrderId: string | null = null;
    let resolvedHoldId: string | null = null;
    let resolvedBaseRevision: number | null = null;
    let holdExpiresAtDate: Date | null = null;
    let resolvedSeatIds: string[];
    let requestedVoucherCode: string | null = null;

    if (params.kind === 'CREATE') {
      showtimeId = params.showtimeId;
      resolvedSeatIds = [...params.seatIds].sort();
      requestedVoucherCode = params.voucherCode ?? null;
    } else {
      const orderRes = await client.query<{
        order_id: string;
        subject_user_id: string;
        showtime_id: string;
        hold_id: string;
        current_revision: number;
        order_status: string;
        hold_expires_at: Date;
        hold_status: string;
      }>(
        `SELECT o."order_id", o."subject_user_id", o."showtime_id", o."hold_id",
                o."current_revision", o."order_status",
                h."expires_at" AS "hold_expires_at", h."status" AS "hold_status"
         FROM "booking_orders" o
         INNER JOIN "booking_seat_holds" h ON h."hold_id" = o."hold_id"
         WHERE o."order_id" = $1`,
        [params.orderId]
      );
      if (orderRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Không tìm thấy đơn đặt vé.',
          lineChanges: [],
        };
      }
      const order = orderRes.rows[0]!;
      if (order.subject_user_id !== params.subjectUserId) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Không tìm thấy đơn đặt vé thuộc chủ thể hiện tại.',
          lineChanges: [],
        };
      }
      if (order.current_revision !== params.baseRevision) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'ORDER_REVISION_CHANGED',
          message: 'Phiên bản đơn đã thay đổi, vui lòng tải lại đơn.',
          lineChanges: [],
        };
      }
      if (order.hold_status !== 'ACTIVE' || order.hold_expires_at.getTime() <= nowDate.getTime()) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'HOLD_EXPIRED',
          message: 'Thời hạn giữ ghế đã hết.',
          lineChanges: [],
        };
      }

      const seatRows = await client.query<{ seat_id: string }>(
        `SELECT "seat_id" FROM "booking_showtime_seat_allocations"
         WHERE "hold_id" = $1 ORDER BY "seat_id" ASC`,
        [order.hold_id]
      );
      resolvedSeatIds = seatRows.rows.map((r) => r.seat_id);
      if (resolvedSeatIds.length === 0) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'HOLD_EXPIRED',
          message: 'Không còn ghế giữ hợp lệ cho đơn này.',
          lineChanges: [],
        };
      }

      showtimeId = order.showtime_id;
      resolvedOrderId = order.order_id;
      resolvedHoldId = order.hold_id;
      resolvedBaseRevision = order.current_revision;
      holdExpiresAtDate = order.hold_expires_at;

      if (params.voucherAction === 'APPLY') {
        requestedVoucherCode = params.voucherCode ?? null;
      } else if (params.voucherAction === 'KEEP') {
        const vRes = await client.query<{ code: string }>(
          `SELECT v."code"
           FROM "booking_order_voucher_reservations" r
           INNER JOIN "booking_vouchers" v ON v."voucher_id" = r."voucher_id"
           WHERE r."order_id" = $1 AND r."status" IN ('RESERVED', 'HANDED_OFF')`,
          [order.order_id]
        );
        requestedVoucherCode = vRes.rows[0]?.code ?? null;
      } else {
        requestedVoucherCode = null;
      }
    }

    // 2. Read authoritative showtime & shift
    if (deps.simulateSourceReadFailure) {
      await deps.simulateSourceReadFailure();
    }
    const showtime = await readShowtimeAndShiftContext(client, showtimeId);
    if (!showtime) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        httpStatus: 404,
        code: 'SHOWTIME_NOT_FOUND',
        message: 'Không tìm thấy suất chiếu.',
        lineChanges: [],
      };
    }
    if (
      showtime.saleStatus !== 'ACTIVE' ||
      nowDate.getTime() >= Date.parse(showtime.saleCutoffAtUtc)
    ) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        httpStatus: 409,
        code: 'SHOWTIME_NOT_BOOKABLE',
        message: 'Suất chiếu không còn mở bán hoặc đã quá ngưỡng T-5.',
        lineChanges: [],
      };
    }

    // 3. Look up authoritative seat prices
    const ticketRes = await client.query<{
      seat_id: string;
      seat_type: string;
      price_vnd: string;
    }>(
      `SELECT ls."seat_id", ls."seat_type", tpr."price_vnd"::text AS "price_vnd"
       FROM "booking_showtimes" st
       INNER JOIN "booking_layout_seats" ls
         ON ls."layout_id" = st."layout_id"
        AND ls."seat_id" = ANY($2::text[])
       INNER JOIN "booking_ticket_pricing_rules" tpr
         ON tpr."showtime_id" = st."showtime_id"
        AND tpr."pricing_version" = st."pricing_version"
        AND tpr."seat_type" = ls."seat_type"
       WHERE st."showtime_id" = $1
       ORDER BY ls."seat_id" ASC`,
      [showtimeId, resolvedSeatIds]
    );
    if (ticketRes.rows.length !== resolvedSeatIds.length) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        message: 'Một hoặc nhiều ghế không thuộc suất chiếu này.',
        lineChanges: [],
      };
    }

    const ticketLines: AllocatableTicketLineInput[] = ticketRes.rows.map((row) => {
      const lineId = `ticket-${row.seat_id}`;
      return {
        lineId,
        seatIds: [row.seat_id],
        label: `Ghế ${row.seat_id} (${row.seat_type})`,
        baseAmountVnd: BigInt(row.price_vnd),
        eligibleForVoucher: params.ticketLineEligibility?.[lineId] ?? true,
      };
    });

    // 4. Validate requested combos against live catalog, cinema offering, and single shift
    const comboAllocInputs: AllocatableComboLineInput[] = [];
    if (canonicalCombos.length > 0) {
      if (!showtime.pickupWindow || !showtime.shiftRevision || !showtime.showtimeShiftRevision) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'COMBO_UNAVAILABLE',
          message: 'Suất chiếu chưa có ca nhận combo hợp lệ.',
          lineChanges: canonicalCombos.map((c) => ({
            comboId: c.comboId,
            reasonCodes: ['PICKUP_WINDOW_UNAVAILABLE'],
            currentName: null,
            currentUnitPriceVnd: null,
            currentPickupWindow: null,
          })),
        };
      }

      const sourceMap = await readComboSourceRecordsByIds(
        client,
        showtime.cinemaId,
        canonicalCombos.map((c) => c.comboId)
      );

      const lineChanges: ComboLineChangeDetail[] = [];
      for (const item of canonicalCombos) {
        const src = sourceMap.get(item.comboId);
        if (!src) {
          lineChanges.push({
            comboId: item.comboId,
            reasonCodes: ['CATALOG_INACTIVE'],
            currentName: null,
            currentUnitPriceVnd: null,
            currentPickupWindow: showtime.pickupWindow,
          });
          continue;
        }
        if (!src.isChainActive) {
          lineChanges.push({
            comboId: item.comboId,
            reasonCodes: ['CATALOG_INACTIVE'],
            currentName: src.name,
            currentUnitPriceVnd: null,
            currentPickupWindow: showtime.pickupWindow,
          });
          continue;
        }
        if (!src.cinemaRowExists || !src.isCinemaAvailable || !src.cinemaComboSourceRevision) {
          lineChanges.push({
            comboId: item.comboId,
            reasonCodes: ['CINEMA_UNAVAILABLE'],
            currentName: src.name,
            currentUnitPriceVnd: null,
            currentPickupWindow: showtime.pickupWindow,
          });
          continue;
        }

        const qtyBig = BigInt(item.quantity);
        const lineBase = src.unitPriceVnd * qtyBig;
        if (lineBase > COMBO_INT8_MAX_BIGINT) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            httpStatus: 400,
            code: 'INVALID_INPUT',
            message: `Tổng tiền combo ${item.comboId} vượt quá miền lưu trữ VND.`,
            lineChanges: [],
          };
        }

        const lineId = `combo-${item.comboId}`;
        comboAllocInputs.push({
          lineId,
          comboId: item.comboId,
          comboVersion: buildComboOfferVersionToken(
            src.comboSourceRevision,
            src.cinemaComboSourceRevision,
            showtime.shiftRevision,
            showtime.showtimeShiftRevision
          ),
          name: src.name,
          components: src.components,
          quantity: item.quantity,
          unitPriceVnd: src.unitPriceVnd,
          pickupWindow: showtime.pickupWindow,
          fulfillmentMethod: src.fulfillmentMethod,
          baseAmountVnd: lineBase,
          eligibleForVoucher: params.comboLineEligibility?.[lineId] ?? true,
        });
      }

      if (lineChanges.length > 0) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'COMBO_UNAVAILABLE',
          message: 'Một hoặc nhiều combo không còn khả dụng tại rạp hoặc chuỗi.',
          lineChanges,
        };
      }
    }

    // 5. Read voucher if requested
    let voucherSpec: VoucherDiscountSpec | null = null;
    if (requestedVoucherCode) {
      const vRes = await client.query<{
        voucher_id: string;
        code: string;
        target_scope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
        discount_kind: 'FIXED' | 'PERCENT';
        discount_value: string;
        max_discount_vnd: string | null;
        total_quota: number;
        used_count: number;
        reserved_count: number;
        status: string;
        valid_from_utc: Date;
        valid_until_utc: Date;
      }>(
        `SELECT * FROM "booking_vouchers" WHERE "code" = $1`,
        [requestedVoucherCode]
      );
      if (vRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'VOUCHER_UNAVAILABLE',
          message: 'Mã ưu đãi không tồn tại hoặc không còn hiệu lực.',
          lineChanges: [],
        };
      }
      const v = vRes.rows[0]!;
      if (
        v.status !== 'ACTIVE' ||
        nowDate.getTime() < v.valid_from_utc.getTime() ||
        nowDate.getTime() > v.valid_until_utc.getTime()
      ) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          httpStatus: 409,
          code: 'VOUCHER_UNAVAILABLE',
          message: 'Mã ưu đãi đã hết hạn hoặc không còn hiệu lực.',
          lineChanges: [],
        };
      }
      voucherSpec = {
        voucherId: v.voucher_id,
        code: v.code,
        targetScope: v.target_scope,
        discountKind: v.discount_kind,
        discountValue: BigInt(v.discount_value),
        maxDiscountVnd: v.max_discount_vnd !== null ? BigInt(v.max_discount_vnd) : null,
      };
    }

    // 6. Compute deterministic allocation outside any write lock
    const allocation = calculator.allocate({
      ticketLines,
      comboLines: comboAllocInputs,
      autoCampaign: deps.autoCampaign ?? null,
      voucher: voucherSpec,
    });

    const quoteTtlMs = Math.min(600, Math.max(1, deps.quoteTtlSeconds ?? 600)) * 1_000;
    const rawExpiresMs = nowDate.getTime() + quoteTtlMs;
    const expiresMs =
      holdExpiresAtDate !== null
        ? Math.min(rawExpiresMs, holdExpiresAtDate.getTime())
        : rawExpiresMs;
    const expiresAtIso = new Date(expiresMs).toISOString();

    const quoteId = `quote-${crypto.randomUUID()}`;
    const canonicalDigest = computeComboQuoteCanonicalDigest({
      kind: params.kind,
      showtimeId,
      cinemaId: showtime.cinemaId,
      orderId: resolvedOrderId,
      baseRevision: resolvedBaseRevision,
      seatIds: resolvedSeatIds,
      ticketLines: allocation.ticketLines,
      comboLines: allocation.comboLines,
      voucherId: voucherSpec?.voucherId ?? null,
      totalPayableVnd: allocation.totalPayableVnd,
    });

    await client.query('COMMIT');

    // Insert quote in its own quick single-statement write (0 hold/seat/voucher locks held)
    const serializedLinesPayload = {
      ticketLines: allocation.ticketLines.map((t) => ({
        lineId: t.lineId,
        seatIds: t.seatIds,
        label: t.label,
        baseAmountVnd: t.baseAmountVnd.toString(),
        autoDiscountVnd: t.autoDiscountVnd.toString(),
        autoDiscountCampaignId: t.autoDiscountCampaignId,
        voucherDiscountVnd: t.voucherDiscountVnd.toString(),
        payableAmountVnd: t.payableAmountVnd.toString(),
        eligibleForVoucher:
          (t as { eligibleForVoucher?: boolean }).eligibleForVoucher ??
          (params.ticketLineEligibility?.[t.lineId] ?? true),
      })),
      comboLines: allocation.comboLines.map(buildQuoteLineAllocationDto),
      comboLineEligibility: Object.fromEntries(
        allocation.comboLines.map((c) => [
          c.lineId,
          (c as { eligibleForVoucher?: boolean }).eligibleForVoucher ??
            (params.comboLineEligibility?.[c.lineId] ?? true),
        ])
      ),
      autoCampaignId: deps.autoCampaign?.campaignId ?? null,
      autoCampaign: deps.autoCampaign
        ? {
            campaignId: deps.autoCampaign.campaignId,
            targetKind: deps.autoCampaign.targetKind,
            amountVnd: deps.autoCampaign.amountVnd.toString(),
          }
        : null,
    };

    await pool.query(
      `INSERT INTO "booking_quotes" (
         "quote_id", "quote_version", "kind", "subject_user_id", "showtime_id",
         "order_id", "hold_id", "base_revision", "seat_ids_json", "combo_selections_json",
         "voucher_code_hash", "voucher_id", "canonical_digest", "pricing_version",
         "combo_menu_version", "lines_json", "total_base_vnd", "total_auto_discount_vnd",
         "total_voucher_discount_vnd", "total_payable_vnd", "status", "expires_at", "created_at"
       ) VALUES (
         $1, 1, $2, $3::uuid, $4,
         $5, $6, $7, $8::jsonb, $9::jsonb,
         $10, $11, $12, $13,
         $14, $15::jsonb, $16::bigint, $17::bigint,
         $18::bigint, $19::bigint, 'ACTIVE', $20::timestamptz, $21::timestamptz
       )`,
      [
        quoteId,
        params.kind,
        params.subjectUserId,
        showtimeId,
        resolvedOrderId,
        resolvedHoldId,
        resolvedBaseRevision,
        JSON.stringify(resolvedSeatIds),
        JSON.stringify(canonicalCombos),
        requestedVoucherCode
          ? crypto.createHash('sha256').update(requestedVoucherCode).digest('hex')
          : null,
        voucherSpec?.voucherId ?? null,
        canonicalDigest,
        showtime.pricingVersion,
        showtime.comboMenuVersion,
        JSON.stringify(serializedLinesPayload),
        allocation.totalBaseVnd.toString(),
        allocation.totalAutoDiscountVnd.toString(),
        allocation.totalVoucherDiscountVnd.toString(),
        allocation.totalPayableVnd.toString(),
        expiresAtIso,
        nowDate.toISOString(),
      ]
    );

    const quoteDto: ComboQuoteView = {
      quoteId,
      quoteVersion: 1,
      kind: params.kind,
      showtimeId,
      cinemaId: showtime.cinemaId,
      orderId: resolvedOrderId,
      holdId: resolvedHoldId,
      baseRevision: resolvedBaseRevision,
      canonicalDigest,
      seatIds: resolvedSeatIds,
      comboSelections: canonicalCombos,
      comboLines: allocation.comboLines.map(buildQuoteLineAllocationDto),
      pickupWindow: allocation.comboLines.length > 0 ? showtime.pickupWindow : null,
      totalBaseVnd: allocation.totalBaseVnd.toString(),
      totalAutoDiscountVnd: allocation.totalAutoDiscountVnd.toString(),
      totalVoucherDiscountVnd: allocation.totalVoucherDiscountVnd.toString(),
      totalPayableVnd: allocation.totalPayableVnd.toString(),
      status: 'ACTIVE',
      expiresAt: expiresAtIso,
      serverTime: nowDate.toISOString(),
      requiresExplicitConfirmation: true,
    };

    return {
      ok: true,
      quote: quoteDto,
      allocation,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    return {
      ok: false,
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message: (err as Error).message || 'Không thể xác minh nguồn combo lúc này.',
      lineChanges: [],
    };
  } finally {
    client.release();
  }
}
