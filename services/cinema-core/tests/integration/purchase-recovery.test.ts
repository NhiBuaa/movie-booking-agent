import { describe, expect, it } from 'vitest';
import { PurchaseResumeRequestSchema, PurchaseViewSchema } from '../../../../packages/contracts/src/booking/order-payment.ts';
import {
  createOrderPaymentFixture, noCollectionEffects, noPaymentEffects, paymentIds, paymentTimes, registerPaymentCases,
} from '../fixtures/order-payment.ts';
import type { ObservePaymentCase, PreparedPaymentCase } from '../fixtures/order-payment.ts';

const original = {
  purchaseRef: paymentIds.purchaseRef, merchantRef: paymentIds.merchantRef, holdExpiresAt: paymentTimes.holdExpiresAt,
};
const preparedEffects = { ...noCollectionEffects, attempts: 1, zeroHandoffs: 0 };
const publishedEffects = { ...preparedEffects, egressGrants: 1, vnpayPublications: 1 };
const linkedOperations = {
  winningOperationId: paymentIds.operationId,
  operationRefs: {
    [paymentIds.operationId]: paymentIds.purchaseRef,
    [paymentIds.secondOperationId]: paymentIds.purchaseRef,
    [paymentIds.thirdOperationId]: paymentIds.purchaseRef,
  },
};

