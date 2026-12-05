import { describe, expect, it } from 'vitest';
import { PurchaseResumeRequestSchema, PurchaseViewSchema } from '../../../../packages/contracts/src/booking/order-payment.ts';
import {
  assertPaymentCase, createOrderPaymentFixture, noCollectionEffects, noPaymentEffects, noZeroCollectionEffects,
  paymentIds, paymentTimes, registerPaymentCases,
} from '../fixtures/order-payment.ts';
import type {
  ObservePaymentCase, OperationHistoryObservation, OrderStateObservation, PreparedPaymentCase, TerminalAuditObservation,
} from '../fixtures/order-payment.ts';

const original = {
  purchaseRef: paymentIds.purchaseRef, merchantRef: paymentIds.merchantRef, holdExpiresAt: paymentTimes.holdExpiresAt,
};
const preparedEffects = { ...noCollectionEffects, attempts: 1, zeroHandoffs: 0 };
const publishedEffects = { ...preparedEffects, egressGrants: 1, vnpayPublications: 1 };
const heldSeats = [paymentIds.sweetboxLeft, paymentIds.sweetboxRight].map((seatId) => ({
  seatId, effectiveHoldId: paymentIds.holdId,
}));
const releasedSeats = heldSeats.map((seat) => ({ ...seat, effectiveHoldId: null }));
const reservedVoucher = {
  id: paymentIds.voucherId, expiresAt: paymentTimes.voucherExpiresAt, state: 'RESERVED',
  reservedOrderId: paymentIds.orderId, reservedPurchaseRef: null,
} as const;
const releasedVoucher = { ...reservedVoucher, state: 'RELEASED', reservedOrderId: null } as const;
const positiveOrder: OrderStateObservation = {
  revision: 1, generation: 1,
  snapshot: { digest: 'fixture-confirmed-snapshot', totalVnd: '85000', allocationVnd: ['30000', '35000', '20000'] },
  hold: { id: paymentIds.holdId, expiresAt: paymentTimes.holdExpiresAt, status: 'ACTIVE' },
  seatRights: heldSeats, voucher: reservedVoucher,
};
const zeroOrder: OrderStateObservation = {
  ...positiveOrder, snapshot: { ...positiveOrder.snapshot, totalVnd: '0', allocationVnd: ['0', '0', '0'] },
};
const terminalAtSource = {
  orderId: paymentIds.orderId, purchaseRef: paymentIds.purchaseRef, revision: 1, generation: 1,
  outcome: 'CLOSED_UNSENT', durableAtSource: true,
} as const;

const closureCases = [
  ['exactly at the original hold deadline', 'HOLD_EXPIRED'],
  ['after the original hold deadline', 'HOLD_EXPIRED'],
  ['exactly at T', 'SHOWTIME_REACHED'],
  ['after T', 'SHOWTIME_REACHED'],
  ['when the show is pending cancellation', 'SHOWTIME_STOPPED'],
  ['when the bound voucher source is verifiably ineligible', 'SOURCE_INELIGIBLE'],
  ['when the bound profile is verifiably disabled with no eligible replacement', 'PROFILE_DISABLED'],
] as const;

function orderAfterClosure(reason: TerminalAuditObservation['reason']): OrderStateObservation {
  if (reason === 'HOLD_EXPIRED') {
    return {
      ...positiveOrder, hold: { ...positiveOrder.hold, status: 'EXPIRED' }, seatRights: releasedSeats,
      voucher: { ...releasedVoucher, state: 'EXPIRED' },
    };
  }
  if (reason === 'SOURCE_INELIGIBLE') {
    return { ...positiveOrder, voucher: { ...releasedVoucher, state: 'INELIGIBLE' } };
  }
  return positiveOrder;
}

const linkedOperationInputs = [
  {
    operationId: paymentIds.operationId, confirmationId: paymentIds.confirmationId,
    canonicalDigest: 'fixture-digest-winner', originalOutcome: 'STARTED', field: 'branch',
    newOperationId: '01a240b6-0380-7000-8000-000000000001',
  },
  {
    operationId: paymentIds.secondOperationId, confirmationId: paymentIds.secondConfirmationId,
    canonicalDigest: 'fixture-digest-first-coalesced', originalOutcome: 'COALESCED', field: 'channelOptionRef',
    newOperationId: '01a240b6-0380-7000-8000-000000000002',
  },
  {
    operationId: paymentIds.thirdOperationId, confirmationId: paymentIds.thirdConfirmationId,
    canonicalDigest: 'fixture-digest-second-coalesced', originalOutcome: 'COALESCED', field: 'snapshotDigest',
    newOperationId: '01a240b6-0380-7000-8000-000000000003',
  },
] as const;

