/**
 * B-03 Add Order Combos — Post-Purchase Immutable Handover Projection (T025).
 *
 * Supplies immutable paid-revision combo data & pickup entitlement status to
 * downstream O-04 (Combo Counter Pickup) and O-07 (Combo Incident Resolution).
 *
 * Security & Correctness Invariants:
 * - Returns `{ eligible: false, handover: null }` whenever order is NOT `CONFIRMED`
 *   (0 entitlement before Core confirms positive or 0đ purchase).
 * - Projects ONLY from immutable `booking_combo_purchased_handovers` + lines, NEVER
 *   from mutable `booking_combos` / `booking_cinema_combos` / `booking_cinema_shifts`.
 * - Enforces whole-order single pickup claim (`WHOLE_ORDER_SINGLE_CLAIM`) inside the
 *   snapshotted pickup window, including overnight next-day closesAtUtc.
 */

import type pg from 'pg';
import type {
  ComboPurchasedHandoverView,
  ComboPurchasedLine,
} from '../../../../packages/contracts/src/booking/combo.ts';
import type { StoredComboComponent, StoredDiscountAllocationItem } from './combo.schema.ts';

export interface PurchasedHandoverLookupResult {
  readonly eligible: boolean;
  readonly handover: ComboPurchasedHandoverView | null;
}

export interface ClaimComboPickupResult {
  readonly ok: boolean;
  readonly reason:
    | 'CLAIMED_NOW'
    | 'ALREADY_CLAIMED'
    | 'NOT_CONFIRMED_PURCHASE'
    | 'NO_COMBO_ENTITLEMENT'
    | 'OUTSIDE_PICKUP_WINDOW';
  readonly handover: ComboPurchasedHandoverView | null;
}

/**
 * Projects immutable purchased combo handover data for O-04/O-07 strictly from
 * Core-confirmed paid revision records (both POSITIVE and ZERO branches).
 */
export async function getPurchasedComboHandoverForOrder(
  pool: pg.Pool,
  orderId: string
): Promise<PurchasedHandoverLookupResult> {
  const res = await pool.query<{
    order_id: string;
    order_status: string;
    paid_revision: number;
    purchase_generation: number;
    branch: 'POSITIVE' | 'ZERO';
    cinema_id: string;
    showtime_id: string;
    pickup_shift_id: string;
    pickup_business_date: string;
    pickup_timezone: string;
    pickup_opens_at_utc: Date;
    pickup_closes_at_utc: Date;
    total_combo_paid_vnd: string;
    claim_status: 'READY_FOR_PICKUP' | 'CLAIMED';
    claimed_at_utc: Date | null;
    confirmed_at_utc: Date;
  }>(
    `SELECT o."order_status",
            h."order_id", h."paid_revision", h."purchase_generation", h."branch",
            h."cinema_id", h."showtime_id", h."pickup_shift_id",
            h."pickup_business_date"::text AS "pickup_business_date",
            h."pickup_timezone", h."pickup_opens_at_utc", h."pickup_closes_at_utc",
            h."total_combo_paid_vnd"::text AS "total_combo_paid_vnd",
            h."claim_status", h."claimed_at_utc", h."confirmed_at_utc"
     FROM "booking_orders" o
     INNER JOIN "booking_combo_purchased_handovers" h ON h."order_id" = o."order_id"
     WHERE o."order_id" = $1`,
    [orderId]
  );

  if (res.rows.length === 0 || res.rows[0]!.order_status !== 'CONFIRMED') {
    return { eligible: false, handover: null };
  }
  const hdr = res.rows[0]!;

  const linesRes = await pool.query<{
    line_id: string;
    combo_id: string;
    combo_name: string;
    components_json: StoredComboComponent[];
    quantity: number;
    unit_price_vnd: string;
    base_amount_vnd: string;
    discount_breakdown_json: StoredDiscountAllocationItem[];
    paid_amount_vnd: string;
    fulfillment_method: string;
  }>(
    `SELECT "line_id", "combo_id", "combo_name", "components_json", "quantity",
            "unit_price_vnd"::text AS "unit_price_vnd",
            "base_amount_vnd"::text AS "base_amount_vnd",
            "discount_breakdown_json",
            "paid_amount_vnd"::text AS "paid_amount_vnd",
            "fulfillment_method"
     FROM "booking_combo_purchased_handover_lines"
     WHERE "order_id" = $1 AND "paid_revision" = $2
     ORDER BY "combo_id" ASC`,
    [hdr.order_id, hdr.paid_revision]
  );

  if (linesRes.rows.length === 0) {
    return { eligible: false, handover: null };
  }

  const lines: ComboPurchasedLine[] = linesRes.rows.map((l) => ({
    lineId: l.line_id,
    comboId: l.combo_id,
    name: l.combo_name,
    components: l.components_json,
    quantity: l.quantity,
    unitPriceVnd: l.unit_price_vnd,
    baseAmountVnd: l.base_amount_vnd,
    discountBreakdown: l.discount_breakdown_json,
    paidAmountVnd: l.paid_amount_vnd,
    fulfillmentMethod: l.fulfillment_method,
  }));

  return {
    eligible: true,
    handover: {
      orderId: hdr.order_id,
      paidRevision: hdr.paid_revision,
      purchaseGeneration: hdr.purchase_generation,
      branch: hdr.branch,
      confirmationStatus: 'CONFIRMED',
      cinemaId: hdr.cinema_id,
      showtimeId: hdr.showtime_id,
      pickupWindow: {
        shiftId: hdr.pickup_shift_id,
        businessDate: hdr.pickup_business_date,
        timezone: hdr.pickup_timezone,
        opensAtUtc: hdr.pickup_opens_at_utc.toISOString(),
        closesAtUtc: hdr.pickup_closes_at_utc.toISOString(),
      },
      fulfillmentScope: 'WHOLE_ORDER_SINGLE_CLAIM',
      claimStatus: hdr.claim_status,
      claimedAtUtc: hdr.claimed_at_utc ? hdr.claimed_at_utc.toISOString() : null,
      totalComboPaidVnd: hdr.total_combo_paid_vnd,
      lines,
      confirmedAtUtc: hdr.confirmed_at_utc.toISOString(),
    },
  };
}