const cases: readonly PreparedPaymentCase[] = [
  {
    name: 'H1 only an eligible POST resume publishes the prepared VNPAY purchase once',
    setup: 'Drop the start response after PREPARED_UNSENT commits, before any reservation or URL publication.',
    actions: [
      'GET operation.', 'GET purchase repeatedly.', 'Exact POST start replay.',
      'Race two POST resumes with current authorization and original revision/generation.',
    ],
    expected: {
      ...original, outcomes: ['PREPARED_UNSENT', 'PREPARED_UNSENT', 'PREPARED_UNSENT', 'AWAITING_PROVIDER'],
      effects: publishedEffects, purchaseCount: 1, egressGrantsAfterSteps: [0, 0, 0, 1],
      attemptsAfterSteps: [1, 1, 1, 1],
    },
  },
  {
    name: 'H1 possible VNPAY publication survives lost response, GET and POST resume',
    setup: 'Observe one URL publication at the boundary, then drop the response and withhold the publication ACK from Core.',
    actions: ['Lookup; contribute a merchant NOT_FOUND result.', 'POST resume.', 'Replay with changed channel; then let B-06 recover.'],
    expected: {
      ...original, outcomes: ['UNKNOWN', 'UNKNOWN', 'OPERATION_MISMATCH'], purchaseLocked: true,
      effects: { attempts: 1, egressGrants: 1, vnpayPublications: 1, momoCreates: 0, zeroHandoffs: 0 },
      purchaseCount: 1, egressGrantsAfterSteps: [1, 1, 1], attemptStillOpen: true,
    },
  },
  {
    name: 'H1 loss after dispatch reservation does not prove that a first egress is still safe',
    setup: 'Lose the worker after reservation with no publication observed and no durable proof of definitely unsent.',
    actions: ['GET purchase after restart.', 'POST resume and run a B-06 lookup returning NOT_FOUND.'],
    expected: {
      ...original, outcomes: ['UNKNOWN', 'UNKNOWN'], purchaseLocked: true,
      effects: { attempts: 1, egressGrants: 1, vnpayPublications: 0, momoCreates: 0, zeroHandoffs: 0 },
      purchaseCount: 1, egressGrantsAfterSteps: [1, 1], attemptStillOpen: true,
    },
  },
  {
    name: 'H1 ZERO rejects merchant resume',
    setup: 'Accept one eligible ZERO purchase, then use its reference with a syntactically valid resume body.',
    actions: ['POST resume and inspect the internal handoff.'],
    expected: { outcomes: ['DENIED'], purchaseCount: 1, effectiveZeroHandoffs: 1, effects: noCollectionEffects },
  },
  ...[
    'exactly at the original hold deadline', 'after the original hold deadline',
    'exactly at T', 'after T', 'when the show is pending cancellation',
    'when the bound source is verifiably ineligible', 'when the bound profile is verifiably disabled',
  ].map((boundary): PreparedPaymentCase => ({
    name: `H2 closes a definitely unsent attempt ${boundary}`,
    setup: `Start PREPARED_UNSENT. Hold the first-egress check until ${boundary}. Isolate the T check in the fixture when required.`,
    actions: ['POST resume.', 'Read the committed terminal outcome and repeat the exact original start.'],
    expected: {
      ...original, outcomes: ['CLOSED_UNSENT', 'CLOSED_UNSENT'], purchaseCount: 1, effects: preparedEffects,
      purchaseLocked: false, attemptStillOpen: false, attemptsAfterSteps: [1, 1], egressGrantsAfterSteps: [0, 0],
    },
  })),
  ...[
    ['source read temporarily unavailable', 'BOOKING_TEMPORARILY_UNAVAILABLE'],
    ['profile validity temporarily unverifiable', 'BOOKING_TEMPORARILY_UNAVAILABLE'],
    ['current session revoked', 'SESSION_REVOKED'],
    ['assertion has expired', 'DENIED'],
    ['Identity cannot verify current authority', 'AUTH_VERIFICATION_DEGRADED'],
    ['wrong owner', 'ORDER_NOT_FOUND'],
  ].map(([condition, result]): PreparedPaymentCase => ({
    name: `H2 withholds first egress while ${condition}`,
    setup: `Keep PREPARED_UNSENT and the Q1 window open, then inject ${condition}.`,
    actions: ['Try POST resume.', 'Read as an eligible owner after the lookup dependency recovers.'],
    expected: {
      ...original, outcomes: [result, 'PREPARED_UNSENT'], effects: preparedEffects,
      purchaseCount: 1, purchaseLocked: true, attemptStillOpen: true,
    },
  })),
  {
    name: 'H2 source audit failure prevents first egress and leaves a terminal decision pending',
    setup: 'Reach the hold deadline after committing PREPARED_UNSENT. Make the required source audit unwritable.',
    actions: ['Try POST resume.', 'Read the purchase and lock before audit storage recovers.'],
    expected: {
      ...original, outcomes: ['AUDIT_SOURCE_UNAVAILABLE', 'PREPARED_UNSENT'], effects: preparedEffects,
      purchaseCount: 1, purchaseLocked: true, attemptStillOpen: true,
    },
  },
  {
    name: 'H2 starts a new generation only after observing the closed one and meeting FR-09',
    setup: 'Invalidate the original profile before egress, with a still-active hold and another valid profile.',
    actions: [
      'POST resume to close the original. Read the terminal result.',
      'Replay the original start. Send an old generation with a fresh operation ID.',
      'Confirm the current generation and choose a verified option in a new POST start.',
    ],
    expected: {
      holdExpiresAt: paymentTimes.holdExpiresAt, outcomes: ['CLOSED_UNSENT', 'CLOSED_UNSENT', 'DENIED', 'AWAITING_PROVIDER'],
      effects: { attempts: 2, egressGrants: 1, momoCreates: 1, vnpayPublications: 0, zeroHandoffs: 0 },
      purchaseCount: 2, generation: 2, egressGrantsAfterSteps: [0, 0, 1], attemptsAfterSteps: [1, 1, 2],
    },
  },
  ...['just before', 'exactly at', 'just after'].map((when): PreparedPaymentCase => ({
    name: `H3 preserves winning and coalesced histories ${when} cleanupAfter`,
    setup: 'Use a winning ID and two coalesced IDs for one egress, with distinct canonical payloads and confirmation bindings.',
    actions: [
      `Run command cleanup ${when} max(issuedAt+24h, terminalAt+24h), racing the exact replay. Inspect command rows separately from mappings.`,
      'GET and exact POST every ID, reordering equivalent JSON fields. Check each outcome and reference.',
      'Change branch, option or snapshot in replays for each ID. Reuse an existing confirmation with another fresh operation ID.',
      'Try foreign-owner lookups for all linked IDs.',
    ],
    expected: {
      ...original, ...linkedOperations, outcomes: [when === 'just before' ? 'COMMAND_RETAINED' : 'COMMAND_CLEANED',
        'SAME_WINNER_AND_COALESCED_REFS', 'OPERATION_MISMATCH', 'CONFIRMATION_ALREADY_BOUND', 'OPERATION_NOT_FOUND'],
      effects: publishedEffects, purchaseCount: 1, egressGrantsAfterSteps: [1, 1, 1, 1],
    },
  })),
  {
    name: 'H4 an unresolved purchase survives start-command cleanup and hold expiry',
    setup: 'Use a possibly sent attempt with a linked voucher, terminal start command and no B-06 conclusion.',
    actions: ['Expire the hold and clean just the command record.', 'Look up every linked ID and exact replay.',
      'Try a new start; let B-06 look up the same attempt even after customer-session expiry.'],
    expected: {
      ...original, ...linkedOperations, outcomes: ['COMMAND_CLEANED', 'UNKNOWN', 'PURCHASE_LOCKED'],
      effects: { ...publishedEffects, collectionReconciliations: 1 }, purchaseCount: 1,
      attemptStillOpen: true, purchaseLocked: true, voucherId: paymentIds.voucherId,
    },
  },
  {
    name: 'H4 permitted terminal history cleanup cannot re-admit expired IDs or stale generations',
    setup: 'Use closed terminal history with no outstanding reconciliation, refund or Q107 obligation; allow history deletion under a synthetic retention policy.',
    actions: ['Clean command and eligible history.', 'GET a former associated ID and POST it outside admission.',
      'Submit the retired generation with a currently admissible operation ID. Verify effect deltas.'],
    expected: {
      outcomes: ['HISTORY_CLEANED', 'OPERATION_NOT_FOUND', 'OPERATION_WINDOW_ELAPSED', 'DENIED'],
      effects: noCollectionEffects,
    },
  },
  {
    name: 'V3 first admission can be retried only after Core establishes absence and eligibility',
    setup: 'Drop the initial request before any start. Keep the original ID and valid snapshot.',
    actions: ['Look up the original operation.', 'Verify absence and repeat the original POST under the current rules.'],
    expected: {
      ...original, outcomes: ['OPERATION_NOT_FOUND', 'AWAITING_PROVIDER'],
      effects: publishedEffects, purchaseCount: 1, attemptsAfterSteps: [0, 1],
    },
  },
  ...(['POSITIVE', 'ZERO'] as const).flatMap((branch) => [
    'edit commits before the start', 'cancellation commits before the start',
    'start commits before the edit', 'start commits before the cancellation',
  ].map((order): PreparedPaymentCase => {
    const startWins = order.startsWith('start');
    return {
      name: `V2 ${branch}: ${order}`,
      setup: `Race B-01 edit or B-08 abandon against ${branch} on the same snapshot from two authorized channels. An edit keeps total unchanged. For POSITIVE, use VNPAY.`,
      actions: [`Force ${order}.`, 'Read the resulting order; check that the losing command is not reapplied.'],
      expected: {
        holdExpiresAt: paymentTimes.holdExpiresAt,
        outcomes: startWins ? [branch === 'ZERO' ? 'ZERO_ACCEPTED' : 'AWAITING_PROVIDER', 'PURCHASE_LOCKED'] : ['DENIED'],
        effects: startWins && branch === 'POSITIVE' ? publishedEffects : noCollectionEffects,
        purchaseCount: Number(startWins), effectiveZeroHandoffs: Number(startWins && branch === 'ZERO'),
      },
    };
  })),
  ...(['POSITIVE', 'ZERO'] as const).map((branch): PreparedPaymentCase => ({
    name: `V2 ${branch} accepts an original active hold after T−5 following a valid reopening`,
    setup: 'Use T=11:08Z, hold granted at 11:00Z, hold deadline 11:05Z and a valid automatic discount. Pause and reopen the show at 11:04Z. For POSITIVE, use VNPAY.',
    actions: ['Try a fresh hold and a start while stopped.', 'Reopen and start the eligible original order after lock wait.'],
    expected: {
      outcomes: ['NEW_HOLD_DENIED', 'SHOWTIME_NOT_BOOKABLE', branch === 'ZERO' ? 'ZERO_ACCEPTED' : 'AWAITING_PROVIDER'],
      effects: branch === 'ZERO' ? noCollectionEffects : publishedEffects,
      purchaseCount: 1, effectiveZeroHandoffs: Number(branch === 'ZERO'),
      holdExpiresAt: paymentTimes.holdExpiresAt,
    },
  })),
];

