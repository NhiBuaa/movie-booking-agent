/**
 * B-03 Add Order Combos — Customer Web State Controller & Recovery Model
 * (T010 / T015-ui / T019-ui / T022-ui / T026-ui).
 *
 * Pure UI/BFF orchestration helpers enforcing:
 * - Out-of-order quote response discarding (`quoteSeq` monotonicity).
 * - Immediate quote invalidation when combo quantities change before new Core quote arrives.
 * - Unverified vs confirmed Empty vs Available snapshot distinction with ticket-only escape path.
 * - Method B (`COMBO_REVIEW_REQUIRED` / `QUOTE_STALE`) typed reason mapping and focus recovery.
 * - Ambiguous timeout recovery requiring Core `lookupOperation(operationId)` before retry
 *   while preserving `(operationId, confirmationId)` for identical intent vs fresh IDs on re-confirm.
 * - Unpurchased pending payable display vs confirmed O-04 handover display (0 entitlement before purchase).
 */

import type {
  ComboApiError,
  ComboAvailabilityStatus,
  ComboLineChangeDetail,
  ComboLineChangeReasonCode,
  ComboOffer,
  ComboPendingOrderView,
  ComboPurchasedHandoverView,
  ComboQuoteView,
  ComboSelectionItem,
  ComboServiceShift,
} from '@platform/contracts/booking/combo.ts';

export const WEB_COMBO_INT4_MAX = 2_147_483_647;

export type ComboRecoveryMode =
  | 'NONE'
  | 'UNVERIFIED_SOURCE'
  | 'QUOTE_STALE_REVIEW'
  | 'METHOD_B_PURCHASE_REVIEW'
  | 'ORDER_REVISION_CHANGED'
  | 'AMBIGUOUS_LOOKUP_REQUIRED'
  | 'HOLD_EXPIRED';

export interface ComboUiState {
  readonly showtimeId: string;
  readonly cinemaId: string | null;
  readonly comboAvailability: ComboAvailabilityStatus;
  readonly offers: readonly ComboOffer[];
  readonly selections: readonly ComboSelectionItem[];
  readonly latestQuoteSeq: number;
  readonly isQuoteLoading: boolean;
  readonly quote: ComboQuoteView | null;
  readonly isQuoteValidForCurrentSelection: boolean;
  readonly pendingOrder: ComboPendingOrderView | null;
  readonly purchasedHandover: ComboPurchasedHandoverView | null;
  readonly isSubmittingCommand: boolean;
  readonly pendingOperation: {
    readonly operationType: 'CREATE_ORDER' | 'REVISE_ORDER';
    readonly operationId: string;
    readonly confirmationId: string;
    readonly quoteId: string;
    readonly quoteVersion: number;
  } | null;
  readonly recoveryMode: ComboRecoveryMode;
  readonly errorBanner: {
    readonly code: string;
    readonly message: string;
    readonly lineChanges: readonly ComboLineChangeDetail[];
    readonly focusAlertId: string;
  } | null;
}

export interface InitialComboControllerInput {
  readonly showtimeId: string;
  readonly cinemaId: string | null;
  readonly comboAvailability: ComboAvailabilityStatus;
  readonly offers: readonly ComboOffer[];
  readonly initialSelections?: readonly ComboSelectionItem[];
  readonly pendingOrder?: ComboPendingOrderView | null;
  readonly purchasedHandover?: ComboPurchasedHandoverView | null;
}

/** Creates initial immutable UI controller state from Core snapshot / order state. */
export function createInitialComboUiState(input: InitialComboControllerInput): ComboUiState {
  return {
    showtimeId: input.showtimeId,
    cinemaId: input.cinemaId,
    comboAvailability: input.comboAvailability,
    offers: [...input.offers],
    selections: sanitizeUiSelections(input.initialSelections ?? []),
    latestQuoteSeq: 0,
    isQuoteLoading: false,
    quote: null,
    isQuoteValidForCurrentSelection: false,
    pendingOrder: input.pendingOrder ?? null,
    purchasedHandover: input.purchasedHandover ?? null,
    isSubmittingCommand: false,
    pendingOperation: null,
    recoveryMode: input.comboAvailability === 'UNVERIFIED' ? 'UNVERIFIED_SOURCE' : 'NONE',
    errorBanner: null,
  };
}

