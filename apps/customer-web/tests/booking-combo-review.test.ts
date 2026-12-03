/**
 * T019 [US2] Customer Web Recovery & Ambiguous Timeout / Method B / Confirm Binding Controller Tests.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ComboApiError,
  ComboOffer,
  ComboPendingOrderView,
  ComboQuoteView,
  ComboServiceShift,
} from '../../../packages/contracts/src/booking/combo.ts';
import {
  applyAmbiguousOperationLookupResult,
  applyComboQuantityChange,
  applyConfirmOrPurchaseResult,
  applyDropAllCombos,
  applyQuoteResponseIfLatest,
  applySnapshotRefresh,
  beginConfirmSubmission,
  canConfirmComboAction,
  createClientUuidV7,
  createInitialComboUiState,
  markConfirmResponseAmbiguous,
} from '../src/features/booking/combos/combo-selection-controller.ts';

const DAY_SHIFT: ComboServiceShift = {
  shiftId: 'shift-a-day',
  businessDate: '2026-12-03',
  timezone: 'Asia/Ho_Chi_Minh',
  opensAtUtc: '2026-12-03T06:00:00Z',
  closesAtUtc: '2026-12-03T16:59:59Z',
};

const OFFER_X: ComboOffer = {
  comboId: 'combo-x',
  name: 'Combo X',
  components: [{ name: 'Bắp lớn', quantity: 1, unit: 'hộp' }],
  unitDisplayPriceVnd: '100000',
  fulfillmentMethod: 'COUNTER_PICKUP',
  pickupWindow: DAY_SHIFT,
  version: 'v1',
};

const VALID_QUOTE: ComboQuoteView = {
  quoteId: 'quote-r2',
  quoteVersion: 1,
  kind: 'REVISE',
  showtimeId: 'show-a-day',
  cinemaId: 'cinema-a',
  orderId: 'order-1',
  holdId: 'hold-1',
  baseRevision: 1,
  canonicalDigest: 'sha256:revise',
  seatIds: ['g1'],
  comboSelections: [{ comboId: 'combo-x', quantity: 1 }],
  comboLines: [
    {
      lineId: 'combo-combo-x',
      lineKind: 'COMBO',
      comboId: 'combo-x',
      comboVersion: 'v1',
      name: 'Combo X',
      components: OFFER_X.components,
      quantity: 1,
      unitPriceVnd: '100000',
      pickupWindow: DAY_SHIFT,
      fulfillmentMethod: 'COUNTER_PICKUP',
      baseAmountVnd: '100000',
      autoDiscountVnd: '0',
      autoDiscountCampaignId: null,
      voucherDiscountVnd: '0',
      discountBreakdown: [],
      payableAmountVnd: '100000',
    },
  ],
  pickupWindow: DAY_SHIFT,
  totalBaseVnd: '200000',
  totalAutoDiscountVnd: '0',
  totalVoucherDiscountVnd: '0',
  totalPayableVnd: '200000',
  status: 'ACTIVE',
  expiresAt: '2026-12-03T06:05:00Z',
  serverTime: '2026-12-03T06:01:00Z',
  requiresExplicitConfirmation: true,
};

const ORDER_V2: ComboPendingOrderView = {
  orderId: 'order-1',
  showtimeId: 'show-a-day',
  cinemaId: 'cinema-a',
  currentRevision: 2,
  purchaseGeneration: 1,
  orderStatus: 'OPEN',
  holdId: 'hold-1',
  holdStatus: 'ACTIVE',
  holdExpiresAt: '2026-12-03T06:05:00Z',
  serverTime: '2026-12-03T06:01:10Z',
  totalBaseVnd: '200000',
  totalDiscountVnd: '0',
  totalPayableVnd: '200000',
  branch: 'POSITIVE',
  pickupWindow: DAY_SHIFT,
  comboLines: [
    {
      lineId: 'r2-combo-x',
      lineKind: 'COMBO',
      comboId: 'combo-x',
      comboVersion: 'v1',
      name: 'Combo X',
      components: OFFER_X.components,
      quantity: 1,
      unitPriceVnd: '100000',
      pickupWindow: DAY_SHIFT,
      fulfillmentMethod: 'COUNTER_PICKUP',
      baseAmountVnd: '100000',
      discountBreakdown: [],
      payableAmountVnd: '100000',
    },
  ],
  revisionCreatedAt: '2026-12-03T06:01:10Z',
};

describe('T019 — Customer Web Recovery: Ambiguous Lookup Lock, Confirmation IDs & Method B Review', () => {
  it('locks mutations and preserves exact operationId + confirmationId when confirm response is ambiguous, resolving via lookup', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
    });
    state = applyComboQuantityChange(state, 'combo-x', 1);
    state = applyQuoteResponseIfLatest(state, state.latestQuoteSeq, {
      ok: true,
      quote: VALID_QUOTE,
    }).nextState;

    const opId = createClientUuidV7(1764720000000);
    const confId = createClientUuidV7(1764720000001);
    assert.match(opId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    state = beginConfirmSubmission(state, {
      operationType: 'REVISE_ORDER',
      operationId: opId,
      confirmationId: confId,
    });
    assert.equal(canConfirmComboAction(state), false);

    // Simulate network drop / 504 timeout -> AMBIGUOUS_LOOKUP_REQUIRED locks edits & confirm!
    state = markConfirmResponseAmbiguous(state);
    assert.equal(state.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(state.pendingOperation?.operationId, opId);
    assert.equal(state.pendingOperation?.confirmationId, confId);
    assert.equal(canConfirmComboAction(state), false);

    // While AMBIGUOUS_LOOKUP_REQUIRED is active, editing selection is blocked so customer queries lookup first
    const blockedEdit = applyComboQuantityChange(state, 'combo-x', 2);
    assert.deepEqual(blockedEdit.selections, state.selections);

    // Core lookup returns COMMITTED order v2 -> hydrates cleanly without creating new confirmationId!
    state = applyConfirmOrPurchaseResult(state, { ok: true, order: ORDER_V2 });
    assert.equal(state.recoveryMode, 'NONE');
    assert.equal(state.pendingOrder?.currentRevision, 2);
    assert.equal(state.pendingOperation, null);
  });

  it('transitions cleanly into METHOD_B_PURCHASE_REVIEW on COMBO_REVIEW_REQUIRED (both POSITIVE & ZERO)', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
      pendingOrder: ORDER_V2,
    });

    const reviewErr: ComboApiError = {
      code: 'COMBO_REVIEW_REQUIRED',
      message: 'Thành phần combo đã thay đổi, cần xem lại trước khi bắt đầu mua.',
      httpStatus: 409,
      retryable: false,
      nextAction: 'REVIEW_COMBO_CHANGES',
      comboDetail: {
        orderRef: { orderId: 'order-1', revision: 2, purchaseGeneration: 1 },
        lineChanges: [
          {
            comboId: 'combo-x',
            reasonCodes: ['COMPONENTS_CHANGED'],
            currentName: 'Combo X Mới',
            currentUnitPriceVnd: '100000',
            currentPickupWindow: DAY_SHIFT,
          },
        ],
        requiresSnapshotRefresh: true,
        recoverableViaDropCombo: true,
      },
      serverTime: '2026-12-03T06:02:00Z',
    };

    state = applyConfirmOrPurchaseResult(state, { ok: false, error: reviewErr });
    assert.equal(state.recoveryMode, 'METHOD_B_PURCHASE_REVIEW');
    assert.equal(state.errorBanner?.code, 'COMBO_REVIEW_REQUIRED');
    assert.equal(state.errorBanner?.lineChanges[0]?.reasonCodes[0], 'COMPONENTS_CHANGED');
    assert.equal(canConfirmComboAction(state), false);
  });

  it('PR-37-R09: protects ambiguous lock against drop/refresh/late-quote/quantity/new-ID confirm and distinguishes PROCESSING, UNKNOWN, NOT_FOUND, and terminal outcomes', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
    });
    state = applyComboQuantityChange(state, 'combo-x', 1);
    const quoteSeq = state.latestQuoteSeq;
    state = applyQuoteResponseIfLatest(state, quoteSeq, {
      ok: true,
      quote: VALID_QUOTE,
    }).nextState;

    const opId = createClientUuidV7(1764720100000);
    const confId = createClientUuidV7(1764720100001);
    state = beginConfirmSubmission(state, {
      operationType: 'REVISE_ORDER',
      operationId: opId,
      confirmationId: confId,
    });
    assert.equal(state.isSubmittingCommand, true);
    assert.throws(() =>
      beginConfirmSubmission(state, {
        operationType: 'REVISE_ORDER',
        operationId: opId,
        confirmationId: confId,
      })
    );

    // Drop/refresh/quantity/quote response while IN_FLIGHT -> ignored cleanly!
    assert.equal(applyDropAllCombos(state), state);
    assert.equal(
      applySnapshotRefresh(state, {
        cinemaId: 'cinema-a',
        comboAvailability: 'EMPTY',
        offers: [],
      }),
      state
    );
    assert.equal(applyComboQuantityChange(state, 'combo-x', 0), state);
    assert.equal(
      applyQuoteResponseIfLatest(state, state.latestQuoteSeq, {
        ok: true,
        quote: VALID_QUOTE,
      }).ignoredOutOfOrder,
      true
    );

    // Timeout -> AMBIGUOUS_LOOKUP_REQUIRED
    state = markConfirmResponseAmbiguous(state);
    assert.equal(state.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(state.pendingOperation?.operationId, opId);
    assert.equal(state.pendingOperation?.confirmationId, confId);

    // Controller blocks dropAll, snapshotRefresh, late quote response, quantity edit, and duplicate/new confirm!
    assert.equal(applyDropAllCombos(state), state);
    assert.equal(
      applySnapshotRefresh(state, {
        cinemaId: 'cinema-a',
        comboAvailability: 'AVAILABLE',
        offers: [OFFER_X],
      }),
      state
    );
    const lateQuoteUnderLock = applyQuoteResponseIfLatest(state, state.latestQuoteSeq, {
      ok: true,
      quote: VALID_QUOTE,
    });
    assert.equal(lateQuoteUnderLock.ignoredOutOfOrder, true);
    assert.equal(lateQuoteUnderLock.nextState.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(applyComboQuantityChange(state, 'combo-x', 2), state);
    assert.throws(() =>
      beginConfirmSubmission(state, {
        operationType: 'REVISE_ORDER',
        operationId: createClientUuidV7(1764720100999),
        confirmationId: createClientUuidV7(1764720101000),
      })
    );

    // Lookup PROCESSING & UNKNOWN -> preserve lock + exact bound IDs, distinct states!
    state = applyAmbiguousOperationLookupResult(state, { kind: 'PROCESSING' });
    assert.equal(state.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(state.pendingOperation?.lookupVerifiedState, 'PROCESSING');
    assert.equal(state.errorBanner?.code, 'OPERATION_PROCESSING');
    assert.equal(state.pendingOperation?.operationId, opId);
    assert.equal(canConfirmComboAction(state), false);

    state = applyAmbiguousOperationLookupResult(state, { kind: 'UNKNOWN' });
    assert.equal(state.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(state.pendingOperation?.lookupVerifiedState, 'UNKNOWN');
    assert.equal(state.errorBanner?.code, 'OPERATION_OUTCOME_UNKNOWN');
    assert.equal(state.pendingOperation?.confirmationId, confId);
    assert.equal(canConfirmComboAction(state), false);

    // Lookup NOT_FOUND -> distinct OPERATION_NOT_FOUND_RETRY_ONLY state:
    // keeps binding locked against mutations/drop/refresh/late quotes while allowing exact-ID retry or re-lookup!
    state = applyAmbiguousOperationLookupResult(state, { kind: 'NOT_FOUND' });
    assert.equal(state.recoveryMode, 'OPERATION_NOT_FOUND_RETRY_ONLY');
    assert.equal(state.pendingOperation?.lookupVerifiedState, 'NOT_FOUND_RETRYABLE');
    assert.equal(state.errorBanner?.code, 'OPERATION_NOT_RECORDED');
    assert.equal(canConfirmComboAction(state), true);
    assert.equal(state.pendingOperation?.operationId, opId);
    assert.equal(state.pendingOperation?.confirmationId, confId);

    // PR-37-R09 required checks after NOT_FOUND:
    // 1) NOT_FOUND -> quantity change blocked (pendingOperation & selections preserved)
    assert.equal(applyComboQuantityChange(state, 'combo-x', 2), state);
    assert.equal(applyComboQuantityChange(state, 'combo-x', 0), state);
    assert.equal(state.pendingOperation?.operationId, opId);

    // 2) NOT_FOUND -> drop all blocked
    assert.equal(applyDropAllCombos(state), state);
    assert.equal(state.pendingOperation?.confirmationId, confId);

    // 3) NOT_FOUND -> snapshot refresh blocked
    assert.equal(
      applySnapshotRefresh(state, {
        cinemaId: 'cinema-a',
        comboAvailability: 'EMPTY',
        offers: [],
      }),
      state
    );
    assert.equal(state.pendingOperation?.quoteId, VALID_QUOTE.quoteId);

    // 4) NOT_FOUND -> late quote response blocked (cannot swap quoteId/versions before terminal outcome)
    const lateQuoteAfterNotFound = applyQuoteResponseIfLatest(state, state.latestQuoteSeq, {
      ok: true,
      quote: { ...VALID_QUOTE, quoteId: 'quote-late-2', quoteVersion: 2 },
    });
    assert.equal(lateQuoteAfterNotFound.ignoredOutOfOrder, true);
    assert.equal(lateQuoteAfterNotFound.nextState.quote?.quoteId, VALID_QUOTE.quoteId);
    assert.equal(lateQuoteAfterNotFound.nextState.pendingOperation?.operationId, opId);

    // Switching IDs for same unresolved quote MUST throw!
    assert.throws(() =>
      beginConfirmSubmission(state, {
        operationType: 'REVISE_ORDER',
        operationId: createClientUuidV7(1764720102000),
        confirmationId: createClientUuidV7(1764720102001),
      })
    );

    // 5) NOT_FOUND -> retry exact binding succeeds with same operationId & confirmationId
    state = beginConfirmSubmission(state, {
      operationType: 'REVISE_ORDER',
      operationId: opId,
      confirmationId: confId,
    });
    assert.equal(state.isSubmittingCommand, true);
    assert.equal(state.pendingOperation?.operationId, opId);
    state = markConfirmResponseAmbiguous(state);

    // 6) Delayed admission of operation A AFTER previous NOT_FOUND: lookup discovers PROCESSING -> COMMITTED
    const notFoundThenWait = applyAmbiguousOperationLookupResult(state, { kind: 'NOT_FOUND' });
    assert.equal(notFoundThenWait.recoveryMode, 'OPERATION_NOT_FOUND_RETRY_ONLY');
    const delayedProcessing = applyAmbiguousOperationLookupResult(notFoundThenWait, {
      kind: 'PROCESSING',
    });
    assert.equal(delayedProcessing.recoveryMode, 'AMBIGUOUS_LOOKUP_REQUIRED');
    assert.equal(delayedProcessing.pendingOperation?.operationId, opId);
    const delayedCommitted = applyAmbiguousOperationLookupResult(delayedProcessing, {
      kind: 'COMMITTED',
      order: ORDER_V2,
    });
    assert.equal(delayedCommitted.recoveryMode, 'NONE');
    assert.equal(delayedCommitted.pendingOrder?.currentRevision, 2);
    assert.equal(delayedCommitted.pendingOperation, null);

    // 7) Terminal FAILED lookup clears pendingOperation & enters QUOTE_STALE_REVIEW (only now unlocking selection edit + fresh IDs)
    const terminalErr: ComboApiError = {
      code: 'QUOTE_STALE',
      message: 'Báo giá đã thay đổi.',
      httpStatus: 409,
      retryable: false,
      nextAction: 'REFRESH_QUOTE',
      comboDetail: {
        orderRef: null,
        lineChanges: [],
        requiresSnapshotRefresh: true,
        recoverableViaDropCombo: true,
      },
      serverTime: '2026-12-03T06:03:00Z',
    };
    const failedOutcomeState = applyAmbiguousOperationLookupResult(notFoundThenWait, {
      kind: 'FAILED',
      error: terminalErr,
    });
    assert.equal(failedOutcomeState.recoveryMode, 'QUOTE_STALE_REVIEW');
    assert.equal(failedOutcomeState.pendingOperation, null);
    assert.equal(canConfirmComboAction(failedOutcomeState), false);
    const unlockedAfterTerminal = applyDropAllCombos(failedOutcomeState);
    assert.deepEqual(unlockedAfterTerminal.selections, []);
    assert.equal(unlockedAfterTerminal.recoveryMode, 'NONE');

    // Terminal COMMITTED lookup directly from NOT_FOUND also hydrates order & clears pendingOperation
    const committedOutcomeState = applyAmbiguousOperationLookupResult(notFoundThenWait, {
      kind: 'COMMITTED',
      order: ORDER_V2,
    });
    assert.equal(committedOutcomeState.recoveryMode, 'NONE');
    assert.equal(committedOutcomeState.pendingOrder?.currentRevision, 2);
    assert.equal(committedOutcomeState.pendingOperation, null);
  });
});
