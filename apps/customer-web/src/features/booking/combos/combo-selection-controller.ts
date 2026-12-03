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
  | 'OPERATION_NOT_FOUND_RETRY_ONLY'
  | 'HOLD_EXPIRED';

export type AmbiguousOperationLookupResult =
  | { readonly kind: 'PROCESSING'; readonly message?: string }
  | { readonly kind: 'UNKNOWN'; readonly message?: string }
  | { readonly kind: 'NOT_FOUND'; readonly message?: string }
  | { readonly kind: 'COMMITTED'; readonly order: ComboPendingOrderView }
  | { readonly kind: 'FAILED'; readonly error: ComboApiError };

export type PendingOperationVerificationState =
  | 'IN_FLIGHT'
  | 'PROCESSING'
  | 'UNKNOWN'
  | 'NOT_FOUND_RETRYABLE'
  | 'AMBIGUOUS';

export interface ComboUiState {
  readonly showtimeId: string;
  readonly cinemaId: string | null;
  readonly comboAvailability: ComboAvailabilityStatus;
  readonly offers: readonly ComboOffer[];
  readonly selections: readonly ComboSelectionItem[];
  readonly unresolvedSelectionReasons: Readonly<Record<string, ComboLineChangeDetail>>;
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
    readonly selectionDigestKey: string;
    readonly lookupVerifiedState: PendingOperationVerificationState;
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

function buildSelectionDigestKey(selections: readonly ComboSelectionItem[]): string {
  return sanitizeUiSelections(selections)
    .map((s) => `${s.comboId}:${s.quantity}`)
    .join('|');
}

function selectionsMatch(
  a: readonly ComboSelectionItem[],
  b: readonly ComboSelectionItem[]
): boolean {
  return buildSelectionDigestKey(a) === buildSelectionDigestKey(b);
}

function isMutationLockedByOperation(state: ComboUiState): boolean {
  return (
    state.isSubmittingCommand ||
    state.pendingOperation !== null ||
    state.recoveryMode === 'AMBIGUOUS_LOOKUP_REQUIRED' ||
    state.recoveryMode === 'OPERATION_NOT_FOUND_RETRY_ONLY'
  );
}

function computeUnresolvedSelectionReasons(
  selections: readonly ComboSelectionItem[],
  comboAvailability: ComboAvailabilityStatus,
  offers: readonly ComboOffer[],
  previousReasons: Readonly<Record<string, ComboLineChangeDetail>>,
  bannerChanges: readonly ComboLineChangeDetail[] = []
): Record<string, ComboLineChangeDetail> {
  const offerIds = new Set(offers.map((o) => o.comboId));
  const bannerById = new Map(bannerChanges.map((c) => [c.comboId, c]));
  const result: Record<string, ComboLineChangeDetail> = {};

  for (const sel of selections) {
    if (comboAvailability === 'UNVERIFIED') {
      const prev = bannerById.get(sel.comboId) ?? previousReasons[sel.comboId];
      result[sel.comboId] = {
        comboId: sel.comboId,
        reasonCodes: ['COMBO_UNVERIFIED'],
        currentName: prev?.currentName ?? null,
        currentUnitPriceVnd: null,
        currentPickupWindow: prev?.currentPickupWindow ?? null,
      };
      continue;
    }

    if (comboAvailability === 'EMPTY' || !offerIds.has(sel.comboId)) {
      const prev = bannerById.get(sel.comboId) ?? previousReasons[sel.comboId];
      result[sel.comboId] = {
        comboId: sel.comboId,
        reasonCodes:
          prev && prev.reasonCodes.length > 0 && !prev.reasonCodes.includes('COMBO_UNVERIFIED')
            ? prev.reasonCodes
            : ['CINEMA_UNAVAILABLE'],
        currentName: prev?.currentName ?? null,
        currentUnitPriceVnd: null,
        currentPickupWindow: offers[0]?.pickupWindow ?? prev?.currentPickupWindow ?? null,
      };
    }
  }

  return result;
}

/** Creates initial immutable UI controller state from Core snapshot / order state. */
export function createInitialComboUiState(input: InitialComboControllerInput): ComboUiState {
  const sanitizedSelections = sanitizeUiSelections(input.initialSelections ?? []);
  const unresolvedSelectionReasons = computeUnresolvedSelectionReasons(
    sanitizedSelections,
    input.comboAvailability,
    input.offers,
    {}
  );
  const recoveryMode: ComboRecoveryMode =
    input.comboAvailability === 'UNVERIFIED'
      ? 'UNVERIFIED_SOURCE'
      : Object.keys(unresolvedSelectionReasons).length > 0
        ? 'QUOTE_STALE_REVIEW'
        : 'NONE';

  return {
    showtimeId: input.showtimeId,
    cinemaId: input.cinemaId,
    comboAvailability: input.comboAvailability,
    offers: [...input.offers],
    selections: sanitizedSelections,
    unresolvedSelectionReasons,
    latestQuoteSeq: 0,
    isQuoteLoading: false,
    quote: null,
    isQuoteValidForCurrentSelection: false,
    pendingOrder: input.pendingOrder ?? null,
    purchasedHandover: input.purchasedHandover ?? null,
    isSubmittingCommand: false,
    pendingOperation: null,
    recoveryMode,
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
  if (isMutationLockedByOperation(state)) {
    return state;
  }
  const filtered = state.selections.filter((s) => s.comboId !== comboId);
  const clampedQty = Number.isInteger(nextQuantity) ? nextQuantity : Math.floor(nextQuantity);
  const nextSelections =
    clampedQty >= 1 && clampedQty <= WEB_COMBO_INT4_MAX
      ? sanitizeUiSelections([...filtered, { comboId, quantity: clampedQty }])
      : filtered;

  const nextUnresolved = computeUnresolvedSelectionReasons(
    nextSelections,
    state.comboAvailability,
    state.offers,
    state.unresolvedSelectionReasons
  );
  const unresolvedList = Object.values(nextUnresolved);
  const nextRecoveryMode: ComboRecoveryMode =
    unresolvedList.length > 0
      ? state.comboAvailability === 'UNVERIFIED'
        ? 'UNVERIFIED_SOURCE'
        : 'QUOTE_STALE_REVIEW'
      : state.comboAvailability === 'UNVERIFIED'
        ? 'UNVERIFIED_SOURCE'
        : 'NONE';

  return {
    ...state,
    selections: nextSelections,
    unresolvedSelectionReasons: nextUnresolved,
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: true,
    isQuoteValidForCurrentSelection: false,
    pendingOperation:
      state.pendingOperation && !selectionsMatch(nextSelections, state.selections)
        ? null
        : state.pendingOperation,
    recoveryMode: nextRecoveryMode,
    errorBanner:
      unresolvedList.length > 0
        ? {
            code: state.comboAvailability === 'UNVERIFIED' ? 'BOOKING_TEMPORARILY_UNAVAILABLE' : 'COMBO_UNAVAILABLE',
            message: 'Vẫn còn combo chưa khả dụng cần bạn kiểm tra hoặc bỏ trước khi xác nhận.',
            lineChanges: unresolvedList,
            focusAlertId: 'combo-review-alert',
          }
        : null,
  };
}

/** Drops every selected combo (`combos = []`) while requesting a fresh ticket-only Core quote. */
export function applyDropAllCombos(state: ComboUiState): ComboUiState {
  if (isMutationLockedByOperation(state)) {
    return state;
  }
  return {
    ...state,
    selections: [],
    unresolvedSelectionReasons: {},
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: true,
    isQuoteValidForCurrentSelection: false,
    pendingOperation: null,
    recoveryMode: 'NONE',
    errorBanner: null,
  };
}

/**
 * Applies a Core quote response ONLY when its sequence number matches `state.latestQuoteSeq`
 * AND the state is not locked by an in-flight/ambiguous operation recovery.
 */
export function applyQuoteResponseIfLatest(
  state: ComboUiState,
  responseSeq: number,
  result:
    | { readonly ok: true; readonly quote: ComboQuoteView }
    | { readonly ok: false; readonly error: ComboApiError }
): { readonly nextState: ComboUiState; readonly ignoredOutOfOrder: boolean } {
  if (
    isMutationLockedByOperation(state) ||
    state.pendingOperation !== null ||
    responseSeq !== state.latestQuoteSeq
  ) {
    return { nextState: state, ignoredOutOfOrder: true };
  }

  if (result.ok) {
    const hasUnresolved = Object.keys(state.unresolvedSelectionReasons).length > 0;
    const matchesCurrent = selectionsMatch(state.selections, result.quote.comboSelections);
    if (hasUnresolved || !matchesCurrent) {
      return {
        ignoredOutOfOrder: false,
        nextState: {
          ...state,
          isQuoteLoading: false,
          quote: null,
          isQuoteValidForCurrentSelection: false,
          recoveryMode: 'QUOTE_STALE_REVIEW',
          errorBanner: {
            code: 'COMBO_UNAVAILABLE',
            message: 'Lựa chọn combo hiện tại chưa khớp danh sách hợp lệ; vui lòng xem lại hoặc bỏ combo không khả dụng.',
            lineChanges: Object.values(state.unresolvedSelectionReasons),
            focusAlertId: 'combo-review-alert',
          },
        },
      };
    }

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

  const lineChanges = result.error.comboDetail?.lineChanges ?? [];
  const nextUnresolved = { ...state.unresolvedSelectionReasons };
  for (const ch of lineChanges) {
    if (state.selections.some((s) => s.comboId === ch.comboId)) {
      nextUnresolved[ch.comboId] = ch;
    }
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
      unresolvedSelectionReasons: nextUnresolved,
      isQuoteLoading: false,
      quote: null,
      isQuoteValidForCurrentSelection: false,
      recoveryMode,
      errorBanner: {
        code: result.error.code,
        message: result.error.message,
        lineChanges,
        focusAlertId: 'combo-review-alert',
      },
    },
  };
}

/**
 * Applies refreshed Core snapshot while preserving customer selections and review reasons
 * until the customer explicitly adjusts or drops unavailable lines, and without breaking ambiguous recovery locks.
 */
export function applySnapshotRefresh(
  state: ComboUiState,
  snapshot: {
    readonly cinemaId: string | null;
    readonly comboAvailability: ComboAvailabilityStatus;
    readonly offers: readonly ComboOffer[];
  }
): ComboUiState {
  if (isMutationLockedByOperation(state)) {
    return state;
  }

  const nextUnresolved = computeUnresolvedSelectionReasons(
    state.selections,
    snapshot.comboAvailability,
    snapshot.offers,
    state.unresolvedSelectionReasons,
    state.errorBanner?.lineChanges ?? []
  );
  const unresolvedList = Object.values(nextUnresolved);
  const preservedSelections = [...state.selections];

  let nextRecoveryMode: ComboRecoveryMode = 'NONE';
  let nextBanner: ComboUiState['errorBanner'] = null;

  if (snapshot.comboAvailability === 'UNVERIFIED') {
    nextRecoveryMode = 'UNVERIFIED_SOURCE';
    if (preservedSelections.length > 0) {
      nextBanner = {
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message:
          'Nguồn combo chưa thể xác minh sau khi làm mới; lựa chọn cũ vẫn được giữ để bạn thử lại hoặc chủ động bỏ.',
        lineChanges: unresolvedList,
        focusAlertId: 'combo-review-alert',
      };
    }
  } else if (unresolvedList.length > 0) {
    nextRecoveryMode = 'QUOTE_STALE_REVIEW';
    nextBanner = {
      code: 'COMBO_UNAVAILABLE',
      message:
        snapshot.comboAvailability === 'EMPTY'
          ? 'Suất chiếu không còn mở bán combo; các combo đã chọn được giữ lại để bạn xác nhận bỏ.'
          : 'Một hoặc nhiều combo bạn đã chọn không còn trong danh sách khả dụng; vui lòng bỏ hoặc đổi trước khi xác nhận.',
      lineChanges: unresolvedList,
      focusAlertId: 'combo-review-alert',
    };
  }

  return {
    ...state,
    cinemaId: snapshot.cinemaId,
    comboAvailability: snapshot.comboAvailability,
    offers: [...snapshot.offers],
    selections: preservedSelections,
    unresolvedSelectionReasons: nextUnresolved,
    latestQuoteSeq: state.latestQuoteSeq + 1,
    isQuoteLoading: false,
    quote: null,
    isQuoteValidForCurrentSelection: false,
    recoveryMode: nextRecoveryMode,
    errorBanner: nextBanner,
  };
}

/** Records start of a confirmation command; enforces full state-machine & ID-reuse invariants. */
export function beginConfirmSubmission(
  state: ComboUiState,
  params: {
    readonly operationType: 'CREATE_ORDER' | 'REVISE_ORDER';
    readonly operationId: string;
    readonly confirmationId: string;
  }
): ComboUiState {
  if (!canConfirmComboAction(state)) {
    throw new Error(
      'Cannot submit confirmation: state machine requires resolved selections, active quote, and unlocked recoveryMode.'
    );
  }
  const quote = state.quote!;
  const currentDigestKey = buildSelectionDigestKey(state.selections);

  if (state.pendingOperation !== null) {
    if (state.pendingOperation.lookupVerifiedState !== 'NOT_FOUND_RETRYABLE') {
      throw new Error(
        'Cannot start confirmation while prior pendingOperation outcome has not been resolved via lookup.'
      );
    }
    if (
      state.pendingOperation.operationType !== params.operationType ||
      state.pendingOperation.operationId !== params.operationId ||
      state.pendingOperation.confirmationId !== params.confirmationId ||
      state.pendingOperation.quoteId !== quote.quoteId ||
      state.pendingOperation.quoteVersion !== quote.quoteVersion ||
      state.pendingOperation.selectionDigestKey !== currentDigestKey
    ) {
      throw new Error(
        'Retry of unresolved intent must preserve the exact pending operationId, confirmationId, quoteId, and selections.'
      );
    }
  }

  return {
    ...state,
    isSubmittingCommand: true,
    pendingOperation: {
      operationType: params.operationType,
      operationId: params.operationId,
      confirmationId: params.confirmationId,
      quoteId: quote.quoteId,
      quoteVersion: quote.quoteVersion,
      selectionDigestKey: currentDigestKey,
      lookupVerifiedState: 'IN_FLIGHT',
    },
    errorBanner: null,
  };
}

/** Handles network loss / 504 timeout cleanly by locking mutations until `lookupOperation` runs. */
export function markConfirmResponseAmbiguous(
  state: ComboUiState,
  message = 'Mất phản hồi từ hệ thống khi xác nhận. Đang cần tra cứu kết quả trước khi thử lại.'
): ComboUiState {
  if (!state.pendingOperation) {
    throw new Error('Cannot mark confirm response ambiguous without an active pendingOperation binding.');
  }
  return {
    ...state,
    isSubmittingCommand: false,
    pendingOperation: {
      ...state.pendingOperation,
      lookupVerifiedState: 'AMBIGUOUS',
    },
    recoveryMode: 'AMBIGUOUS_LOOKUP_REQUIRED',
    errorBanner: {
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message,
      lineChanges: [],
      focusAlertId: 'combo-review-alert',
    },
  };
}

/** Applies Core operation-outcome lookup result strictly before allowing retry or re-editing. */
export function applyAmbiguousOperationLookupResult(
  state: ComboUiState,
  lookup: AmbiguousOperationLookupResult
): ComboUiState {
  if (lookup.kind === 'COMMITTED') {
    return applyConfirmOrPurchaseResult(state, { ok: true, order: lookup.order });
  }
  if (lookup.kind === 'FAILED') {
    return applyConfirmOrPurchaseResult(state, { ok: false, error: lookup.error });
  }
  if (lookup.kind === 'PROCESSING') {
    return {
      ...state,
      isSubmittingCommand: false,
      recoveryMode: 'AMBIGUOUS_LOOKUP_REQUIRED',
      pendingOperation: state.pendingOperation
        ? { ...state.pendingOperation, lookupVerifiedState: 'PROCESSING' }
        : null,
      errorBanner: {
        code: 'OPERATION_PROCESSING',
        message:
          lookup.message ??
          'Cinema Core vẫn đang xử lý lệnh xác nhận trước đó; vui lòng kiểm tra lại kết quả trước khi thao tác mới.',
        lineChanges: [],
        focusAlertId: 'combo-review-alert',
      },
    };
  }
  if (lookup.kind === 'UNKNOWN') {
    return {
      ...state,
      isSubmittingCommand: false,
      recoveryMode: 'AMBIGUOUS_LOOKUP_REQUIRED',
      pendingOperation: state.pendingOperation
        ? { ...state.pendingOperation, lookupVerifiedState: 'UNKNOWN' }
        : null,
      errorBanner: {
        code: 'OPERATION_OUTCOME_UNKNOWN',
        message:
          lookup.message ??
          'Chưa thể xác định kết quả lệnh trước đó từ Core; giữ nguyên khóa an toàn và tra cứu lại.',
        lineChanges: [],
        focusAlertId: 'combo-review-alert',
      },
    };
  }

  // NOT_FOUND after timeout does NOT prove the prior operation failed or cannot execute late:
  // keep the existing operation/quote binding strictly locked for exact-ID retry or re-lookup
  // until Core returns a terminal outcome (COMMITTED or FAILED).
  if (!state.pendingOperation) {
    return {
      ...state,
      isSubmittingCommand: false,
      recoveryMode: 'NONE',
      errorBanner: {
        code: 'OPERATION_NOT_RECORDED',
        message:
          lookup.message ??
          'Core chưa ghi nhận lệnh xác nhận trước đó và hiện không có thao tác đang chờ.',
        lineChanges: [],
        focusAlertId: 'combo-review-alert',
      },
    };
  }

  return {
    ...state,
    isSubmittingCommand: false,
    recoveryMode: 'OPERATION_NOT_FOUND_RETRY_ONLY',
    pendingOperation: {
      ...state.pendingOperation,
      lookupVerifiedState: 'NOT_FOUND_RETRYABLE',
    },
    errorBanner: {
      code: 'OPERATION_NOT_RECORDED',
      message:
        lookup.message ??
        'Core chưa thấy mã thao tác trước đó; lệnh cũ vẫn có thể đến muộn nên giữ nguyên khóa đổi món. Hãy tra cứu lại hoặc gửi lại đúng xác nhận đã giữ mã.',
      lineChanges: [],
      focusAlertId: 'combo-review-alert',
    },
  };
}

/** Applies terminal success/failure result (from direct response OR terminal recovery lookup). */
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
      unresolvedSelectionReasons: {},
      isQuoteValidForCurrentSelection: false,
      recoveryMode: 'NONE',
      errorBanner: null,
    };
  }

  const err = result.error;
  const lineChanges = err.comboDetail?.lineChanges ?? [];
  const nextUnresolved = { ...state.unresolvedSelectionReasons };
  for (const ch of lineChanges) {
    if (state.selections.some((s) => s.comboId === ch.comboId)) {
      nextUnresolved[ch.comboId] = ch;
    }
  }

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
    unresolvedSelectionReasons: nextUnresolved,
    isQuoteValidForCurrentSelection: false,
    recoveryMode,
    errorBanner: {
      code: err.code,
      message: err.message,
      lineChanges,
      focusAlertId: 'combo-review-alert',
    },
  };
}