/** Canonicalizes and filters invalid client selections locally (Core still enforces authoritatively). */
export function sanitizeUiSelections(
  items: readonly ComboSelectionItem[]
): ComboSelectionItem[] {
  const byId = new Map<string, number>();
  for (const item of items) {
    const id = item.comboId.trim();
    if (!id || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > WEB_COMBO_INT4_MAX) {
      continue;
    }
    byId.set(id, item.quantity);
  }
  return Array.from(byId.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([comboId, quantity]) => ({ comboId, quantity }));
}

/** Updates one combo's quantity (`<= 0` removes line); immediately invalidates stale quote & advances seq. */
export function applyComboQuantityChange(
  state: ComboUiState,
  comboId: string,
  nextQuantity: number
): ComboUiState {
  if (state.recoveryMode === 'AMBIGUOUS_LOOKUP_REQUIRED') {
    return state;
  }
  const filtered = state.selections.filter((s) => s.comboId !== comboId);
  const clampedQty = Number.isInteger(nextQuantity) ? nextQuantity : Math.floor(nextQuantity);
  const nextSelections =
    clampedQty >= 1 && clampedQty <= WEB_COMBO_INT4_MAX
      ? sanitizeUiSelections([...filtered, { comboId, quantity: clampedQty }])
      : filtered;

  return {
    ...state,
    selections: nextSelections,
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: true,
    isQuoteValidForCurrentSelection: false,
    recoveryMode: state.comboAvailability === 'UNVERIFIED' ? 'UNVERIFIED_SOURCE' : 'NONE',
    errorBanner: null,
  };
}

/** Drops every selected combo (`combos = []`) while requesting a fresh ticket-only Core quote. */
export function applyDropAllCombos(state: ComboUiState): ComboUiState {
  return {
    ...state,
    selections: [],
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: true,
    isQuoteValidForCurrentSelection: false,
    recoveryMode: 'NONE',
    errorBanner: null,
  };
}

/**
 * Applies a Core quote response ONLY when its sequence number matches `state.latestQuoteSeq`.
 * Out-of-order delayed responses are cleanly discarded without re-enabling confirmation!
 */
export function applyQuoteResponseIfLatest(
  state: ComboUiState,
  responseSeq: number,
  result:
    | { readonly ok: true; readonly quote: ComboQuoteView }
    | { readonly ok: false; readonly error: ComboApiError }
): { readonly nextState: ComboUiState; readonly ignoredOutOfOrder: boolean } {
  if (responseSeq !== state.latestQuoteSeq) {
    return { nextState: state, ignoredOutOfOrder: true };
  }

  if (result.ok) {
    return {
      ignoredOutOfOrder: false,
      nextState: {
        ...state,
        isQuoteLoading: false,
        quote: result.quote,
        isQuoteValidForCurrentSelection: true,
        recoveryMode: 'NONE',
        errorBanner: null,
      },
    };
  }

  const recoveryMode: ComboRecoveryMode =
    result.error.code === 'BOOKING_TEMPORARILY_UNAVAILABLE'
      ? 'UNVERIFIED_SOURCE'
      : result.error.code === 'ORDER_REVISION_CHANGED'
        ? 'ORDER_REVISION_CHANGED'
        : result.error.code === 'HOLD_EXPIRED'
          ? 'HOLD_EXPIRED'
          : 'QUOTE_STALE_REVIEW';

  return {
    ignoredOutOfOrder: false,
    nextState: {
      ...state,
      isQuoteLoading: false,
      quote: null,
      isQuoteValidForCurrentSelection: false,
      recoveryMode,
      errorBanner: {
        code: result.error.code,
        message: result.error.message,
        lineChanges: result.error.comboDetail?.lineChanges ?? [],
        focusAlertId: 'combo-review-alert',
      },
    },
  };
}