/**
 * Atomic single-claim O-04 pickup verification against immutable paid handover data.
 * Supports overnight shifts ending on the next calendar day (`opensAtUtc <= now <= closesAtUtc`).
 */
export async function claimPurchasedOrderCombosOnce(
  pool: pg.Pool,
  params: {
    readonly orderId: string;
    readonly clockNow?: () => Date;
  }
): Promise<ClaimComboPickupResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const clockRes = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
    const nowDate = params.clockNow ? params.clockNow() : clockRes.rows[0]!.db_now;
    const nowIso = nowDate.toISOString();

    const orderLockRes = await client.query<{ order_status: string }>(
      `SELECT "order_status"
       FROM "booking_orders"
       WHERE "order_id" = $1
       FOR UPDATE`,
      [params.orderId]
    );

    if (orderLockRes.rows.length === 0 || orderLockRes.rows[0]!.order_status !== 'CONFIRMED') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'NOT_CONFIRMED_PURCHASE', handover: null };
    }

    const lockRes = await client.query<{
      claim_status: 'READY_FOR_PICKUP' | 'CLAIMED';
      pickup_opens_at_utc: Date;
      pickup_closes_at_utc: Date;
    }>(
      `SELECT "claim_status", "pickup_opens_at_utc", "pickup_closes_at_utc"
       FROM "booking_combo_purchased_handovers"
       WHERE "order_id" = $1
       FOR UPDATE`,
      [params.orderId]
    );

    if (lockRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'NO_COMBO_ENTITLEMENT', handover: null };
    }

    const row = lockRes.rows[0]!;

    if (row.claim_status === 'CLAIMED') {
      await client.query('COMMIT');
      const current = await getPurchasedComboHandoverForOrder(pool, params.orderId);
      return { ok: false, reason: 'ALREADY_CLAIMED', handover: current.handover };
    }

    const nowMs = nowDate.getTime();
    if (nowMs < row.pickup_opens_at_utc.getTime() || nowMs > row.pickup_closes_at_utc.getTime()) {
      await client.query('ROLLBACK');
      const current = await getPurchasedComboHandoverForOrder(pool, params.orderId);
      return { ok: false, reason: 'OUTSIDE_PICKUP_WINDOW', handover: current.handover };
    }

    await client.query(
      `UPDATE "booking_combo_purchased_handovers"
       SET "claim_status" = 'CLAIMED', "claimed_at_utc" = $2::timestamptz
       WHERE "order_id" = $1`,
      [params.orderId, nowIso]
    );
    await client.query('COMMIT');

    const updated = await getPurchasedComboHandoverForOrder(pool, params.orderId);
    return {
      ok: true,
      reason: 'CLAIMED_NOW',
      handover: updated.handover,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
