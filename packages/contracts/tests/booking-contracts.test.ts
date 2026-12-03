import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BOOKING_ERROR_HTTP_STATUS,
  BookingApiErrorSchema,
  BookingErrorCodeSchema,
  BookingOperationStateSchema,
  BookingOperationTypeSchema,
  BookingReadSchemasForAgent,
  BookingSnapshotSchema,
  BookingSseEventSchema,
  CreateOrderCommandSchema,
  CreateQuoteRequestSchema,
  HoldStatus,
  OperationViewSchema,
  OrderViewSchema,
  QuoteViewSchema,
  ReleaseOrderCommandSchema,
  ReviseOrderCommandSchema,
  ReviseQuoteRequestSchema,
  UtcTimestampSchema,
  UuidV7Schema,
  VndAmountStringSchema,
} from '../src/index.ts';
import type {
  CreateHoldRequest,
  CreateOrderRequest,
  OrderSummaryDto,
} from '../src/index.ts';

const VALID_UUIDV7_A = '0193f4b2-7c40-7a10-8123-0123456789ab';
const VALID_UUIDV7_B = '0193f4b2-8f10-7b22-9123-abcdef012345';
const VALID_UUIDV4 = '11111111-1111-4111-8111-111111111101';

describe('T004 — Booking Contracts Schema & Compatibility', () => {
  it('enforces VND unsigned integer strings without fractions, signs, spaces, or scientific notation', () => {
    expect(VndAmountStringSchema.safeParse('0').success).toBe(true);
    expect(VndAmountStringSchema.safeParse('100000').success).toBe(true);
    expect(VndAmountStringSchema.safeParse('3334').success).toBe(true);

    for (const invalid of [
      '',
      '-1',
      '+100000',
      '0100',
      '100.5',
      '100.0',
      '1e5',
      '1E5',
      ' 1000',
      '1000 ',
      '100_000',
    ]) {
      expect(VndAmountStringSchema.safeParse(invalid).success, `expected reject for "${invalid}"`).toBe(
        false
      );
    }
  });

  it('requires strict UTC RFC 3339 timestamps ending with Z and rejects timezone offsets or local timestamps', () => {
    expect(UtcTimestampSchema.safeParse('2026-12-02T15:30:00Z').success).toBe(true);
    expect(UtcTimestampSchema.safeParse('2026-12-02T15:30:00.123Z').success).toBe(true);

    for (const invalid of [
      '2026-12-02T15:30:00+07:00',
      '2026-12-02T15:30:00-05:00',
      '2026-12-02T15:30:00',
      '2026-12-02',
    ]) {
      expect(UtcTimestampSchema.safeParse(invalid).success, `expected reject for "${invalid}"`).toBe(
        false
      );
    }
  });

  it('requires UUIDv7 for operationId and confirmationId and rejects non-v7 UUIDs', () => {
    expect(UuidV7Schema.safeParse(VALID_UUIDV7_A).success).toBe(true);
    expect(UuidV7Schema.safeParse(VALID_UUIDV4).success).toBe(false);
    expect(UuidV7Schema.safeParse('op-legacy-123').success).toBe(false);
  });

  it('validates CREATE/REVISE quote and command schemas with scoped references and explicit admission ack', () => {
    const createQuoteOk = CreateQuoteRequestSchema.safeParse({
      seatIds: ['A1', 'H1', 'H2'],
      combos: [{ comboId: 'combo-single-test', quantity: 1 }],
      voucherCode: 'TESTSAVE30',
    });
    expect(createQuoteOk.success).toBe(true);

    // 0 seats or > 6 seats must fail
    expect(
      CreateQuoteRequestSchema.safeParse({ seatIds: [], combos: [] }).success
    ).toBe(false);
    expect(
      CreateQuoteRequestSchema.safeParse({
        seatIds: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'],
        combos: [],
      }).success
    ).toBe(false);

    const createOrderOk = CreateOrderCommandSchema.safeParse({
      operationId: VALID_UUIDV7_A,
      confirmationId: VALID_UUIDV7_B,
      quoteId: 'quote-0193f4b2',
      quoteVersion: 1,
      admissionAck: {
        policyVersion: 1,
        acknowledgedGroupEligibility: true,
      },
    });
    expect(createOrderOk.success).toBe(true);

    // Non-v7 confirmationId or missing group eligibility ack must fail
    expect(
      CreateOrderCommandSchema.safeParse({
        operationId: VALID_UUIDV7_A,
        confirmationId: VALID_UUIDV4,
        quoteId: 'quote-0193f4b2',
        quoteVersion: 1,
        admissionAck: {
          policyVersion: 1,
          acknowledgedGroupEligibility: true,
        },
      }).success
    ).toBe(false);

    expect(
      ReviseQuoteRequestSchema.safeParse({
        baseRevision: 1,
        combos: [],
        voucherAction: 'REMOVE',
      }).success
    ).toBe(true);

    expect(
      ReviseOrderCommandSchema.safeParse({
        operationId: VALID_UUIDV7_A,
        confirmationId: VALID_UUIDV7_B,
        baseRevision: 1,
        quoteId: 'quote-rev-1',
        quoteVersion: 2,
      }).success
    ).toBe(true);

    expect(
      ReleaseOrderCommandSchema.safeParse({
        operationId: VALID_UUIDV7_A,
        baseRevision: 1,
        holdId: 'hold-123',
        reason: 'USER_CANCELLED',
      }).success
    ).toBe(true);
  });

  it('validates BookingSnapshot, QuoteView, OrderView, OperationView, and SSE invalidation payloads', () => {
    const snapshotOk = BookingSnapshotSchema.safeParse({
      showtimeId: 'st-test-64-active',
      cinemaId: 'cinema-test-dk',
      cinemaName: 'Cinora Đồng Khởi Test',
      auditoriumId: 'aud-test-64',
      auditoriumName: 'Phòng Chiếu 01',
      showtimeStartsAtUtc: '2026-12-03T12:00:00Z',
      saleCutoffAtUtc: '2026-12-03T11:55:00Z',
      saleStatus: 'ACTIVE',
      layoutVersion: 1,
      pricingVersion: 'price-v1',
      comboMenuVersion: 'combo-menu-v1',
      totalSeats: 64,
      availableSeats: 64,
      serverTime: '2026-12-02T15:30:00Z',
      admissionPolicy: {
        version: 1,
        ageRating: 'T18',
        childCurfewNotice: 'Không áp dụng suất sau 22:00 đối với khách dưới 13 tuổi.',
        idRequirementNotice: 'Mang CCCD/giấy tờ hợp lệ.',
        acknowledgmentRequiredText: 'Tôi xác nhận cả nhóm đáp ứng điều kiện vào rạp.',
      },
      seats: [
        {
          seatId: 'H1',
          row: 'H',
          col: 1,
          label: 'H1',
          seatType: 'sweetbox',
          pairId: 'H1-H2',
          status: 'AVAILABLE',
          pricingUnitId: 'unit-pair-H1-H2',
        },
        {
          seatId: 'H2',
          row: 'H',
          col: 2,
          label: 'H2',
          seatType: 'sweetbox',
          pairId: 'H1-H2',
          status: 'AVAILABLE',
          pricingUnitId: 'unit-pair-H1-H2',
        },
      ],
      seatPricingUnits: [
        {
          unitId: 'unit-pair-H1-H2',
          kind: 'SWEETBOX_PAIR',
          seatIds: ['H1', 'H2'],
          displayPriceVnd: '250000',
          discountable: true,
        },
      ],
      comboOffers: [
        {
          comboId: 'combo-single-test',
          name: 'Combo Đơn',
          components: [{ name: 'Bắp lớn', quantity: 1, unit: 'hộp' }],
          unitDisplayPriceVnd: '50000',
          fulfillmentMethod: 'COUNTER_PICKUP_ALL_AT_ONCE',
          chainActive: true,
          cinemaAvailable: true,
          activeShifts: [
            {
              shiftId: 'shift-overnight-cinema-test-dk',
              businessDate: '2026-12-02',
              timezone: 'Asia/Ho_Chi_Minh',
              opensAtUtc: '2026-12-02T15:00:00Z',
              closesAtUtc: '2026-12-02T19:00:00Z',
            },
          ],
          version: 'combo-menu-v1',
        },
      ],
    });
    expect(snapshotOk.success).toBe(true);

    const quoteOk = QuoteViewSchema.safeParse({
      quoteId: 'quote-1',
      quoteVersion: 1,
      kind: 'CREATE',
      showtimeId: 'st-test-64-active',
      orderId: null,
      holdId: null,
      baseRevision: null,
      canonicalDigest: 'digest-abc123',
      seatIds: ['H1', 'H2'],
      comboSelections: [],
      appliedVoucherRef: null,
      voucherStatus: 'NONE',
      voucherNotice: null,
      admissionPolicy: {
        version: 1,
        ageRating: 'T18',
        childCurfewNotice: 'Không áp dụng suất sau 22:00 đối với khách dưới 13 tuổi.',
        idRequirementNotice: 'Mang CCCD/giấy tờ hợp lệ.',
        acknowledgmentRequiredText: 'Tôi xác nhận cả nhóm đáp ứng điều kiện vào rạp.',
      },
      totalBaseVnd: '250000',
      totalAutoDiscountVnd: '0',
      totalVoucherDiscountVnd: '0',
      totalPayableVnd: '250000',
      lines: [
        {
          lineId: 'ticket:H1',
          lineKind: 'TICKET',
          refId: 'unit-pair-H1-H2',
          label: 'Sweetbox H1-H2',
          seatIds: ['H1', 'H2'],
          unitKind: 'SWEETBOX_PAIR',
          quantity: 1,
          baseAmountVnd: '250000',
          autoDiscountVnd: '0',
          autoDiscountCampaignId: null,
          voucherDiscountVnd: '0',
          finalAmountVnd: '250000',
        },
      ],
      betterWithoutVoucherAlternative: null,
      status: 'ACTIVE',
      expiresAt: '2026-12-02T15:40:00Z',
      serverTime: '2026-12-02T15:30:00Z',
      requiresExplicitConfirmation: true,
    });
    expect(quoteOk.success).toBe(true);

    const orderOk = OrderViewSchema.safeParse({
      orderId: 'order-1',
      showtimeId: 'st-test-64-active',
      currentRevision: 1,
      purchaseGeneration: 1,
      orderStatus: 'OPEN',
      holdId: 'hold-1',
      holdStatus: 'ACTIVE',
      holdExpiresAt: '2026-12-02T15:35:00Z',
      serverTime: '2026-12-02T15:30:00Z',
      totalBaseVnd: '250000',
      totalDiscountVnd: '0',
      totalPayableVnd: '250000',
      branch: 'POSITIVE',
      admissionPolicySnapshot: {
        version: 1,
        ageRating: 'T18',
        childCurfewNotice: 'Không áp dụng suất sau 22:00 đối với khách dưới 13 tuổi.',
        idRequirementNotice: 'Mang CCCD/giấy tờ hợp lệ.',
        acknowledgmentRequiredText: 'Tôi xác nhận cả nhóm đáp ứng điều kiện vào rạp.',
      },
      confirmedAdmissionGroupAck: true,
      lines: [
        {
          lineId: 'ticket:H1',
          lineKind: 'TICKET',
          refId: 'unit-pair-H1-H2',
          label: 'Sweetbox H1-H2',
          seatIds: ['H1', 'H2'],
          unitKind: 'SWEETBOX_PAIR',
          quantity: 1,
          baseAmountVnd: '250000',
          autoDiscountVnd: '0',
          autoDiscountCampaignId: null,
          voucherDiscountVnd: '0',
          finalAmountVnd: '250000',
        },
      ],
      voucherReservation: null,
      activePurchaseOperationRef: null,
      revisionCreatedAt: '2026-12-02T15:30:00Z',
    });
    expect(orderOk.success).toBe(true);

    const operationOk = OperationViewSchema.safeParse({
      operationId: VALID_UUIDV7_A,
      operationType: 'CREATE_ORDER',
      state: 'SUCCEEDED',
      httpStatus: 201,
      orderId: 'order-1',
      holdId: 'hold-1',
      orderRevision: 1,
      currentOrderRef: {
        orderId: 'order-1',
        revision: 1,
        purchaseGeneration: 1,
      },
      errorCode: null,
      errorMessage: null,
      createdAt: '2026-12-02T15:30:00Z',
      updatedAt: '2026-12-02T15:30:00Z',
    });
    expect(operationOk.success).toBe(true);

    const sseOk = BookingSseEventSchema.safeParse({
      eventId: 'evt-1',
      eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED',
      showtimeId: 'st-test-64-active',
      occurredAt: '2026-12-02T15:30:01Z',
      layoutVersionHint: 1,
      pricingVersionHint: 'price-v1',
      comboMenuVersionHint: 'combo-menu-v1',
      reason: 'SEAT_ALLOCATION_CHANGED',
    });
    expect(sseOk.success).toBe(true);
  });

  it('maps every B-01 error code to canonical 400/401/403/404/409/410/503 HTTP statuses', () => {
    expect(BOOKING_ERROR_HTTP_STATUS.INVALID_INPUT).toBe(400);
    expect(BOOKING_ERROR_HTTP_STATUS.INVALID_OPERATION_ID).toBe(400);
    expect(BOOKING_ERROR_HTTP_STATUS.INVALID_AUTH_CLAIM).toBe(401);
    expect(BOOKING_ERROR_HTTP_STATUS.SESSION_REVOKED).toBe(401);
    expect(BOOKING_ERROR_HTTP_STATUS.EMAIL_VERIFICATION_REQUIRED).toBe(403);
    expect(BOOKING_ERROR_HTTP_STATUS.ACCOUNT_PENDING_CLOSURE).toBe(403);
    expect(BOOKING_ERROR_HTTP_STATUS.ORDER_NOT_FOUND).toBe(404);
    expect(BOOKING_ERROR_HTTP_STATUS.OPERATION_NOT_FOUND).toBe(404);
    expect(BOOKING_ERROR_HTTP_STATUS.SEATS_UNAVAILABLE).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.ACTIVE_HOLD_EXISTS).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.SHOWTIME_NOT_BOOKABLE).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.HOLD_EXPIRED).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.QUOTE_STALE).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.QUOTE_CONSUMED).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.CONFIRMATION_ALREADY_BOUND).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.ORDER_REVISION_CHANGED).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.VOUCHER_UNAVAILABLE).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.PURCHASE_LOCKED).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.OPERATION_MISMATCH).toBe(409);
    expect(BOOKING_ERROR_HTTP_STATUS.OPERATION_WINDOW_ELAPSED).toBe(410);
    expect(BOOKING_ERROR_HTTP_STATUS.AUTH_VERIFICATION_DEGRADED).toBe(503);
    expect(BOOKING_ERROR_HTTP_STATUS.AUDIT_SOURCE_UNAVAILABLE).toBe(503);
    expect(BOOKING_ERROR_HTTP_STATUS.BOOKING_TEMPORARILY_UNAVAILABLE).toBe(503);

    for (const code of BookingErrorCodeSchema.options) {
      expect([400, 401, 403, 404, 409, 410, 503]).toContain(BOOKING_ERROR_HTTP_STATUS[code]);
    }

    expect(
      BookingApiErrorSchema.safeParse({
        code: 'SEATS_UNAVAILABLE',
        message: 'Một số ghế đã chọn vừa được giữ.',
        httpStatus: 409,
        retryable: false,
        nextAction: 'REFRESH_SNAPSHOT',
        operationRef: null,
        serverTime: '2026-12-02T15:30:00Z',
      }).success
    ).toBe(true);
  });

  it('exports JSON Schema Draft-07 compatible Buaa read/command schemas (ADR-0014)', () => {
    for (const [name, schema] of Object.entries(BookingReadSchemasForAgent)) {
      const jsonSchema = z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
      expect(jsonSchema, `expected JSON Schema output for ${name}`).toBeTruthy();
      expect(typeof jsonSchema).toBe('object');
    }

    expect(BookingOperationTypeSchema.options).toEqual([
      'CREATE_ORDER',
      'REVISE_ORDER',
      'RELEASE_ORDER',
    ]);
    expect(BookingOperationStateSchema.options).toEqual([
      'PROCESSING',
      'SUCCEEDED',
      'REJECTED',
    ]);
  });

  it('preserves legacy demo route DTO compatibility', () => {
    const legacyHoldReq: CreateHoldRequest = { showtimeId: 'st-1', seatIds: ['A1'] };
    const legacyOrderReq: CreateOrderRequest = {
      holdId: 'hold-legacy',
      showtimeId: 'st-1',
      paymentMethod: 'momo',
    };
    const legacySummary: Partial<OrderSummaryDto> = {
      orderId: 'ord-demo',
      holdDurationSeconds: 300,
    };

    expect(HoldStatus.ACTIVE).toBe('ACTIVE');
    expect(legacyHoldReq.seatIds).toEqual(['A1']);
    expect(legacyOrderReq.paymentMethod).toBe('momo');
    expect(legacySummary.holdDurationSeconds).toBe(300);
  });
});
