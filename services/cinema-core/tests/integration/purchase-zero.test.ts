import { describe, expect, it } from 'vitest';
import { PurchaseStartRequestSchema, PurchaseViewSchema } from '../../../../packages/contracts/src/booking/order-payment.ts';
import {
  assertPaymentCase, createOrderPaymentFixture, noZeroCollectionEffects, noPaymentEffects,
  paymentIds, paymentTimes, registerPaymentCases,
} from '../fixtures/order-payment.ts';
import type { ObservePaymentCase, PreparedPaymentCase } from '../fixtures/order-payment.ts';

const zeroSnapshot = {
  effects: noZeroCollectionEffects, totalVnd: '0', holdExpiresAt: paymentTimes.holdExpiresAt,
};
const recordedZero = {
  ...zeroSnapshot, purchaseCount: 1, effectiveZeroHandoffs: 1, purchaseRef: paymentIds.purchaseRef,
};
const noZeroStart = {
  ...zeroSnapshot, effects: { ...noZeroCollectionEffects, zeroHandoffs: 0 },
  purchaseCount: 0, effectiveZeroHandoffs: 0, voucherUses: 0, ticketsIssued: 0,
};

const cases: readonly PreparedPaymentCase[] = [
  {
    name: 'V4 viewing a zero total does not start a purchase',
    setup: 'Use a valid 0 VND snapshot, with both merchant profiles locked.',
    actions: ['Read the order twice without a ZERO confirmation.'],
    expected: { ...noZeroStart, outcomes: ['ORDER_VIEW', 'ORDER_VIEW'] },
  },
  {
    name: 'V4 rejects a ZERO start without its separate confirmation',
    setup: 'Use a valid 0 VND snapshot and omit confirmZero.',
    actions: ['Submit ZERO.'],
    expected: { ...noZeroStart, outcomes: ['INVALID_INPUT'] },
  },
  {
    name: 'SC-02 blocks a new ZERO start when required audit cannot be made durable',
    setup: 'Keep customer, order and coupon eligible, but make the mandatory source audit unwritable.',
    actions: ['Confirm and submit ZERO.'],
    expected: { ...noZeroStart, outcomes: ['AUDIT_SOURCE_UNAVAILABLE'] },
  },
  ...(['automatic discount', 'voucher'] as const).map((discount): PreparedPaymentCase => ({
    name: `V4 accepts a separately confirmed ZERO purchase with ${discount} and both merchants locked`,
    setup: `Use a 0 VND order with ${discount}; at B-06 record time all original rights are valid.`,
    actions: ['Submit separately confirmed ZERO.', 'Read the pending result.', 'Record the eligible result through B-06.'],
    expected: {
      ...recordedZero, outcomes: ['ZERO_ACCEPTED', 'ZERO_ACCEPTED', 'PURCHASED'],
      voucherId: discount === 'voucher' ? paymentIds.voucherId : null,
      voucherUses: Number(discount === 'voucher'),
    },
  })),
  {
    name: 'V4 lost response before commit leaves an eligible exact retry as the first start',
    setup: 'Interrupt the original ZERO request before any durable start and prove that no start occurred.',
    actions: ['Look up the original operation.', 'Repeat the exact request from another authorized channel.'],
    expected: { ...recordedZero, outcomes: ['OPERATION_NOT_FOUND', 'ZERO_ACCEPTED'], voucherUses: 0, ticketsIssued: 0 },
  },
  ...(['ZERO_ACCEPTED', 'PURCHASED', 'CLOSED_UNPAID'] as const).map((state): PreparedPaymentCase => ({
    name: `V4 preserves ${state} on cross-channel lookup and retries after a lost response`,
    setup: `Commit ZERO then drop its response. Set B-06 to ${state}. For CLOSED_UNPAID let the voucher expire while hold remains valid.`,
    actions: [
      'Look up from another authorized channel.', 'Repeat the original ID and confirmation.',
      'Submit a second ID and confirmation for the original generation.',
    ],
    expected: { ...recordedZero, outcomes: [state, state, state], voucherUses: Number(state === 'PURCHASED') },
  })),
  ...[
    'exactly at the original hold deadline',
    'after the original hold deadline',
    'exactly at the original voucher deadline while the hold remains active',
    'after the original voucher deadline while the hold remains active',
    'after the source reports invalid discount eligibility',
    'after one seat of the reserved Sweetbox pair is lost',
  ].map((boundary): PreparedPaymentCase => ({
    name: `V4 B-06 rechecks eligibility ${boundary}`,
    setup: `Accept eligible ZERO, then ask B-06 to record the result ${boundary}.`,
    actions: ['Record the B-06 outcome and replay the original confirmation.'],
    expected: {
      ...recordedZero, outcomes: ['CLOSED_UNPAID', 'CLOSED_UNPAID'], voucherUses: 0, ticketsIssued: 0,
    },
  })),
];