/** Applies refreshed Core snapshot safely without discarding user recovery choices unless fixed. */
export function applySnapshotRefresh(
  state: ComboUiState,
  snapshot: {
    readonly cinemaId: string | null;
    readonly comboAvailability: ComboAvailabilityStatus;
    readonly offers: readonly ComboOffer[];
  }
): ComboUiState {
  const offerIds = new Set(snapshot.offers.map((o) => o.comboId));
  const reconciledSelections = state.selections.filter((s) => offerIds.has(s.comboId));

  return {
    ...state,
    cinemaId: snapshot.cinemaId,
    comboAvailability: snapshot.comboAvailability,
    offers: [...snapshot.offers],
    selections: reconciledSelections,
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: false,
    isQuoteValidForCurrentSelection: false,
    recoveryMode: snapshot.comboAvailability === 'UNVERIFIED' ? 'UNVERIFIED_SOURCE' : 'NONE',
    errorBanner: null,
  };
}

/** Records start of a confirmation command so timeout/lost response preserves exact operationId + confirmationId. */
export function beginConfirmSubmission(
  state: ComboUiState,
  params: {
    readonly operationType: 'CREATE_ORDER' | 'REVISE_ORDER';
    readonly operationId: string;
    readonly confirmationId: string;
  }
): ComboUiState {
  if (!state.quote || !state.isQuoteValidForCurrentSelection || state.isQuoteLoading) {
    throw new Error('Cannot submit confirmation while quote is stale or loading.');
  }
  return {
    ...state,
    isSubmittingCommand: true,
    pendingOperation: {
      operationType: params.operationType,
      operationId: params.operationId,
      confirmationId: params.confirmationId,
      quoteId: state.quote.quoteId,
      quoteVersion: state.quote.quoteVersion,
    },
    errorBanner: null,
  };
}

/** Handles network loss / 504 timeout cleanly by locking mutations until `lookupOperation` runs. */
export function markConfirmResponseAmbiguous(
  state: ComboUiState,
  message = 'Mất phản hồi từ hệ thống khi xác nhận. Đang cần tra cứu kết quả trước khi thử lại.'
): ComboUiState {
  return {
    ...state,
    isSubmittingCommand: false,
    recoveryMode: 'AMBIGUOUS_LOOKUP_REQUIRED',
    errorBanner: {
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message,
      lineChanges: [],
      focusAlertId: 'combo-review-alert',
    },
  };
}

/** Applies terminal success/failure result (from direct response OR recovery lookupOperation). */
export function applyConfirmOrPurchaseResult(
  state: ComboUiState,
  result:
    | { readonly ok: true; readonly order: ComboPendingOrderView }
    | { readonly ok: false; readonly error: ComboApiError }
): ComboUiState {
  if (result.ok) {
    return {
      ...state,
      isSubmittingCommand: false,
      pendingOperation: null,
      pendingOrder: result.order,
      isQuoteValidForCurrentSelection: false,
      recoveryMode: 'NONE',
      errorBanner: null,
    };
  }

  const err = result.error;
  const recoveryMode: ComboRecoveryMode =
    err.code === 'COMBO_REVIEW_REQUIRED'
      ? 'METHOD_B_PURCHASE_REVIEW'
      : err.code === 'ORDER_REVISION_CHANGED'
        ? 'ORDER_REVISION_CHANGED'
        : err.code === 'HOLD_EXPIRED'
          ? 'HOLD_EXPIRED'
          : err.code === 'BOOKING_TEMPORARILY_UNAVAILABLE'
            ? 'UNVERIFIED_SOURCE'
            : 'QUOTE_STALE_REVIEW';

  return {
    ...state,
    isSubmittingCommand: false,
    pendingOperation: null,
    isQuoteValidForCurrentSelection: false,
    recoveryMode,
    errorBanner: {
      code: err.code,
      message: err.message,
      lineChanges: err.comboDetail?.lineChanges ?? [],
      focusAlertId: 'combo-review-alert',
    },
  };
}

