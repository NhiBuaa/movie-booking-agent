/**
 * B-03 Customer Web ComboOrderPanel RTL/a11y UI Interaction & Status Separation Tests.
 */

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ComboApiError,
  ComboOffer,
  ComboPendingOrderView,
  ComboPurchasedHandoverView,
  ComboServiceShift,
} from '@platform/contracts/booking/combo.ts';
import {
  ComboOrderPanel,
  applyAmbiguousOperationLookupResult,
  applyComboQuantityChange,
  applyConfirmOrPurchaseResult,
  applyQuoteResponseIfLatest,
  applySnapshotRefresh,
  beginConfirmSubmission,
  createClientUuidV7,
  createInitialComboUiState,
  markConfirmResponseAmbiguous,
} from '../src/features/booking/combos/index.ts';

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
  components: [{ name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' }],
  unitDisplayPriceVnd: '100000',
  fulfillmentMethod: 'COUNTER_PICKUP',
  pickupWindow: OVERNIGHT_SHIFT,
  version: 'v1',
};

describe('ComboOrderPanel — Ferrari Dark Cinema a11y, Method B Alerts & O-04 Handover Display', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders overnight window text, enforces accessible stepper buttons, focuses alert on Method B review, and separates pending vs O-04 confirmed handover', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-night',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
      pendingOrder: {
        orderId: 'order-pend-1',
        showtimeId: 'show-a-night',
        cinemaId: 'cinema-a',
        currentRevision: 1,
        purchaseGeneration: 1,
        orderStatus: 'OPEN',
        holdId: 'hold-1',
        holdStatus: 'ACTIVE',
        holdExpiresAt: '2026-12-03T16:40:00Z',
        serverTime: '2026-12-03T16:36:00Z',
        totalBaseVnd: '200000',
        totalDiscountVnd: '0',
        totalPayableVnd: '200000',
        branch: 'POSITIVE',
        pickupWindow: OVERNIGHT_SHIFT,
        comboLines: [],
        revisionCreatedAt: '2026-12-03T16:35:00Z',
      } satisfies ComboPendingOrderView,
    });

    const onQty = vi.fn();
    const onSkip = vi.fn();
    const { rerender } = render(
      <ComboOrderPanel
        state={state}
        onQuantityChange={onQty}
        onRefreshSnapshot={vi.fn()}
        onDropAllCombos={vi.fn()}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
      />
    );

    // Overnight next-day label visible
    expect(screen.getByText(/qua 0 giờ/i)).toBeInTheDocument();
    // Pending order explicitly says 0 entitlement before Core confirms purchase
    expect(screen.getByText(/0 quyền nhận combo tại quầy/i)).toBeInTheDocument();
    expect(screen.queryByText(/Quyền nhận combo O-04/i)).not.toBeInTheDocument();

    // Accessible stepper button increments cleanly
    const incBtn = screen.getByRole('button', { name: /Tăng số lượng Combo X/i });
    fireEvent.click(incBtn);
    expect(onQty).toHaveBeenCalledWith('combo-x', 1);

    // Method B COMBO_REVIEW_REQUIRED renders assertive alert AND moves focus to the alert region
    const methodBErr: ComboApiError = {
      code: 'COMBO_REVIEW_REQUIRED',
      message: 'Ca nhận hoặc thành phần đã thay đổi.',
      httpStatus: 409,
      retryable: false,
      nextAction: 'REVIEW_COMBO_CHANGES',
      comboDetail: {
        orderRef: { orderId: 'order-pend-1', revision: 1, purchaseGeneration: 1 },
        lineChanges: [
          {
            comboId: 'combo-x',
            reasonCodes: ['COMPONENTS_CHANGED'],
            currentName: 'Combo X Bắp Lớn + 2 Nước',
            currentUnitPriceVnd: '100000',
            currentPickupWindow: OVERNIGHT_SHIFT,
          },
        ],
        requiresSnapshotRefresh: true,
        recoverableViaDropCombo: true,
      },
      serverTime: '2026-12-03T16:37:00Z',
    };
    state = applyConfirmOrPurchaseResult(state, { ok: false, error: methodBErr });
    rerender(
      <ComboOrderPanel
        state={state}
        onQuantityChange={onQty}
        onRefreshSnapshot={vi.fn()}
        onDropAllCombos={vi.fn()}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
      />
    );

    const alertEl = screen.getByRole('alert');
    expect(alertEl).toHaveTextContent('COMBO_REVIEW_REQUIRED');
    expect(alertEl).toHaveFocus();

    // After Core confirms 0đ purchase, O-04 handover section renders immutable paid amount & single claim text
    const confirmedHandover: ComboPurchasedHandoverView = {
      orderId: 'order-pend-1',
      paidRevision: 1,
      purchaseGeneration: 1,
      branch: 'ZERO',
      confirmationStatus: 'CONFIRMED',
      cinemaId: 'cinema-a',
      showtimeId: 'show-a-night',
      pickupWindow: OVERNIGHT_SHIFT,
      fulfillmentScope: 'WHOLE_ORDER_SINGLE_CLAIM',
      claimStatus: 'READY_FOR_PICKUP',
      claimedAtUtc: null,
      totalComboPaidVnd: '0',
      lines: [
        {
          lineId: 'r1-combo-x',
          comboId: 'combo-x',
          name: 'Combo X Bắp Lớn + 2 Nước',
          components: OFFER_X.components,
          quantity: 1,
          unitPriceVnd: '100000',
          baseAmountVnd: '100000',
          discountBreakdown: [
            { sourceKind: 'VOUCHER', sourceId: 'FREEALL', amountVnd: '100000' },
          ],
          paidAmountVnd: '0',
          fulfillmentMethod: 'COUNTER_PICKUP',
        },
      ],
      confirmedAtUtc: '2026-12-03T16:38:00Z',
    };

    rerender(
      <ComboOrderPanel
        state={{ ...state, recoveryMode: 'NONE', errorBanner: null, purchasedHandover: confirmedHandover }}
        onQuantityChange={onQty}
        onRefreshSnapshot={vi.fn()}
        onDropAllCombos={vi.fn()}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
      />
    );

    expect(screen.getByText(/Quyền nhận combo O-04/i)).toBeInTheDocument();
    expect(screen.getByText(/Thực trả:/i)).toBeInTheDocument();
  });

  it('PR-37-R08 & PR-37-R09 UI interactions: renders unavailable selected combos with explicit remove button and locks recovery actions under AMBIGUOUS_LOOKUP_REQUIRED', () => {
    let state = createInitialComboUiState({
      showtimeId: 'show-a-night',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
    });
    state = applyComboQuantityChange(state, 'combo-x', 2);
    state = applySnapshotRefresh(state, {
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [],
    });

    const onQty = vi.fn();
    const onRefresh = vi.fn();
    const onDropAll = vi.fn();
    const onSkip = vi.fn();
    const onLookup = vi.fn();

    const { rerender } = render(
      <ComboOrderPanel
        state={state}
        onQuantityChange={onQty}
        onRefreshSnapshot={onRefresh}
        onDropAllCombos={onDropAll}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
      />
    );

    expect(screen.getByText(/Combo đã chọn hiện chưa khả dụng/i)).toBeInTheDocument();
    const removeMissingBtn = screen.getByRole('button', { name: /Bỏ combo-x/i });
    fireEvent.click(removeMissingBtn);
    expect(onQty).toHaveBeenCalledWith('combo-x', 0);

    // Ambiguous lock even WITHOUT onLookupAmbiguousOperation must NOT show refresh/drop buttons!
    let lockedState = createInitialComboUiState({
      showtimeId: 'show-a-night',
      cinemaId: 'cinema-a',
      comboAvailability: 'AVAILABLE',
      offers: [OFFER_X],
    });
    lockedState = applyComboQuantityChange(lockedState, 'combo-x', 1);
    lockedState = applyQuoteResponseIfLatest(lockedState, lockedState.latestQuoteSeq, {
      ok: true,
      quote: {
        quoteId: 'quote-panel-ambig',
        quoteVersion: 1,
        kind: 'CREATE',
        showtimeId: 'show-a-night',
        cinemaId: 'cinema-a',
        orderId: null,
        holdId: null,
        baseRevision: null,
        canonicalDigest: 'sha256:ambig',
        seatIds: ['g1'],
        comboSelections: [{ comboId: 'combo-x', quantity: 1 }],
        comboLines: [],
        pickupWindow: OVERNIGHT_SHIFT,
        totalBaseVnd: '200000',
        totalAutoDiscountVnd: '0',
        totalVoucherDiscountVnd: '0',
        totalPayableVnd: '200000',
        status: 'ACTIVE',
        expiresAt: '2026-12-03T16:40:00Z',
        serverTime: '2026-12-03T16:36:00Z',
        requiresExplicitConfirmation: true,
      },
    }).nextState;
    lockedState = beginConfirmSubmission(lockedState, {
      operationType: 'CREATE_ORDER',
      operationId: createClientUuidV7(1764720200000),
      confirmationId: createClientUuidV7(1764720200001),
    });
    lockedState = markConfirmResponseAmbiguous(lockedState);

    rerender(
      <ComboOrderPanel
        state={lockedState}
        onQuantityChange={onQty}
        onRefreshSnapshot={onRefresh}
        onDropAllCombos={onDropAll}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: /Cập nhật danh sách/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bỏ combo, chỉ giữ vé/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Bỏ qua, tiếp tục chỉ với vé/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Tăng số lượng Combo X/i })).toBeDisabled();

    rerender(
      <ComboOrderPanel
        state={lockedState}
        onQuantityChange={onQty}
        onRefreshSnapshot={onRefresh}
        onDropAllCombos={onDropAll}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={vi.fn()}
        onLookupAmbiguousOperation={onLookup}
      />
    );
    const lookupBtn = screen.getByRole('button', { name: /Tra cứu kết quả từ Core/i });
    fireEvent.click(lookupBtn);
    expect(onLookup).toHaveBeenCalledTimes(1);

    // After NOT_FOUND lookup: mutations/refresh/drop remain locked in UI, only re-lookup & exact-binding retry remain enabled!
    const notFoundState = applyAmbiguousOperationLookupResult(lockedState, { kind: 'NOT_FOUND' });
    const onConfirmRetry = vi.fn();
    rerender(
      <ComboOrderPanel
        state={notFoundState}
        onQuantityChange={onQty}
        onRefreshSnapshot={onRefresh}
        onDropAllCombos={onDropAll}
        onProceedTicketOnly={onSkip}
        onConfirmQuote={onConfirmRetry}
        onLookupAmbiguousOperation={onLookup}
      />
    );
    expect(screen.queryByRole('button', { name: /Cập nhật danh sách/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bỏ combo, chỉ giữ vé/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Bỏ qua, tiếp tục chỉ với vé/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Tăng số lượng Combo X/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Tra cứu kết quả từ Core/i })).toBeEnabled();
    const retryConfirmBtn = screen.getByRole('button', {
      name: /Thử gửi lại đúng xác nhận đã khóa mã/i,
    });
    expect(retryConfirmBtn).toBeEnabled();
    fireEvent.click(retryConfirmBtn);
    expect(onConfirmRetry).toHaveBeenCalledTimes(1);
  });
});