export function registerZeroPurchaseTests(observe: ObservePaymentCase): void {
  registerPaymentCases(cases, observe);
}

describe('B-05 ZERO isolated contract and fixture (T027)', () => {
  it('R21 rejects a merchant lookup during a read-only ZERO flow', () => {
    const fixture = createOrderPaymentFixture('ZERO');
    const viewOnly = cases[0];
    const observed = {
      outcomes: ['ORDER_VIEW', 'ORDER_VIEW'], effects: fixture.observeEffects(),
      totalVnd: fixture.b01.readOrder().totalVnd, holdExpiresAt: fixture.b01.readOrder().holdExpiresAt,
      purchaseCount: 0, effectiveZeroHandoffs: 0, voucherUses: 0, ticketsIssued: 0,
    };
    expect(() => assertPaymentCase(viewOnly, observed)).not.toThrow();
    expect(fixture.merchant.lookup()).toBe('NOT_FOUND');
    expect(() => assertPaymentCase(viewOnly, { ...observed, effects: fixture.observeEffects() }))
      .toThrow(/merchantLookups/);
  });

  it('requires confirmZero and rejects merchant data in the command and ZERO view', () => {
    const { request, b01 } = createOrderPaymentFixture('ZERO');
    const order = b01.readOrder();
    expect(PurchaseStartRequestSchema.parse(request.zero)).toEqual(request.zero);
    expect(PurchaseStartRequestSchema.safeParse({ ...request.zero, confirmZero: undefined }).success).toBe(false);
    expect(PurchaseStartRequestSchema.safeParse({ ...request.zero, channelOptionRef: 'fixture-momo-option' }).success).toBe(false);

    const pending = {
      orderId: order.orderId, purchaseRef: paymentIds.purchaseRef, branch: 'ZERO', status: 'ZERO_ACCEPTED',
      totalVnd: order.totalVnd, revision: order.revision, purchaseGeneration: order.purchaseGeneration,
      holdStatus: order.holdStatus, holdExpiresAt: order.holdExpiresAt, serverTime: paymentTimes.now,
    };
    expect(PurchaseViewSchema.parse(pending)).toEqual(pending);
    expect(PurchaseViewSchema.safeParse({ ...pending, nextAction: { kind: 'RESUME' } }).success).toBe(false);
  });

  it('exposes both seats and lets the fixture inject a lost Sweetbox right at the B-06 boundary', () => {
    const fixture = createOrderPaymentFixture('ZERO');
    const original = fixture.b01.readOrder();
    expect(original.availableSeatIds).toEqual(['fixture-sweetbox-left', 'fixture-sweetbox-right']);
    expect(fixture.b06.readOutcome()).toBe('PENDING');
    fixture.b01.readOrder.mockReturnValueOnce({ ...original, availableSeatIds: ['fixture-sweetbox-left'] });
    fixture.b06.readOutcome.mockReturnValueOnce('CLOSED_UNPAID');
    expect(fixture.b01.readOrder().availableSeatIds).toEqual(['fixture-sweetbox-left']);
    expect(fixture.b06.readOutcome()).toBe('CLOSED_UNPAID');
    expect(fixture.b01.readOrder()).toEqual(original);
    expect(fixture.observeEffects()).toEqual(noPaymentEffects);
  });

  it('observes raw handoff deliveries separately from collection effects', () => {
    const fixture = createOrderPaymentFixture('ZERO');
    const handoff = { purchaseRef: paymentIds.purchaseRef, orderId: paymentIds.orderId, revision: 1, purchaseGeneration: 1 };
    fixture.b06.handoffZero(handoff);
    fixture.b06.handoffZero(handoff);
    expect(fixture.b06.handoffZero.mock.calls).toEqual([[handoff], [handoff]]);
    expect(fixture.observeEffects()).toEqual({ ...noPaymentEffects, zeroHandoffs: 2 });
  });
});