function expectedHistory(
  cleanup: 'COMMAND_RETAINED' | 'COMMAND_CLEANED' | 'HISTORY_CLEANED',
  purchaseState: 'AWAITING_PROVIDER' | 'UNKNOWN' | 'CLOSED_UNPAID',
): readonly OperationHistoryObservation[] {
  return linkedOperationInputs.map(({ operationId, confirmationId, canonicalDigest, originalOutcome, field, newOperationId }) => {
    const binding = { subject: paymentIds.owner, operationId, confirmationId };
    const mapping = {
      ...binding, operationType: 'PURCHASE_START', canonicalVersion: 1, canonicalDigest, originalOutcome,
      orderId: paymentIds.orderId, revision: 1, generation: 1, purchaseRef: paymentIds.purchaseRef,
    } as const;
    const retainedResult = { originalOutcome, purchaseRef: mapping.purchaseRef, purchaseState };
    const record = {
      operationId, commandRecordBeforeCleanup: true, mappingBeforeCleanup: mapping,
      foreignOwnerLookup: { code: 'OPERATION_NOT_FOUND' },
    } as const;
    if (cleanup === 'HISTORY_CLEANED') {
      return {
        ...record, commandRecordAfterCleanup: false, mappingAfterCleanup: null, bindingAfterCleanup: null,
        lookup: { code: 'OPERATION_NOT_FOUND' }, exactReplay: { code: 'OPERATION_WINDOW_ELAPSED' },
        changedPayload: { field, result: { code: 'OPERATION_WINDOW_ELAPSED' } },
      };
    }
    return {
      ...record, commandRecordAfterCleanup: cleanup === 'COMMAND_RETAINED',
      mappingAfterCleanup: mapping, bindingAfterCleanup: binding,
      lookup: retainedResult, exactReplay: retainedResult, changedPayload: { field, result: { code: 'OPERATION_MISMATCH' } },
      reuseConfirmation: { newOperationId, result: { code: 'CONFIRMATION_ALREADY_BOUND' } },
    };
  });
}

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
    expected: { outcomes: ['DENIED'], purchaseCount: 1, effectiveZeroHandoffs: 1, effects: noZeroCollectionEffects },
  },
  ...closureCases.map(([boundary, reason]): PreparedPaymentCase => ({
    name: `H2 closes a definitely unsent attempt ${boundary}`,
    setup: `Start PREPARED_UNSENT. Resume ${boundary}. For the T boundaries, inject T at 11:02Z so hold and voucher are still active. For the other non-expiry cases, keep the clock before the voucher deadline.`,
    actions: ['POST resume.', 'Read the durable audit, order snapshot, effective seat and voucher rights and lock. Repeat the exact start. Probe eligibility to confirm a fresh purchase.'],
    expected: {
      ...original, outcomes: ['CLOSED_UNSENT', 'CLOSED_UNSENT'], purchaseCount: 1, effects: preparedEffects,
      purchaseLocked: false, attemptStillOpen: false, attemptsAfterSteps: [1, 1], egressGrantsAfterSteps: [0, 0],
      eligibleToConfirmNewPurchase: false, orderState: orderAfterClosure(reason),
      terminalAudits: [{ ...terminalAtSource, reason }],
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
      eligibleToConfirmNewPurchase: false, terminalAudits: [],
    },
  })),
  {
    name: 'H2 source audit failure prevents first egress and leaves a terminal decision pending',
    setup: 'Reach the hold deadline after committing PREPARED_UNSENT. Make the required source audit unwritable.',
    actions: ['Try POST resume.', 'Read the purchase and lock before audit storage recovers.'],
    expected: {
      ...original, outcomes: ['AUDIT_SOURCE_UNAVAILABLE', 'PREPARED_UNSENT'], effects: preparedEffects,
      purchaseCount: 1, purchaseLocked: true, attemptStillOpen: true,
      eligibleToConfirmNewPurchase: false, terminalAudits: [],
    },
  },
  {
    name: 'H2/H4 starts a new generation only after observing the closed one and meeting FR-09',
    setup: 'Invalidate the original profile before egress, with a still-active hold and another valid profile.',
    actions: [
      'POST resume to close the original. Read the terminal result, durable audit, purchase lock and current eligibility.',
      'Replay the original start. Send an old generation with a fresh operation ID.',
      'Confirm the current generation and choose a verified option in a new POST start.',
    ],
    expected: {
      holdExpiresAt: paymentTimes.holdExpiresAt, outcomes: ['CLOSED_UNSENT'],
      effects: { attempts: 2, egressGrants: 1, momoCreates: 1, vnpayPublications: 0, zeroHandoffs: 0 },
      purchaseCount: 2, generation: 2, egressGrantsAfterSteps: [0, 0, 1], attemptsAfterSteps: [1, 1, 2],
      terminalAudits: [{ ...terminalAtSource, reason: 'PROFILE_DISABLED' }],
      eligibilityAfterClosure: { purchaseLocked: false, eligibleToConfirmNewPurchase: true },
      generationChecks: [
        {
          operationId: paymentIds.operationId, confirmationId: paymentIds.confirmationId, generation: 1,
          result: { disposition: 'REPLAY', purchaseRef: paymentIds.purchaseRef, state: 'CLOSED_UNSENT' },
        },
        {
          operationId: paymentIds.secondOperationId, confirmationId: paymentIds.secondConfirmationId, generation: 1,
          result: { disposition: 'REJECTED', reason: 'STALE_GENERATION' },
        },
        {
          operationId: paymentIds.thirdOperationId, confirmationId: paymentIds.thirdConfirmationId, generation: 2,
          result: { disposition: 'STARTED', purchaseRef: 'fixture-next-purchase', state: 'AWAITING_PROVIDER' },
        },
      ],
    },
  },
  ...['just before', 'exactly at', 'just after'].map((when): PreparedPaymentCase => ({
    name: `H3 preserves winning and coalesced histories ${when} cleanupAfter`,
    setup: 'Use the three linked operation inputs for one VNPAY egress. Record all command outcomes at the fixture start time. Keep their synthetic canonical digests and confirmation bindings distinct.',
    actions: [
      `Run command cleanup ${when} max(issuedAt+24h, terminalAt+24h), racing the exact replay. Inspect command rows separately from mappings.`,
      'GET and exact POST every ID, reordering equivalent JSON fields. Check each outcome and reference.',
      'Replay the winner as a structurally valid ZERO command, the first coalesced operation with a changed option, and the second with a changed snapshot. Keep each operation and confirmation ID.',
      'Retry each original confirmation with its fresh operation ID. Try foreign-owner lookups for all three IDs.',
    ],
    expected: {
      ...original, operationHistory: expectedHistory(when === 'just before' ? 'COMMAND_RETAINED' : 'COMMAND_CLEANED', 'AWAITING_PROVIDER'),
      effects: publishedEffects, purchaseCount: 1, egressGrantsAfterSteps: [1, 1, 1, 1],
    },
  })),
  {
    name: 'H4 an unresolved purchase survives start-command cleanup and hold expiry',
    setup: 'Use the three linked operation inputs with a possibly sent VNPAY attempt, linked voucher, terminal start commands and no B-06 conclusion.',
    actions: [
      'Expire the hold and clean just the command records.',
      'Exercise the same per-ID lookup, replay, changed payload, confirmation reuse and ownership checks as H3.',
      'Try a new start; let B-06 query and reconcile the same attempt after customer-session expiry.',
    ],
    expected: {
      ...original, outcomes: ['PURCHASE_LOCKED'], operationHistory: expectedHistory('COMMAND_CLEANED', 'UNKNOWN'),
      effects: { ...publishedEffects, merchantLookups: 1, collectionReconciliations: 1 }, purchaseCount: 1,
      attemptStillOpen: true, purchaseLocked: true, voucherId: paymentIds.voucherId,
    },
  },
  {
    name: 'H4 permitted terminal history cleanup cannot re-admit expired IDs or stale generations',
    setup: 'Use closed terminal history for the three linked operations. Under a synthetic retention policy, allow deletion when outside admission and no reconciliation, refund or Q107 obligation remains.',
    actions: [
      'Clean the commands, mappings and bindings allowed by the synthetic policy.',
      'GET and POST every original ID outside admission, with exact and changed content. Also GET as another owner.',
      'Submit the retired generation with a currently admissible fresh ID and fresh confirmation. Verify effect deltas.',
    ],
    expected: {
      operationHistory: expectedHistory('HISTORY_CLEANED', 'CLOSED_UNPAID'), effects: noCollectionEffects,
      generationChecks: [
        {
          operationId: paymentIds.operationId, confirmationId: paymentIds.confirmationId, generation: 1,
          result: { disposition: 'REJECTED', reason: 'OPERATION_WINDOW_ELAPSED' },
        },
        {
          operationId: linkedOperationInputs[0].newOperationId,
          confirmationId: '01a240b6-0380-7000-8000-000000000004', generation: 1,
          result: { disposition: 'REJECTED', reason: 'STALE_GENERATION' },
        },
      ],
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
    const originalOrder = branch === 'ZERO' ? zeroOrder : positiveOrder;
    let orderAfterWinner = originalOrder;
    if (order.startsWith('edit')) {
      orderAfterWinner = {
        ...originalOrder, revision: 2,
        snapshot: {
          ...originalOrder.snapshot, digest: 'fixture-revised-snapshot',
          allocationVnd: branch === 'ZERO' ? originalOrder.snapshot.allocationVnd : ['32000', '35000', '18000'],
        },
      };
    }
    if (order.startsWith('cancellation')) {
      orderAfterWinner = {
        ...originalOrder, hold: { ...originalOrder.hold, status: 'RELEASED' },
        seatRights: releasedSeats, voucher: releasedVoucher,
      };
    }
    if (startWins && branch === 'POSITIVE') {
      orderAfterWinner = {
        ...originalOrder, voucher: { ...reservedVoucher, reservedPurchaseRef: paymentIds.purchaseRef },
      };
    }
    return {
      name: `V2 ${branch}: ${order}`,
      setup: `Race B-01 edit or B-08 abandon against ${branch} on the same snapshot from two authorized channels. The edit changes the digest and POSITIVE allocation at unchanged total with the same voucher. For POSITIVE, use VNPAY.`,
      actions: [
        `Force ${order}. Capture the state committed by the winner before the loser proceeds.`,
        'Let the loser finish and replay it once. Re-read revision, generation, snapshot, hold, both Sweetbox rights, voucher reservation and purchase lock.',
      ],
      expected: {
        holdExpiresAt: paymentTimes.holdExpiresAt,
        outcomes: startWins
          ? [branch === 'ZERO' ? 'ZERO_ACCEPTED' : 'AWAITING_PROVIDER', 'PURCHASE_LOCKED']
          : order.startsWith('edit') ? ['ORDER_REVISED', 'ORDER_REVISION_CHANGED'] : ['ORDER_RELEASED', 'DENIED'],
        effects: branch === 'ZERO' ? noZeroCollectionEffects : startWins ? publishedEffects : noCollectionEffects,
        purchaseCount: Number(startWins), effectiveZeroHandoffs: Number(startWins && branch === 'ZERO'),
        orderStateAfterWinner: orderAfterWinner, orderState: orderAfterWinner, purchaseLocked: startWins,
      },
    };
  })),
  ...(['POSITIVE', 'ZERO'] as const).map((branch): PreparedPaymentCase => ({
    name: `V2 ${branch} accepts an original active hold after T−5 following a valid reopening`,
    setup: 'Use T=11:08Z, hold granted at 11:00Z, hold deadline 11:05Z and a valid automatic discount. Pause and reopen the show at 11:04Z. For POSITIVE, use VNPAY.',
    actions: ['Try a fresh hold and a start while stopped.', 'Reopen and start the eligible original order after lock wait.'],
    expected: {
      outcomes: ['NEW_HOLD_DENIED', 'SHOWTIME_NOT_BOOKABLE', branch === 'ZERO' ? 'ZERO_ACCEPTED' : 'AWAITING_PROVIDER'],
      effects: branch === 'ZERO' ? noZeroCollectionEffects : publishedEffects,
      purchaseCount: 1, effectiveZeroHandoffs: Number(branch === 'ZERO'),
      holdExpiresAt: paymentTimes.holdExpiresAt,
      orderState: { ...(branch === 'ZERO' ? zeroOrder : positiveOrder), voucher: null }, purchaseLocked: true,
    },
  })),
];