export function registerPurchaseRecoveryTests(observe: ObservePaymentCase): void {
  registerPaymentCases(cases, observe);
}

describe('B-05 recovery isolated contract and fixture (T030)', () => {
  it('restricts POST resume input and keeps UNKNOWN views free of first-egress actions', () => {
    const fixture = createOrderPaymentFixture('POSITIVE');
    const order = fixture.b01.readOrder();
    const body = { expectedRevision: order.revision, expectedPurchaseGeneration: order.purchaseGeneration };
    expect(PurchaseResumeRequestSchema.parse(body)).toEqual(body);
    expect(PurchaseResumeRequestSchema.safeParse({ ...body, channelOptionRef: 'replacement' }).success).toBe(false);
    expect(PurchaseResumeRequestSchema.safeParse({ ...body, confirmationId: paymentIds.secondConfirmationId }).success).toBe(false);
    const unknown = {
      purchaseRef: paymentIds.purchaseRef, orderId: order.orderId, revision: order.revision,
      purchaseGeneration: order.purchaseGeneration, totalVnd: order.totalVnd, branch: 'POSITIVE',
      status: 'UNKNOWN', holdStatus: 'EXPIRED', holdExpiresAt: order.holdExpiresAt, serverTime: order.holdExpiresAt,
    };
    expect(PurchaseViewSchema.parse(unknown)).toEqual(unknown);
    expect(PurchaseViewSchema.safeParse({ ...unknown, nextAction: { kind: 'RESUME' } }).success).toBe(false);
  });

  it('can advance the clock across hold and command cleanup without mutating the frozen order', () => {
    const fixture = createOrderPaymentFixture('POSITIVE');
    const issuedAt = Number.parseInt(paymentIds.operationId.slice(0, 13).replace('-', ''), 16);
    expect(new Date(issuedAt).toISOString()).toBe(fixture.clock.now());
    const originalOrder = fixture.b01.readOrder();
    fixture.clock.set(paymentTimes.holdExpiresAt);
    expect(fixture.clock.now()).toBe(new Date(paymentTimes.holdExpiresAt).toISOString());
    fixture.clock.set(paymentTimes.cleanupAfter);
    expect(Date.parse(fixture.clock.now()) - issuedAt).toBe(24 * 60 * 60 * 1000);
    expect(fixture.b01.readOrder()).toEqual(originalOrder);
  });

  it('can inject an absent merchant query and an independent B-06 outcome without replaying effects', () => {
    const fixture = createOrderPaymentFixture('POSITIVE');
    fixture.b06.readOutcome.mockReturnValue('UNKNOWN');
    expect(fixture.merchant.lookup()).toBe('NOT_FOUND');
    expect(fixture.b06.readOutcome()).toBe('UNKNOWN');
    expect(fixture.observeEffects()).toEqual(noPaymentEffects);

    fixture.audit({ kind: 'TERMINAL', purchaseRef: paymentIds.purchaseRef });
    expect(fixture.audit).toHaveBeenCalledExactlyOnceWith({ kind: 'TERMINAL', purchaseRef: paymentIds.purchaseRef });
    expect(fixture.observeEffects()).toEqual({ ...noPaymentEffects, auditEvents: 1 });
  });
});
