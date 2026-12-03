import crypto from 'node:crypto';
import type pg from 'pg';
import {
  PurchaseReadinessResponseSchema,
  type BookingErrorCode,
  type BookingPurchaseBranch,
  type CoreAccountStatusClaimSchema,
  type OrderView,
  type PurchaseHandoffRef,
  type PurchaseReadinessResponse,
  type ReleaseOrderResponse,
} from '@platform/contracts';
import type { z } from 'zod';
import type { DbReader } from './source-repository.ts';

export type CoreAccountStatus = z.infer<typeof CoreAccountStatusClaimSchema>;

export interface BookingPurchaseHandlerSeam {
  checkPurchaseReadiness(input: {
    subjectUserId: string;
    orderId: string;
    expectedRevision: number;
    expectedPurchaseGeneration: number;
    branch: BookingPurchaseBranch;
    accountStatus?: CoreAccountStatus;
    emailVerified?: boolean;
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

export interface PurchaseBoundaryInspection {
  orderExists: boolean;
  subjectUserId: string | null;
  orderId: string;
  currentRevision: number;
  purchaseGeneration: number;
  orderStatus: 'OPEN' | 'PURCHASE_IN_PROGRESS' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED';
  holdId: string;
  holdStatus: 'ACTIVE' | 'RELEASED' | 'CONVERTED' | 'EXPIRED';
  holdExpiresAt: Date;
  showtimeId: string;
  showtimeStatus: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  showtimeStartsAt: Date;
  showtimeSaleCutoffAt: Date;
  branch: BookingPurchaseBranch;
  totalPayableVnd: string;
  voucherReservationId: string | null;
  activePurchaseOperationRef: PurchaseHandoffRef | null;
  blockingReason: BookingErrorCode | null;
  dbNow: Date;
}

export async function inspectOrderPurchaseBoundary(
  db: DbReader,
  orderId: string,
  options: { forUpdate?: boolean } = {}
): Promise<PurchaseBoundaryInspection | null> {
  const lockSql = options.forUpdate ? 'FOR UPDATE OF o, h' : '';
  const orderRes = await db.query<{
    order_id: string;
    subject_user_id: string;
    showtime_id: string;
    hold_id: string;
    current_revision: number;
    purchase_generation: number;
    order_status: 'OPEN' | 'PURCHASE_IN_PROGRESS' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED';
    hold_status: 'ACTIVE' | 'RELEASED' | 'CONVERTED' | 'EXPIRED';
    hold_expires_at: Date;
    showtime_status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
    starts_at_utc: Date;
    sale_cutoff_at_utc: Date;
    branch: BookingPurchaseBranch;
    total_payable_vnd: string;
    db_now: Date;
  }>(
    `SELECT o.order_id, o.subject_user_id::text, o.showtime_id, o.hold_id,
            o.current_revision, o.purchase_generation, o.order_status,
            h.status AS hold_status, h.expires_at AS hold_expires_at,
            s.sale_status AS showtime_status, s.starts_at_utc, s.sale_cutoff_at_utc,
            r.branch, r.total_payable_vnd::text,
            clock_timestamp() AS db_now
     FROM booking_orders o
     JOIN booking_seat_holds h ON h.hold_id = o.hold_id
     JOIN booking_showtimes s ON s.showtime_id = o.showtime_id
     JOIN booking_order_revisions r ON r.order_id = o.order_id AND r.revision = o.current_revision
     WHERE o.order_id = $1
     ${lockSql}`,
    [orderId]
  );

  const row = orderRes.rows[0];
  if (!row) return null;

  const [opRes, voucherRes] = await Promise.all([
    db.query<{
      purchase_op_id: string;
      order_id: string;
      revision: number;
      generation: number;
      branch: BookingPurchaseBranch;
      status: 'PROCESSING' | 'AMBIGUOUS' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
    }>(
      `SELECT purchase_op_id, order_id, revision, generation, branch, status
       FROM booking_order_purchase_operations
       WHERE order_id = $1
       ORDER BY generation DESC
       LIMIT 1`,
      [orderId]
    ),
    db.query<{ reservation_id: string }>(
      `SELECT reservation_id
       FROM booking_order_voucher_reservations
       WHERE order_id = $1 AND status IN ('RESERVED', 'HANDED_OFF', 'CONSUMED')
       LIMIT 1`,
      [orderId]
    ),
  ]);

  const latestOp = opRes.rows[0] ?? null;
  const activeOp =
    latestOp &&
    (latestOp.status === 'PROCESSING' ||
      latestOp.status === 'AMBIGUOUS' ||
      latestOp.status === 'SUCCEEDED')
      ? {
          operationId: latestOp.purchase_op_id,
          orderId: latestOp.order_id,
          revision: latestOp.revision,
          purchaseGeneration: latestOp.generation,
          branch: latestOp.branch,
        }
      : null;

  const isPurchaseLocked =
    row.order_status === 'PURCHASE_IN_PROGRESS' ||
    row.order_status === 'CONFIRMED' ||
    activeOp !== null;

  const effectiveHoldExpired =
    row.hold_status === 'EXPIRED' ||
    (row.hold_status === 'ACTIVE' && row.hold_expires_at.getTime() <= row.db_now.getTime());

  let blockingReason: BookingErrorCode | null = null;
  if (isPurchaseLocked) {
    blockingReason = 'PURCHASE_LOCKED';
  } else if (row.hold_status === 'RELEASED' || row.order_status === 'RELEASED') {
    blockingReason = 'HOLD_EXPIRED';
  } else if (effectiveHoldExpired || row.order_status === 'EXPIRED') {
    blockingReason = 'HOLD_EXPIRED';
  } else if (
    row.showtime_status !== 'ACTIVE' ||
    // Purchase admission closes at showtime start T (starts_at_utc), distinct from new-hold T-5 cutoff.
    row.db_now.getTime() >= row.starts_at_utc.getTime()
  ) {
    blockingReason = 'SHOWTIME_NOT_BOOKABLE';
  }

  return {
    orderExists: true,
    subjectUserId: row.subject_user_id,
    orderId: row.order_id,
    currentRevision: row.current_revision,
    purchaseGeneration: row.purchase_generation,
    orderStatus: row.order_status,
    holdId: row.hold_id,
    holdStatus: effectiveHoldExpired && row.hold_status === 'ACTIVE' ? 'EXPIRED' : row.hold_status,
    holdExpiresAt: row.hold_expires_at,
    showtimeId: row.showtime_id,
    showtimeStatus: row.showtime_status,
    showtimeStartsAt: row.starts_at_utc,
    showtimeSaleCutoffAt: row.sale_cutoff_at_utc,
    branch: row.branch,
    totalPayableVnd: row.total_payable_vnd,
    voucherReservationId: voucherRes.rows[0]?.reservation_id ?? null,
    activePurchaseOperationRef: activeOp,
    blockingReason,
    dbNow: row.db_now,
  };
}

export async function checkOrderPurchaseReadiness(params: {
  db: DbReader;
  subjectUserId: string;
  orderId: string;
  expectedRevision: number;
  expectedPurchaseGeneration: number;
  accountStatus?: CoreAccountStatus;
  emailVerified?: boolean;
}): Promise<PurchaseReadinessResponse | null> {
  const info = await inspectOrderPurchaseBoundary(params.db, params.orderId);
  if (!info || info.subjectUserId !== params.subjectUserId) {
    return null;
  }

  let blockingReason = info.blockingReason;
  if (params.accountStatus === 'LOCKED' || params.accountStatus === 'DELETED') {
    blockingReason = 'RESOURCE_FORBIDDEN';
  } else if (params.accountStatus === 'PENDING_CLOSURE') {
    blockingReason = 'ACCOUNT_PENDING_CLOSURE';
  } else if (params.emailVerified === false) {
    blockingReason = 'EMAIL_VERIFICATION_REQUIRED';
  }
  if (!blockingReason && info.currentRevision !== params.expectedRevision) {
    blockingReason = 'ORDER_REVISION_CHANGED';
  }
  if (!blockingReason && info.purchaseGeneration !== params.expectedPurchaseGeneration) {
    blockingReason = 'PURCHASE_LOCKED';
  }

  return PurchaseReadinessResponseSchema.parse({
    ready: blockingReason === null,
    blockingReason,
    orderId: info.orderId,
    expectedRevision: info.currentRevision,
    expectedPurchaseGeneration: info.purchaseGeneration,
    branch: info.branch,
    totalPayableVnd: info.totalPayableVnd,
    holdId: info.holdId,
    holdExpiresAt: info.holdExpiresAt.toISOString(),
    voucherReservationId: info.voucherReservationId,
    activePurchaseOperationRef: info.activePurchaseOperationRef,
    serverTime: info.dbNow.toISOString(),
  });
}

/**
 * Approved boundary test adapter for T015 (`booking-purchase-boundary.test.ts`),
 * delegating directly to the same PostgreSQL boundary checks & B-08 release transaction.
 */
export function createPurchaseBoundaryAdapter(pool: pg.Pool): BookingPurchaseHandlerSeam {
  return {
    async checkPurchaseReadiness(input) {
      const res = await checkOrderPurchaseReadiness({
        db: pool,
        subjectUserId: input.subjectUserId,
        orderId: input.orderId,
        expectedRevision: input.expectedRevision,
        expectedPurchaseGeneration: input.expectedPurchaseGeneration,
        accountStatus: input.accountStatus,
        emailVerified: input.emailVerified,
      });
      if (!res) {
        return PurchaseReadinessResponseSchema.parse({
          ready: false,
          blockingReason: 'ORDER_NOT_FOUND',
          orderId: input.orderId,
          expectedRevision: input.expectedRevision,
          expectedPurchaseGeneration: input.expectedPurchaseGeneration,
          branch: input.branch,
          totalPayableVnd: '0',
          holdId: 'missing',
          holdExpiresAt: new Date(0).toISOString(),
          voucherReservationId: null,
          activePurchaseOperationRef: null,
          serverTime: new Date().toISOString(),
        });
      }
      return res;
    },

    async reviseOrderAtBoundary(input) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const info = await inspectOrderPurchaseBoundary(client, input.orderId, { forUpdate: true });
        await client.query('COMMIT');
        if (!info || info.subjectUserId !== input.subjectUserId) {
          return { httpStatus: 404, errorCode: 'ORDER_NOT_FOUND' };
        }
        if (info.blockingReason) {
          return { httpStatus: 409, errorCode: info.blockingReason };
        }
        if (info.currentRevision !== input.baseRevision) {
          return { httpStatus: 409, errorCode: 'ORDER_REVISION_CHANGED' };
        }
        return { httpStatus: 409, errorCode: 'QUOTE_NOT_FOUND' };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async releaseOrderAtBoundary(input) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const info = await inspectOrderPurchaseBoundary(client, input.orderId, { forUpdate: true });
        if (!info || info.subjectUserId !== input.subjectUserId) {
          await client.query('COMMIT');
          return { httpStatus: 404, errorCode: 'ORDER_NOT_FOUND' };
        }
        if (info.blockingReason === 'PURCHASE_LOCKED') {
          await client.query('COMMIT');
          return { httpStatus: 409, errorCode: 'PURCHASE_LOCKED' };
        }
        if (info.currentRevision !== input.baseRevision) {
          await client.query('COMMIT');
          return { httpStatus: 409, errorCode: 'ORDER_REVISION_CHANGED' };
        }
        if (info.holdId !== input.holdId) {
          await client.query('COMMIT');
          return { httpStatus: 400, errorCode: 'INVALID_INPUT' };
        }

        const isAlreadyExpired = info.holdStatus === 'EXPIRED' || info.orderStatus === 'EXPIRED';
        const finalStatus: 'RELEASED' | 'EXPIRED' = isAlreadyExpired ? 'EXPIRED' : 'RELEASED';
        let releasedAt = info.dbNow;
        let nowTs = info.dbNow;

        if (finalStatus === 'RELEASED') {
          const relHold = await client.query<{ released_at: Date; now_ts: Date }>(
            `UPDATE booking_seat_holds
             SET status = 'RELEASED', released_at = COALESCE(released_at, clock_timestamp())
             WHERE hold_id = $1 AND status IN ('ACTIVE', 'RELEASED')
             RETURNING released_at, clock_timestamp() AS now_ts`,
            [info.holdId]
          );
          if (relHold.rows[0]?.released_at) releasedAt = relHold.rows[0].released_at;
          if (relHold.rows[0]?.now_ts) nowTs = relHold.rows[0].now_ts;
          await client.query(
            `UPDATE booking_orders
             SET order_status = 'RELEASED', updated_at = clock_timestamp()
             WHERE order_id = $1 AND order_status = 'OPEN'`,
            [info.orderId]
          );
        } else {
          await client.query(
            `UPDATE booking_seat_holds
             SET status = 'EXPIRED'
             WHERE hold_id = $1 AND status = 'ACTIVE'`,
            [info.holdId]
          );
          await client.query(
            `UPDATE booking_orders
             SET order_status = 'EXPIRED', updated_at = clock_timestamp()
             WHERE order_id = $1 AND order_status = 'OPEN'`,
            [info.orderId]
          );
        }

        await client.query(
          `DELETE FROM booking_showtime_seat_allocations
           WHERE hold_id = $1 AND allocation_type = 'HOLD'`,
          [info.holdId]
        );
        const relVouch = await client.query<{ voucher_id: string }>(
          `UPDATE booking_order_voucher_reservations
           SET status = $2, updated_at = clock_timestamp()
           WHERE order_id = $1 AND status = 'RESERVED'
           RETURNING voucher_id`,
          [info.orderId, finalStatus]
        );
        for (const v of relVouch.rows) {
          await client.query(
            `UPDATE booking_vouchers
             SET reserved_count = GREATEST(0, reserved_count - 1)
             WHERE voucher_id = $1`,
            [v.voucher_id]
          );
        }

        await client.query('COMMIT');

        return {
          httpStatus: 200,
          release: {
            operationId: input.operationId || crypto.randomUUID(),
            orderId: info.orderId,
            holdId: info.holdId,
            holdStatus: finalStatus,
            orderStatus: finalStatus,
            releasedAt: releasedAt.toISOString(),
            serverTime: nowTs.toISOString(),
          },
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