export function registerPurchaseRecoveryTests(observe: ObservePaymentCase): void {
  registerPaymentCases(cases, observe);
}

describe('B-05 recovery isolated contract and fixture (T030)', () => {
  it.each(['canonical digest', 'confirmation binding'] as const)(
    'R23 rejects the wrong %s for a coalesced operation with the correct purchase ref', (field) => {
      const scenario = cases.find(({ name }) => name === 'H3 preserves winning and coalesced histories exactly at cleanupAfter')!;
      const operationHistory = expectedHistory('COMMAND_CLEANED', 'AWAITING_PROVIDER').map((record) => {
        if (record.operationId !== paymentIds.secondOperationId) return record;
        if (field === 'canonical digest') {
          return { ...record, mappingAfterCleanup: { ...record.mappingBeforeCleanup, canonicalDigest: 'fixture-digest-winner' } };
        }
        return {
          ...record, bindingAfterCleanup: {
            subject: paymentIds.owner, confirmationId: paymentIds.secondConfirmationId, operationId: paymentIds.operationId,
          },
        };
      });
      expect(() => assertPaymentCase(scenario, { ...scenario.expected, operationHistory })).toThrow(/operationHistory/);
    },
  );

  it('R22 rejects a closed attempt missing its durable terminal audit even if the response and counters match', () => {
    const scenario = cases.find(({ name }) => name === 'H2 closes a definitely unsent attempt exactly at the original hold deadline')!;
    expect(() => assertPaymentCase(scenario, { ...scenario.expected, terminalAudits: [] })).toThrow(/terminalAudits/);
  });

  it('R22 rejects claiming a new purchase is eligible just because an expired hold was unlocked', () => {
    const scenario = cases.find(({ name }) => name === 'H2 closes a definitely unsent attempt exactly at the original hold deadline')!;
    expect(() => assertPaymentCase(scenario, { ...scenario.expected, eligibleToConfirmNewPurchase: true }))
      .toThrow(/eligibleToConfirmNewPurchase/);
  });

  it.each<[string, (state: OrderStateObservation) => OrderStateObservation]>([
    ['revision', (state) => ({ ...state, revision: 2 })],
    ['purchase generation', (state) => ({ ...state, generation: 2 })],
    ['snapshot digest', (state) => ({ ...state, snapshot: { ...state.snapshot, digest: 'losing-edit' } })],
    ['allocation at the same total', (state) => ({
      ...state, snapshot: { ...state.snapshot, allocationVnd: ['32000', '33000', '20000'] },
    })],
    ['original hold deadline', (state) => ({ ...state, hold: { ...state.hold, expiresAt: paymentTimes.showtime } })],
    ['one Sweetbox seat right', (state) => ({
      ...state, seatRights: state.seatRights.map((seat) => seat.seatId === paymentIds.sweetboxRight
        ? { ...seat, effectiveHoldId: null } : seat),
    })],
    ['voucher reservation', (state) => ({ ...state, voucher: releasedVoucher })],
  ])('R22 detects the losing race writer changing %s despite the same purchase result', (_name, mutate) => {
    const scenario = cases.find(({ name }) => name === 'V2 POSITIVE: start commits before the edit')!;
    const orderState = scenario.expected.orderState!;
    expect(() => assertPaymentCase(scenario, { ...scenario.expected, orderState: mutate(orderState) }))
      .toThrow(/orderState/);
  });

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
    expect(fixture.observeEffects()).toEqual({ ...noPaymentEffects, merchantLookups: 1 });

    fixture.audit({ kind: 'TERMINAL', purchaseRef: paymentIds.purchaseRef });
    expect(fixture.audit).toHaveBeenCalledExactlyOnceWith({ kind: 'TERMINAL', purchaseRef: paymentIds.purchaseRef });
    expect(fixture.observeEffects()).toEqual({ ...noPaymentEffects, merchantLookups: 1, auditEvents: 1 });
  });
});
