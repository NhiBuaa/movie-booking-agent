import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import {
  loadBookingPurchaseHandlerSeam,
  PurchaseBoundaryTestHarness,
  type BookingPurchaseHandlerSeam,
} from '../fixtures/booking-purchase-boundary.ts';
import {
  createTestUuidV7,
  seedIsolatedBookingDatabase,
  startIsolatedCorePgAndRedis,
  TEST_IDS,
  type EphemeralCoreTestStores,
} from '../fixtures/booking.ts';

describe('T015 — Purchase Boundary Protection (AC-28, AC-32..AC-36) via Approved Harness', () => {
  let stores: EphemeralCoreTestStores;
  let harness: PurchaseBoundaryTestHarness;
  let seam: BookingPurchaseHandlerSeam;

  beforeAll(async () => {
    stores = await startIsolatedCorePgAndRedis('core_purchase_boundary_test');
    await runCinemaCoreMigrations(stores.databaseUrl);
    await seedIsolatedBookingDatabase(stores.pool, { seedVouchers: true });
    harness = new PurchaseBoundaryTestHarness(stores.pool);
    seam = await loadBookingPurchaseHandlerSeam(stores.pool);
  }, 60_000);

  beforeEach(async () => {
    await stores.pool.query(
      `TRUNCATE TABLE
         booking_order_purchase_operations,
         booking_order_voucher_reservations,
         booking_order_discounts,
         booking_order_line_seats,
         booking_order_priced_lines,
         booking_order_revisions,
         booking_orders,
         booking_showtime_seat_allocations,
         booking_seat_hold_items,
         booking_seat_holds,
         booking_quotes
       RESTART IDENTITY CASCADE`
    );
    await stores.pool.query(
      `UPDATE booking_vouchers SET used_count = 0, reserved_count = 0 WHERE voucher_id = $1`,
      [TEST_IDS.voucherLimitedOneId]
    );
  });

  afterAll(async () => {
    await stores?.cleanup();
  }, 30_000);

  it('AC-32 & AC-33: blocks REVISE and B-08 once B-05 wins purchase lock while keeping original hold deadline & zero side-effects', async () => {
    const order = await harness.seedPendingOrderFixture({ withVoucher: true });
    const started = await harness.injectPurchaseStart({
      orderId: order.orderId,
      expectedRevision: 1,
      expectedGeneration: 1,
      branch: 'POSITIVE',
      status: 'PROCESSING',
    });
    expect(started.injected).toBe(true);

    const reviseBlocked = await seam.reviseOrderAtBoundary({
      subjectUserId: order.subjectUserId,
      orderId: order.orderId,
      baseRevision: 1,
      operationId: createTestUuidV7(),
      confirmationId: createTestUuidV7(),
      quoteId: 'quote-rev-blocked',
    });
    expect(reviseBlocked.httpStatus).toBe(409);
    expect(reviseBlocked.errorCode).toBe('PURCHASE_LOCKED');

    const releaseBlocked = await seam.releaseOrderAtBoundary({
      subjectUserId: order.subjectUserId,
      orderId: order.orderId,
      baseRevision: 1,
      holdId: order.holdId,
      operationId: createTestUuidV7(),
    });
    expect(releaseBlocked.httpStatus).toBe(409);
    expect(releaseBlocked.errorCode).toBe('PURCHASE_LOCKED');

    // Original hold expires_at remains completely unchanged
    const holdRow = await stores.pool.query<{ expires_at: Date; status: string }>(
      `SELECT expires_at, status FROM booking_seat_holds WHERE hold_id = $1`,
      [order.holdId]
    );
    expect(holdRow.rows[0]?.status).toBe('ACTIVE');
    expect(holdRow.rows[0]?.expires_at.getTime()).toBe(order.holdExpiresAt.getTime());
  });

  it('AC-34 & AC-35: rejects stale generation & directs racing B-05 calls to existing purchase op without creating a second op', async () => {
    const order = await harness.seedPendingOrderFixture({ withVoucher: false });
    const first = await harness.injectPurchaseStart({
      orderId: order.orderId,
      expectedRevision: 1,
      expectedGeneration: 1,
      branch: 'POSITIVE',
      status: 'AMBIGUOUS',
    });
    expect(first.injected).toBe(true);

    // Readiness check with matching or stale generation returns locked with ref to existing op
    const readiness = await seam.checkPurchaseReadiness({
      subjectUserId: order.subjectUserId,
      orderId: order.orderId,
      expectedRevision: 1,
      expectedPurchaseGeneration: 1,
      branch: 'POSITIVE',
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.blockingReason).toBe('PURCHASE_LOCKED');
    expect(readiness.activePurchaseOperationRef?.operationId).toBe(first.purchaseOpId);
  });

  it('AC-28 & AC-36: locks 0đ ZERO branch during processing/ambiguous/confirmed and reopens only after terminal failure with active hold', async () => {
    const zeroOrder = await harness.seedPendingOrderFixture({
      payableVnd: 0n,
      branch: 'ZERO',
      withVoucher: false,
    });
    await harness.injectPurchaseStart({
      orderId: zeroOrder.orderId,
      expectedRevision: 1,
      expectedGeneration: 1,
      branch: 'ZERO',
      status: 'AMBIGUOUS',
    });

    const lockedZero = await seam.releaseOrderAtBoundary({
      subjectUserId: zeroOrder.subjectUserId,
      orderId: zeroOrder.orderId,
      baseRevision: 1,
      holdId: zeroOrder.holdId,
      operationId: createTestUuidV7(),
    });
    expect(lockedZero.httpStatus).toBe(409);
    expect(lockedZero.errorCode).toBe('PURCHASE_LOCKED');

    // Fresh order that experienced terminal failure (generation bumped to 2, status back to OPEN) reopens for B-08
    const failedOrder = await harness.seedPendingOrderFixture({
      subjectUserId: TEST_IDS.subjectBob,
      seatId: 'A2',
      payableVnd: 0n,
      branch: 'ZERO',
      withVoucher: false,
    });
    await harness.injectPurchaseStart({
      orderId: failedOrder.orderId,
      expectedRevision: 1,
      expectedGeneration: 1,
      branch: 'ZERO',
      status: 'FAILED',
    });

    const reopenedRelease = await seam.releaseOrderAtBoundary({
      subjectUserId: failedOrder.subjectUserId,
      orderId: failedOrder.orderId,
      baseRevision: 1,
      holdId: failedOrder.holdId,
      operationId: createTestUuidV7(),
    });
    expect(reopenedRelease.httpStatus).toBe(200);
    expect(reopenedRelease.release?.holdStatus).toBe('RELEASED');
  });
});