/** Computes whether Confirm CTA is strictly allowed (blocks stale quotes, loading states, unverified sources, ambiguous locks). */
export function canConfirmComboAction(state: ComboUiState): boolean {
  if (state.isSubmittingCommand || state.isQuoteLoading) {
    return false;
  }
  if (state.recoveryMode === 'AMBIGUOUS_LOOKUP_REQUIRED' || state.recoveryMode === 'HOLD_EXPIRED') {
    return false;
  }
  if (state.selections.length > 0 && state.comboAvailability !== 'AVAILABLE') {
    return false;
  }
  return state.quote !== null && state.isQuoteValidForCurrentSelection;
}

/** Generates RFC 9562 UUIDv7 on browser/Node for operationId & confirmationId. */
export function createClientUuidV7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const VND_FORMATTER = new Intl.NumberFormat('vi-VN');

/** Formats unsigned integer VND string accurately without floating-point rounding loss. */
export function formatVndString(rawVnd: string): string {
  if (!/^(?:0|[1-9]\d*)$/.test(rawVnd)) {
    return '0 ₫';
  }
  const big = BigInt(rawVnd);
  if (big <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return `${VND_FORMATTER.format(Number(big))} ₫`;
  }
  return `${rawVnd} ₫`;
}

/** Maps Core line-level change reasons to plain Vietnamese guidance. */
export function translateComboReasonCode(code: ComboLineChangeReasonCode): string {
  switch (code) {
    case 'WRONG_CINEMA':
      return 'Combo không áp dụng tại rạp của suất chiếu.';
    case 'CATALOG_INACTIVE':
      return 'Combo đã ngừng bán trên toàn chuỗi.';
    case 'CINEMA_UNAVAILABLE':
      return 'Rạp tạm ngừng cung cấp combo này.';
    case 'COMPONENTS_CHANGED':
      return 'Thành phần món hoặc quy cách đóng gói đã thay đổi.';
    case 'PICKUP_WINDOW_CHANGED':
      return 'Ca nhận combo đã đổi thời gian phục vụ.';
    case 'PICKUP_WINDOW_UNAVAILABLE':
      return 'Chưa có ca nhận hợp lệ cho suất chiếu này.';
    case 'PRICE_CHANGED':
      return 'Đơn giá hoặc phân bổ ưu đãi vừa được cập nhật.';
    case 'COMBO_UNVERIFIED':
      return 'Chưa thể xác minh dữ liệu nguồn combo từ Cinema Core.';
  }
}

/**
 * Formats pickup shift bounds in the shift's published IANA timezone and explicitly flags
 * overnight next-day handover windows when `closesAtUtc` crosses midnight.
 */
export function formatPickupWindowDisplay(shift: ComboServiceShift): {
  readonly label: string;
  readonly isOvernightNextDay: boolean;
} {
  const openDate = new Date(shift.opensAtUtc);
  const closeDate = new Date(shift.closesAtUtc);

  const dateFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: shift.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const timeFmt = new Intl.DateTimeFormat('vi-VN', {
    timeZone: shift.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const openLocalDate = dateFmt.format(openDate);
  const closeLocalDate = dateFmt.format(closeDate);
  const openTime = timeFmt.format(openDate);
  const closeTime = timeFmt.format(closeDate);
  const isOvernightNextDay = closeLocalDate > openLocalDate;

  if (isOvernightNextDay) {
    return {
      isOvernightNextDay: true,
      label: `Ca nhận ${openLocalDate}: ${openTime} -> ${closeTime} ngày ${closeLocalDate} (qua 0 giờ, ${shift.timezone})`,
    };
  }

  return {
    isOvernightNextDay: false,
    label: `Ca nhận ${openLocalDate}: ${openTime} -> ${closeTime} (${shift.timezone})`,
  };
}

/** Computes remaining hold seconds strictly from Core serverTime & holdExpiresAt (never client clock). */
export function computeRemainingHoldSecondsFromCore(
  holdExpiresAtUtc: string,
  coreServerTimeUtc: string
): number {
  const diffMs = Date.parse(holdExpiresAtUtc) - Date.parse(coreServerTimeUtc);
  if (!Number.isFinite(diffMs) || diffMs <= 0) {
    return 0;
  }
  return Math.floor(diffMs / 1000);
}
