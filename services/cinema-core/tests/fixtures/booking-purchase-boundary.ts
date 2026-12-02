import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  BookingPurchaseBranch,
  OrderView,
  PurchaseReadinessResponse,
  ReleaseOrderResponse,
} from '@platform/contracts';
import { createTestUuidV7, TEST_IDS } from './booking.ts';
import { PendingTaskImplementationError } from './booking-ports.ts';

export interface BookingPurchaseHandlerSeam {
  checkPurchaseReadiness(input: {
    subjectUserId: string;
    orderId: string;
    expectedRevision: number;
    expectedPurchaseGeneration: number;
    branch: BookingPurchaseBranch;
  }): Promise<PurchaseReadinessResponse>;
  reviseOrderAtBoundary(input: {
    subjectUserId: string;
    orderId: string;
    baseRevision: number;
    operationId: string;
    confirmationId: string;
    quoteId: string;
  }): Promise<{ httpStatus: number; errorCode?: string; order?: OrderView }>;
  releaseOrderAtBoundary(input: {
    subjectUserId: string;
    orderId: string;
    baseRevision: number;
    holdId: string;
    operationId: string;
  }): Promise<{ httpStatus: number; errorCode?: string; release?: ReleaseOrderResponse }>;
}

export async function loadBookingPurchaseHandlerSeam(
  _pool: pg.Pool
): Promise<BookingPurchaseHandlerSeam> {
  try {
    const modPath = '../../src/booking/purchase-readiness.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<{
      createPurchaseBoundaryAdapter: (pool: pg.Pool) => BookingPurchaseHandlerSeam;
    }>;
    if (typeof mod.createPurchaseBoundaryAdapter === 'function') {
      return mod.createPurchaseBoundaryAdapter(_pool);
    }
  } catch {
    // Expected before T026/T027/T034/T043
  }
  const err = (): never => {
    throw new PendingTaskImplementationError('T027', 'BookingPurchaseHandlerSeam');
  };
  return {
    checkPurchaseReadiness: err,
    reviseOrderAtBoundary: err,
    releaseOrderAtBoundary: err,
  };
}

/**
 * Simulates B-05/B-06 authoritative DB mutations solely on isolated test fixtures
 * to verify B-01 boundary guards across AC-28 and AC-32..AC-36.
 */
