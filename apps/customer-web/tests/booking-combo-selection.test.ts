/**
 * T010 [US1] Customer Web Combo Selection, Out-of-Order Guard & Unverified/Ticket-Only Flow.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ComboApiError,
  ComboOffer,
  ComboQuoteView,
  ComboServiceShift,
} from '../../../packages/contracts/src/booking/combo.ts';
import {
  applyComboQuantityChange,
  applyDropAllCombos,
  applyQuoteResponseIfLatest,
  applySnapshotRefresh,
  canConfirmComboAction,
  computeRemainingHoldSecondsFromCore,
  createInitialComboUiState,
  formatPickupWindowDisplay,
  formatVndString,
} from '../src/features/booking/combos/combo-selection-controller.ts';

const DAY_SHIFT: ComboServiceShift = {
  shiftId: 'shift-a-day',
  businessDate: '2026-12-03',
  timezone: 'Asia/Ho_Chi_Minh',
  opensAtUtc: '2026-12-03T06:00:00Z',
  closesAtUtc: '2026-12-03T16:59:59Z',
};

const OVERNIGHT_SHIFT: ComboServiceShift = {
  shiftId: 'shift-a-night',
  businessDate: '2026-12-03',
  timezone: 'Asia/Ho_Chi_Minh',
  opensAtUtc: '2026-12-03T16:30:00Z',
  closesAtUtc: '2026-12-04T02:00:00Z',
};

const OFFER_X: ComboOffer = {
  comboId: 'combo-x',
  name: 'Combo X Bắp Lớn + 2 Nước',
  components: [
    { name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' },
    { name: 'Nước ngọt vừa', quantity: 2, unit: 'ly' },
  ],
  unitDisplayPriceVnd: '100000',
  fulfillmentMethod: 'COUNTER_PICKUP',
  pickupWindow: DAY_SHIFT,
  version: 'v1',
};

const OFFER_Y: ComboOffer = {
  comboId: 'combo-y',
  name: 'Combo Y Tiêu Chuẩn',
  components: [{ name: 'Bắp ngọt', quantity: 1, unit: 'hộp' }],
  unitDisplayPriceVnd: '50000',
  fulfillmentMethod: 'COUNTER_PICKUP',
  pickupWindow: DAY_SHIFT,
  version: 'v1',
};

function makeQuote(params: {
  quoteId: string;
  selections: Array<{ comboId: string; quantity: number }>;
  totalPayableVnd: string;
}): ComboQuoteView {
  return {
    quoteId: params.quoteId,
    quoteVersion: 1,
    kind: 'CREATE',
    showtimeId: 'show-a-day',
    cinemaId: 'cinema-a',
    orderId: null,
    holdId: null,
    baseRevision: null,
    canonicalDigest: `sha256:${params.quoteId}`,
    seatIds: ['g1'],
    comboSelections: params.selections,
    comboLines: params.selections.map((sel) => ({
      lineId: `combo-${sel.comboId}`,
      lineKind: 'COMBO',
      comboId: sel.comboId,
      comboVersion: 'v1',
      name: sel.comboId === 'combo-x' ? OFFER_X.name : OFFER_Y.name,
      components: sel.comboId === 'combo-x' ? OFFER_X.components : OFFER_Y.components,
      quantity: sel.quantity,
      unitPriceVnd: sel.comboId === 'combo-x' ? '100000' : '50000',
      pickupWindow: DAY_SHIFT,
      fulfillmentMethod: 'COUNTER_PICKUP',
      baseAmountVnd: String((sel.comboId === 'combo-x' ? 100000 : 50000) * sel.quantity),
      autoDiscountVnd: '0',
      autoDiscountCampaignId: null,
      voucherDiscountVnd: '0',
      discountBreakdown: [],
      payableAmountVnd: String((sel.comboId === 'combo-x' ? 100000 : 50000) * sel.quantity),
    })),
    pickupWindow: params.selections.length > 0 ? DAY_SHIFT : null,
    totalBaseVnd: params.totalPayableVnd,
    totalAutoDiscountVnd: '0',
    totalVoucherDiscountVnd: '0',
    totalPayableVnd: params.totalPayableVnd,
    status: 'ACTIVE',
    expiresAt: '2026-12-03T06:10:00Z',
    serverTime: '2026-12-03T06:00:00Z',
    requiresExplicitConfirmation: true,
  };
}

describe('T010 — Customer Web Combo Selection, Out-of-Order Responses & Escape Paths', () => {
  it('AC-01/03/07: tracks Core offers, invalidates displayed quote immediately on quantity edits, and discards out-of-order responses', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X, OFFER_Y],
    });

    // Step 1: Select combo-x x1 (seq = 1) -> Confirm blocked while waiting for Core quote
    state = applyComboQuantityChange(state, 'combo-x', 1);
    assert.equal(state.latestQuoteSeq, 1);
    assert.equal(state.isQuoteLoading, true);
    assert.equal(canConfirmComboAction(state), false);

    // Step 2: Before seq=1 returns, user increments combo-x to x2 (seq = 2)
    state = applyComboQuantityChange(state, 'combo-x', 2);
    assert.equal(state.latestQuoteSeq, 2);
    assert.equal(canConfirmComboAction(state), false);

    // Step 3: Seq=1 arrives late (out-of-order!) -> MUST be discarded! Confirm stays blocked!
    const lateApply = applyQuoteResponseIfLatest(state, 1, {
      ok: true,
      quote: makeQuote({
        quoteId: 'quote-seq-1',
        selections: [{ comboId: 'combo-x', quantity: 1 }],
        totalPayableVnd: '200000',
      }),
    });
    assert.equal(lateApply.ignoredOutOfOrder, true);
    state = lateApply.nextState;
    assert.equal(state.quote, null);
    assert.equal(canConfirmComboAction(state), false);

    // Step 4: Seq=2 arrives -> quote valid and confirm enabled
    const latestApply = applyQuoteResponseIfLatest(state, 2, {
      ok: true,
      quote: makeQuote({
        quoteId: 'quote-seq-2',
        selections: [{ comboId: 'combo-x', quantity: 2 }],
        totalPayableVnd: '300000',
      }),
    });
    assert.equal(latestApply.ignoredOutOfOrder, false);
    state = latestApply.nextState;
    assert.equal(canConfirmComboAction(state), true);
    assert.equal(state.quote?.totalPayableVnd, '300000');

    // Dropping combo line removes it cleanly and invalidates quote immediately
    state = applyComboQuantityChange(state, 'combo-x', 0);
    assert.deepEqual(state.selections, []);
    assert.equal(canConfirmComboAction(state), false);
  });

  it('AC-02/03/08: distinguishes confirmed EMPTY vs UNVERIFIED source, formats overnight next-day handover & allows ticket-only drop', () => {
    const unverifiedState = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'UNVERIFIED',
      offers: [],
    });
    assert.equal(unverifiedState.recoveryMode, 'UNVERIFIED_SOURCE');
    assert.equal(canConfirmComboAction(unverifiedState), false);

    // Customer chooses ticket-only drop path
    let ticketOnly = applyDropAllCombos(unverifiedState);
    assert.deepEqual(ticketOnly.selections, []);
    const ticketOnlyQuoteRes = applyQuoteResponseIfLatest(ticketOnly, ticketOnly.latestQuoteSeq, {
      ok: true,
      quote: makeQuote({
        quoteId: 'quote-ticket-only',
        selections: [],
        totalPayableVnd: '100000',
      }),
    });
    ticketOnly = ticketOnlyQuoteRes.nextState;
    assert.equal(canConfirmComboAction(ticketOnly), true);

    // Source error while refreshing quote maps properly without invented fallback prices
    const refreshed = applySnapshotRefresh(unverifiedState, {
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
    });
    const erroredSeq = applyComboQuantityChange(refreshed, 'combo-x', 1);
    const apiErr: ComboApiError = {
      code: 'COMBO_UNAVAILABLE',
      message: 'Combo vừa bị tắt tại rạp.',
      httpStatus: 409,
      retryable: false,
      nextAction: 'SWITCH_OR_DROP_COMBO',
      comboDetail: {
        orderRef: null,
        lineChanges: [
          {
            comboId: 'combo-x',
            reasonCodes: ['CINEMA_UNAVAILABLE'],
            currentName: 'Combo X Bắp Lớn + 2 Nước',
            currentUnitPriceVnd: null,
            currentPickupWindow: DAY_SHIFT,
          },
        ],
        requiresSnapshotRefresh: true,
        recoverableViaDropCombo: true,
      },
      serverTime: '2026-12-03T06:00:00Z',
    };
    const errRes = applyQuoteResponseIfLatest(erroredSeq, erroredSeq.latestQuoteSeq, {
      ok: false,
      error: apiErr,
    });
    assert.equal(errRes.nextState.recoveryMode, 'QUOTE_STALE_REVIEW');
    assert.equal(errRes.nextState.errorBanner?.focusAlertId, 'combo-review-alert');

    // Overnight shift display preserves next-day handover indicator
    const overnightDisplay = formatPickupWindowDisplay(OVERNIGHT_SHIFT);
    assert.equal(overnightDisplay.isOvernightNextDay, true);
    assert.match(overnightDisplay.label, /2026-12-04/);
    assert.match(overnightDisplay.label, /qua 0 giờ/);

    // Hold countdown comes strictly from Core timestamps and currency uses unsigned integers
    assert.equal(
      computeRemainingHoldSecondsFromCore('2026-12-03T06:05:00Z', '2026-12-03T06:01:30Z'),
      210
    );
    assert.equal(formatVndString('120000'), '120.000 ₫');
  });

  it('PR-37-R08: preserves customer selections and review reasons across AVAILABLE missing combo, EMPTY, and UNVERIFIED refreshes until explicit removal', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-day',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X, OFFER_Y],
    });
    state = applyComboQuantityChange(state, 'combo-x', 2);
    state = applyComboQuantityChange(state, 'combo-y', 1);
    state = applyQuoteResponseIfLatest(state, state.latestQuoteSeq, {
      ok: true,
      quote: makeQuote({
        quoteId: 'quote-both',
        selections: [
          { comboId: 'combo-x', quantity: 2 },
          { comboId: 'combo-y', quantity: 1 },
        ],
        totalPayableVnd: '350000',
      }),
    }).nextState;
    assert.equal(canConfirmComboAction(state), true);

    // 1) Refresh AVAILABLE missing combo-x -> selections MUST preserve both lines, flag combo-x reason, block confirm!
    const afterMissingRefresh = applySnapshotRefresh(state, {
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_Y],
    });
    assert.deepEqual(afterMissingRefresh.selections, [
      { comboId: 'combo-x', quantity: 2 },
      { comboId: 'combo-y', quantity: 1 },
    ]);
    assert.equal(afterMissingRefresh.recoveryMode, 'QUOTE_STALE_REVIEW');
    assert.equal(afterMissingRefresh.unresolvedSelectionReasons['combo-x']?.reasonCodes[0], 'CINEMA_UNAVAILABLE');
    assert.equal(afterMissingRefresh.unresolvedSelectionReasons['combo-y'], undefined);
    assert.equal(canConfirmComboAction(afterMissingRefresh), false);

    // Even a quote response while unresolved line still exists cannot enable confirm
    const blockedQuoteApply = applyQuoteResponseIfLatest(
      afterMissingRefresh,
      afterMissingRefresh.latestQuoteSeq,
      {
        ok: true,
        quote: makeQuote({
          quoteId: 'quote-stale-both',
          selections: [
            { comboId: 'combo-x', quantity: 2 },
            { comboId: 'combo-y', quantity: 1 },
          ],
          totalPayableVnd: '350000',
        }),
      }
    );
    assert.equal(canConfirmComboAction(blockedQuoteApply.nextState), false);

    // 2) Refresh EMPTY with existing selections -> STILL preserves customer selections & blocks confirm!
    const afterEmptyRefresh = applySnapshotRefresh(afterMissingRefresh, {
      cinemaId: 'cinema-a',
      comboAvailability: 'EMPTY',
      offers: [],
    });
    assert.deepEqual(afterEmptyRefresh.selections, [
      { comboId: 'combo-x', quantity: 2 },
      { comboId: 'combo-y', quantity: 1 },
    ]);
    assert.equal(afterEmptyRefresh.recoveryMode, 'QUOTE_STALE_REVIEW');
    assert.equal(canConfirmComboAction(afterEmptyRefresh), false);

    // 3) Refresh UNVERIFIED with existing selections -> STILL preserves selections & updates reason to COMBO_UNVERIFIED!
    const afterUnverifiedRefresh = applySnapshotRefresh(afterEmptyRefresh, {
      cinemaId: 'cinema-a',
      comboAvailability: 'UNVERIFIED',
      offers: [],
    });
    assert.deepEqual(afterUnverifiedRefresh.selections, [
      { comboId: 'combo-x', quantity: 2 },
      { comboId: 'combo-y', quantity: 1 },
    ]);
    assert.equal(afterUnverifiedRefresh.recoveryMode, 'UNVERIFIED_SOURCE');
    assert.equal(
      afterUnverifiedRefresh.unresolvedSelectionReasons['combo-x']?.reasonCodes[0],
      'COMBO_UNVERIFIED'
    );
    assert.equal(canConfirmComboAction(afterUnverifiedRefresh), false);

    // 4) Recover back to AVAILABLE [OFFER_Y], customer explicitly removes unavailable combo-x -> re-quotes combo-y cleanly!
    const backAvail = applySnapshotRefresh(afterUnverifiedRefresh, {
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_Y],
    });
    const explicitlyDroppedX = applyComboQuantityChange(backAvail, 'combo-x', 0);
    assert.deepEqual(explicitlyDroppedX.selections, [{ comboId: 'combo-y', quantity: 1 }]);
    assert.deepEqual(explicitlyDroppedX.unresolvedSelectionReasons, {});
    const freshYQuote = applyQuoteResponseIfLatest(
      explicitlyDroppedX,
      explicitlyDroppedX.latestQuoteSeq,
      {
        ok: true,
        quote: makeQuote({
          quoteId: 'quote-only-y',
          selections: [{ comboId: 'combo-y', quantity: 1 }],
          totalPayableVnd: '150000',
        }),
      }
    );
    assert.equal(canConfirmComboAction(freshYQuote.nextState), true);
  });
});
