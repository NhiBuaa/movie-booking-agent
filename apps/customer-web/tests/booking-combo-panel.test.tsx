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
  applyConfirmOrPurchaseResult,
  createInitialComboUiState,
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
});