export class PurchaseBoundaryTestHarness {
  readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async seedPendingOrderFixture(options: {
    orderId?: string;
    holdId?: string;
    quoteId?: string;
    subjectUserId?: string;
    seatId?: string;
    payableVnd?: bigint;
    branch?: BookingPurchaseBranch;
    withVoucher?: boolean;
  } = {}): Promise<{
    orderId: string;
    holdId: string;
    quoteId: string;
    voucherReservationId: string | null;
    subjectUserId: string;
    holdExpiresAt: Date;
  }> {
    const subjectUserId = options.subjectUserId ?? TEST_IDS.subjectAlice;
    const seatId = options.seatId ?? 'A1';
    const orderId = options.orderId ?? `ord-${crypto.randomUUID()}`;
    const holdId = options.holdId ?? `hold-${crypto.randomUUID()}`;
    const quoteId = options.quoteId ?? `quote-${crypto.randomUUID()}`;
    const payableVnd = options.payableVnd ?? 100000n;
    const branch: BookingPurchaseBranch = options.branch ?? (payableVnd === 0n ? 'ZERO' : 'POSITIVE');
    const totalBaseVnd = 100000n;
    const totalDiscountVnd = totalBaseVnd - payableVnd;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const holdInsert = await client.query<{ expires_at: Date }>(
        `INSERT INTO booking_seat_holds (hold_id, subject_user_id, showtime_id, seat_count, status)
         VALUES ($1, $2, $3, 1, 'ACTIVE')
         RETURNING expires_at`,
        [holdId, subjectUserId, TEST_IDS.showtimeActive64]
      );
      const holdExpiresAt = holdInsert.rows[0]!.expires_at;

      await client.query(
        `INSERT INTO booking_seat_hold_items (hold_id, seat_id, showtime_id)
         VALUES ($1, $2, $3)`,
        [holdId, seatId, TEST_IDS.showtimeActive64]
      );
      await client.query(
        `INSERT INTO booking_showtime_seat_allocations (showtime_id, seat_id, allocation_type, hold_id, expires_at)
         VALUES ($1, $2, 'HOLD', $3, $4)`,
        [TEST_IDS.showtimeActive64, seatId, holdId, holdExpiresAt]
      );

      await client.query(
        `INSERT INTO booking_quotes (
           quote_id, quote_version, kind, subject_user_id, showtime_id, seat_ids_json,
           combo_selections_json, canonical_digest, pricing_version, combo_menu_version,
           admission_policy_version, admission_policy_snapshot_json, lines_json,
           total_base_vnd, total_auto_discount_vnd, total_voucher_discount_vnd, total_payable_vnd,
           status, expires_at
         ) VALUES (
           $1, 1, 'CREATE', $2, $3, $9::jsonb, '[]'::jsonb, 'digest-init',
           $4, $5, 1, '{"version":1}'::jsonb, '[]'::jsonb,
           $6::bigint, 0, $7::bigint, $8::bigint, 'CONSUMED', clock_timestamp() + interval '600 seconds'
         )`,
        [
          quoteId,
          subjectUserId,
          TEST_IDS.showtimeActive64,
          TEST_IDS.pricingVersionV1,
          TEST_IDS.comboMenuVersionV1,
          totalBaseVnd.toString(),
          totalDiscountVnd.toString(),
          payableVnd.toString(),
          JSON.stringify([seatId]),
        ]
      );

      await client.query(
        `INSERT INTO booking_orders (
           order_id, subject_user_id, showtime_id, hold_id, current_revision, purchase_generation, order_status
         ) VALUES ($1, $2, $3, $4, 1, 1, 'OPEN')`,
        [orderId, subjectUserId, TEST_IDS.showtimeActive64, holdId]
      );

      await client.query(
        `INSERT INTO booking_order_revisions (
           revision_id, order_id, revision, quote_id, canonical_digest,
           total_base_vnd, total_discount_vnd, total_payable_vnd, branch,
           admission_policy_version, admission_policy_snapshot_json, confirmed_admission_group_ack
         ) VALUES ($1, $2, 1, $3, 'digest-init', $4::bigint, $5::bigint, $6::bigint, $7, 1, '{"version":1}'::jsonb, true)`,
        [
          `rev-${orderId}-1`,
          orderId,
          quoteId,
          totalBaseVnd.toString(),
          totalDiscountVnd.toString(),
          payableVnd.toString(),
          branch,
        ]
      );

      let voucherReservationId: string | null = null;
      if (options.withVoucher) {
        voucherReservationId = `vres-${crypto.randomUUID()}`;
        await client.query(
          `UPDATE booking_vouchers SET reserved_count = reserved_count + 1 WHERE voucher_id = $1`,
          [TEST_IDS.voucherLimitedOneId]
        );
        await client.query(
          `INSERT INTO booking_order_voucher_reservations (
             reservation_id, voucher_id, order_id, revision, subject_user_id, status, expires_at
           ) VALUES ($1, $2, $3, 1, $4, 'RESERVED', $5)`,
          [voucherReservationId, TEST_IDS.voucherLimitedOneId, orderId, subjectUserId, holdExpiresAt]
        );
      }

      await client.query('COMMIT');
      return {
        orderId,
        holdId,
        quoteId,
        voucherReservationId,
        subjectUserId,
        holdExpiresAt,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async injectPurchaseStart(options: {
    orderId: string;
    expectedRevision: number;
    expectedGeneration: number;
    branch: BookingPurchaseBranch;
    status: 'PROCESSING' | 'AMBIGUOUS' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
    paymentMethod?: string | null;
  }): Promise<{ purchaseOpId: string; injected: boolean }> {
    const purchaseOpId = createTestUuidV7();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ord = await client.query<{
        current_revision: number;
        purchase_generation: number;
        order_status: string;
      }>(
        `SELECT current_revision, purchase_generation, order_status
         FROM booking_orders WHERE order_id = $1 FOR UPDATE`,
        [options.orderId]
      );
      const row = ord.rows[0];
      if (
        !row ||
        row.order_status !== 'OPEN' ||
        row.current_revision !== options.expectedRevision ||
        row.purchase_generation !== options.expectedGeneration
      ) {
        await client.query('ROLLBACK');
        return { purchaseOpId, injected: false };
      }

      const nextOrderStatus =
        options.status === 'SUCCEEDED'
          ? 'CONFIRMED'
          : options.status === 'FAILED' || options.status === 'CANCELLED'
            ? 'OPEN'
            : 'PURCHASE_IN_PROGRESS';
      const nextGeneration =
        options.status === 'FAILED' || options.status === 'CANCELLED'
          ? row.purchase_generation + 1
          : row.purchase_generation;

      await client.query(
        `INSERT INTO booking_order_purchase_operations (
           purchase_op_id, order_id, revision, generation, payable_vnd, branch, payment_method, status
         ) VALUES ($1, $2, $3, $4, 100000, $5, $6, $7)`,
        [
          purchaseOpId,
          options.orderId,
          options.expectedRevision,
          options.expectedGeneration,
          options.branch,
          options.branch === 'POSITIVE' ? (options.paymentMethod ?? 'momo') : null,
          options.status,
        ]
      );

      await client.query(
        `UPDATE booking_orders
         SET order_status = $2::varchar(32),
             purchase_generation = $3::integer,
             confirmed_at = CASE WHEN $2::varchar(32) = 'CONFIRMED' THEN clock_timestamp() ELSE confirmed_at END,
             updated_at = clock_timestamp()
         WHERE order_id = $1`,
        [options.orderId, nextOrderStatus, nextGeneration]
      );

      if (options.branch === 'POSITIVE' && (options.status === 'PROCESSING' || options.status === 'AMBIGUOUS')) {
        await client.query(
          `UPDATE booking_order_voucher_reservations
           SET status = 'HANDED_OFF', handed_off_purchase_op_id = $2, updated_at = clock_timestamp()
           WHERE order_id = $1 AND status = 'RESERVED'`,
          [options.orderId, purchaseOpId]
        );
      } else if (options.status === 'SUCCEEDED') {
        await client.query(
          `UPDATE booking_order_voucher_reservations
           SET status = 'CONSUMED', handed_off_purchase_op_id = $2, updated_at = clock_timestamp()
           WHERE order_id = $1 AND status IN ('RESERVED', 'HANDED_OFF')`,
          [options.orderId, purchaseOpId]
        );
      }

      await client.query('COMMIT');
      return { purchaseOpId, injected: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
