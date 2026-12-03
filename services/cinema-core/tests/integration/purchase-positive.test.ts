import { describe, expect, it } from 'vitest';
import { PurchaseStartRequestSchema } from '../../../../packages/contracts/src/booking/order-payment.ts';
import {
  createOrderPaymentFixture, noCollectionEffects, paymentIds, paymentTimes, registerPaymentCases,
} from '../fixtures/order-payment.ts';
import type { ObservePaymentCase, PreparedPaymentCase } from '../fixtures/order-payment.ts';

const rejectedEffects = { ...noCollectionEffects, zeroHandoffs: 0 };
const rejectedCases = [
  ['no customer session', 'Remove the session from the confirmed POSITIVE request.', 'DENIED'],
  ['wrong owner', 'Use a valid session of another customer.', 'ORDER_NOT_FOUND'],
  ['revoked session', 'Revoke the owner SID after confirmation.', 'SESSION_REVOKED'],
  ['unverifiable session', 'Make current session evidence unavailable.', 'AUTH_VERIFICATION_DEGRADED'],
  ['unverified email', 'Use the owner with email verification missing.', 'EMAIL_VERIFICATION_REQUIRED'],
  ['account pending closure', 'Restrict the owner account before start.', 'ACCOUNT_PENDING_CLOSURE'],
  ['missing confirmation', 'Remove confirmationId from an otherwise valid request.', 'INVALID_INPUT'],
  ['same total, changed revision', 'Advance the order revision without changing 85000 VND.', 'ORDER_REVISION_CHANGED'],
  ['client amount differs', 'Add amountVnd=90000 to a request for an 85000 VND snapshot.', 'INVALID_INPUT'],
  ['combo unavailable', 'Mark the selected combo no longer supplied at purchase start.', 'DENIED'],
  ['voucher naturally expired', 'Advance to the voucher deadline while the hold is still active.', 'VOUCHER_UNAVAILABLE'],
  ['voucher already revoked', 'Apply an effective Q107 revocation before start.', 'VOUCHER_UNAVAILABLE'],
  ['voucher no longer eligible', 'Remove eligibility for the linked voucher from the source.', 'VOUCHER_UNAVAILABLE'],
  ['ZERO for a positive order', 'Send a structurally valid ZERO command against the 85000 VND order.', 'DENIED'],
  ['POSITIVE for a zero order', 'Send a structurally valid POSITIVE command against a 0 VND order.', 'DENIED'],
  ['one supported option', 'Verify only MoMo for 85000; select a stale VNPAY reference.', 'PAYMENT_OPTION_UNAVAILABLE'],
  ['neither option supports the amount', 'Use a 1 VND snapshot and options verified only for 85000.', 'PAYMENT_OPTION_UNAVAILABLE'],
  ['unverified capability', 'Select a profile with no verified evidence for the exact amount.', 'PAYMENT_OPTION_UNAVAILABLE'],
  ['foreign selection', 'Use a verified channel option bound to another revision or source.', 'PAYMENT_OPTION_UNAVAILABLE'],
] as const;

const cases: readonly PreparedPaymentCase[] = [
  ...rejectedCases.map(([name, setup, outcome]) => ({
    name: `V1 rejects ${name}`,
    setup,
    actions: ['Submit the start command and inspect recorded purchases and outbound effects.'],
    expected: { outcomes: [outcome], effects: rejectedEffects, purchaseCount: 0 },
  })),
  ...(['MOMO', 'VNPAY'] as const).map((provider): PreparedPaymentCase => ({
    name: `V1 ${provider} uses the still-valid snapshot after a public price change`,
    setup: `Keep revision 1 with 85000 VND, original allocation and hold. Raise public price. Only ${provider} has verified support for the exact snapshot total.`,
    actions: ['Read the order and options.', `Confirm the snapshot and submit POSITIVE with ${provider}.`,
      'Record the provider boundary and B-06 handoff. Leave financial settlement pending.'],
    expected: {
      outcomes: ['ORDER_VIEW', 'AWAITING_PROVIDER'],
      effects: {
        ...rejectedEffects, attempts: 1, egressGrants: 1,
        momoCreates: Number(provider === 'MOMO'), vnpayPublications: Number(provider === 'VNPAY'),
      },
      purchaseCount: 1, holdExpiresAt: paymentTimes.holdExpiresAt, totalVnd: '85000',
      revision: 1, allocationVnd: ['30000', '35000', '20000'], voucherId: paymentIds.voucherId,
      availableProviders: [provider], voucherUses: 0, ticketsIssued: 0,
    },
  })),
  {
    name: 'V1 hides options when no profile supports the exact amount',
    setup: 'Use a 1 VND order. Neither merchant is verified for that amount.',
    actions: ['Read the order and try a stale option.'],
    expected: {
      outcomes: ['ORDER_VIEW', 'PAYMENT_OPTION_UNAVAILABLE'], availableProviders: [],
      totalVnd: '1', effects: rejectedEffects, purchaseCount: 0, holdExpiresAt: paymentTimes.holdExpiresAt,
    },
  },
];

export function registerPositivePurchaseTests(observe: ObservePaymentCase): void {
  registerPaymentCases(cases, observe);
}

describe('B-05 POSITIVE isolated contract and fixture (T019)', () => {
  it('accepts the server-issued POSITIVE shape and rejects a client amount override', () => {
    const { request } = createOrderPaymentFixture('POSITIVE');
    expect(PurchaseStartRequestSchema.parse(request.positive)).toEqual(request.positive);
    expect(PurchaseStartRequestSchema.safeParse({ ...request.positive, amountVnd: '90000' }).success).toBe(false);
  });

  it('can represent higher published pricing without altering the original order snapshot', () => {
    const { b01 } = createOrderPaymentFixture('POSITIVE');
    const initial = b01.readOrder();
    b01.readOrder.mockReturnValueOnce({ ...initial, publishedPriceVnd: '95000' });
    expect(b01.readOrder()).toEqual({ ...initial, publishedPriceVnd: '95000', totalVnd: '85000' });
    expect(b01.readOrder()).toEqual(initial);
  });

  it('records MoMo and VNPAY boundary calls separately without cross-fixture state', () => {
    const momo = createOrderPaymentFixture('POSITIVE');
    const vnpay = createOrderPaymentFixture('POSITIVE');
    const syntheticAttempt = {
      purchaseRef: paymentIds.purchaseRef, attemptRef: paymentIds.attemptRef,
      merchantRef: paymentIds.merchantRef, totalVnd: '85000',
    };
    momo.recordAttempt(syntheticAttempt);
    momo.grantEgress(syntheticAttempt.purchaseRef);
    momo.merchant.createMoMo(syntheticAttempt);
    vnpay.merchant.publishVnpayUrl({ ...syntheticAttempt, merchantRef: 'fixture-vnpay-txn-ref' });

    expect(momo.merchant.createMoMo).toHaveBeenCalledExactlyOnceWith(syntheticAttempt);
    expect(vnpay.merchant.publishVnpayUrl).toHaveBeenCalledExactlyOnceWith({
      ...syntheticAttempt, merchantRef: 'fixture-vnpay-txn-ref',
    });
    expect(momo.observeEffects()).toMatchObject({ attempts: 1, egressGrants: 1, momoCreates: 1, vnpayPublications: 0 });
    expect(vnpay.observeEffects()).toMatchObject({ attempts: 0, egressGrants: 0, momoCreates: 0, vnpayPublications: 1 });
  });
});