/** Computes whether Confirm CTA is strictly allowed (blocks stale quotes, unresolved lines, loading states, recovery locks). */
export function canConfirmComboAction(state: ComboUiState): boolean {
  if (state.isSubmittingCommand || state.isQuoteLoading) {
    return false;
  }
  if (state.recoveryMode === 'OPERATION_NOT_FOUND_RETRY_ONLY') {
    if (
      state.pendingOperation === null ||
      state.pendingOperation.lookupVerifiedState !== 'NOT_FOUND_RETRYABLE' ||
      state.quote === null ||
      !state.isQuoteValidForCurrentSelection ||
      state.quote.status !== 'ACTIVE'
    ) {
      return false;
    }
    return (
      state.pendingOperation.quoteId === state.quote.quoteId &&
      state.pendingOperation.quoteVersion === state.quote.quoteVersion &&
      state.pendingOperation.selectionDigestKey === buildSelectionDigestKey(state.selections) &&
      selectionsMatch(state.selections, state.quote.comboSelections)
    );
  }
  if (state.recoveryMode !== 'NONE' || state.pendingOperation !== null) {
    return false;
  }
  if (Object.keys(state.unresolvedSelectionReasons).length > 0) {
    return false;
  }
  if (state.selections.length > 0) {
    if (state.comboAvailability !== 'AVAILABLE') {
      return false;
    }
    const offerIds = new Set(state.offers.map((o) => o.comboId));
    if (state.selections.some((s) => !offerIds.has(s.comboId))) {
      return false;
    }
  }
  if (state.quote === null || !state.isQuoteValidForCurrentSelection || state.quote.status !== 'ACTIVE') {
    return false;
  }
  return selectionsMatch(state.selections, state.quote.comboSelections);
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
