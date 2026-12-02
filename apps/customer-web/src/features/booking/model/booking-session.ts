'use client';

export interface CoreQuoteSummaryRef {
  quoteId: string;
  quoteVersion: number;
  canonicalDigest: string;
  expiresAt?: string;
}

export interface BookingCoreSessionState {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
  selectedSeatIds: string[];
  quote: CoreQuoteSummaryRef | null;
  pendingOperationId: string | null;
  pendingConfirmationId: string | null;
  lastOrderId: string | null;
}

const SESSION_PREFIX = 'cinora_booking_core_v1';
const ANON_HANDOFF_PREFIX = 'cinora_booking_core_anon_handoff';

/**
 * Generates an RFC 9562 UUIDv7 using Web Crypto (`crypto.getRandomValues`)
 * compatible with both Node 24 tests and browser clients.
 */
export function generateClientUuidV7(issuedAtMs: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);

  const tsBig = BigInt(Math.max(0, Math.trunc(issuedAtMs)));
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function createEmptyBookingSessionState(scope: {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
}): BookingCoreSessionState {
  return {
    subjectUserId: scope.subjectUserId,
    sessionId: scope.sessionId,
    showtimeId: scope.showtimeId,
    selectedSeatIds: [],
    quote: null,
    pendingOperationId: null,
    pendingConfirmationId: null,
    lastOrderId: null,
  };
}

function sameSeatSelection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, idx) => v === sb[idx]);
}

export function applySeatDraftChange(
  state: BookingCoreSessionState,
  seatIds: readonly string[]
): BookingCoreSessionState {
  const unique = Array.from(new Set(seatIds));
  if (sameSeatSelection(state.selectedSeatIds, unique)) {
    return state;
  }
  return {
    ...state,
    selectedSeatIds: unique,
    quote: null,
    pendingOperationId: null,
    pendingConfirmationId: null,
  };
}

export function isSameQuoteMaterial(
  a: CoreQuoteSummaryRef | null,
  b: CoreQuoteSummaryRef | null
): boolean {
  if (!a || !b) return false;
  return (
    a.quoteId === b.quoteId &&
    a.quoteVersion === b.quoteVersion &&
    a.canonicalDigest === b.canonicalDigest
  );
}

/**
 * Reuses the exact `(operationId, confirmationId)` pair across retries for an
 * identical quote, or mints a fresh UUIDv7 pair when quote or selection changed.
 */
export function beginCreateOrderAttempt(
  state: BookingCoreSessionState,
  quote: CoreQuoteSummaryRef
): {
  nextState: BookingCoreSessionState;
  operationId: string;
  confirmationId: string;
} {
  if (
    isSameQuoteMaterial(state.quote, quote) &&
    state.pendingOperationId &&
    state.pendingConfirmationId
  ) {
    return {
      nextState: state,
      operationId: state.pendingOperationId,
      confirmationId: state.pendingConfirmationId,
    };
  }

  const operationId = generateClientUuidV7();
  const confirmationId = generateClientUuidV7();
  return {
    nextState: {
      ...state,
      quote,
      pendingOperationId: operationId,
      pendingConfirmationId: confirmationId,
    },
    operationId,
    confirmationId,
  };
}

export function rotateConfirmationForActiveQuote(
  state: BookingCoreSessionState,
  quote: CoreQuoteSummaryRef
): {
  nextState: BookingCoreSessionState;
  operationId: string;
  confirmationId: string;
} {
  const operationId = generateClientUuidV7();
  const confirmationId = generateClientUuidV7();
  return {
    nextState: {
      ...state,
      quote,
      pendingOperationId: operationId,
      pendingConfirmationId: confirmationId,
    },
    operationId,
    confirmationId,
  };
}

export function syncBookingSessionAuthScope(
  state: BookingCoreSessionState,
  nextScope: { subjectUserId: string | null; sessionId: string | null }
): BookingCoreSessionState {
  if (
    state.subjectUserId === nextScope.subjectUserId &&
    state.sessionId === nextScope.sessionId
  ) {
    return state;
  }

  // Strictly reset drafts, quotes, and command IDs when switching subject/session
  return createEmptyBookingSessionState({
    subjectUserId: nextScope.subjectUserId,
    sessionId: nextScope.sessionId,
    showtimeId: state.showtimeId,
  });
}

function buildStorageKey(scope: {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
}): string {
  return `${SESSION_PREFIX}:${scope.subjectUserId ?? 'anon'}:${scope.sessionId ?? 'anon'}:${scope.showtimeId}`;
}

export function saveAnonA02SeatDraft(showtimeId: string, seatIds: readonly string[]): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      `${ANON_HANDOFF_PREFIX}:${showtimeId}`,
      JSON.stringify({ selectedSeatIds: seatIds, savedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota / disabled storage
  }
}

export function consumeAnonA02SeatDraft(showtimeId: string): string[] | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const key = `${ANON_HANDOFF_PREFIX}:${showtimeId}`;
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    window.sessionStorage.removeItem(key);
    const parsed = JSON.parse(raw) as { selectedSeatIds?: unknown; savedAt?: number };
    if (
      Array.isArray(parsed?.selectedSeatIds) &&
      typeof parsed.savedAt === 'number' &&
      Date.now() - parsed.savedAt < 30 * 60 * 1000
    ) {
      return parsed.selectedSeatIds.filter((s): s is string => typeof s === 'string');
    }
  } catch {
    // Ignore corrupted storage
  }
  return null;
}

export function loadBookingSessionState(scope: {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
}): BookingCoreSessionState {
  const empty = createEmptyBookingSessionState(scope);
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return empty;
  }
  try {
    const raw = window.sessionStorage.getItem(buildStorageKey(scope));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<BookingCoreSessionState>;
    if (
      parsed.subjectUserId !== scope.subjectUserId ||
      parsed.sessionId !== scope.sessionId ||
      parsed.showtimeId !== scope.showtimeId
    ) {
      return empty;
    }
    return {
      ...empty,
      selectedSeatIds: Array.isArray(parsed.selectedSeatIds)
        ? parsed.selectedSeatIds.filter((s): s is string => typeof s === 'string')
        : [],
      quote: parsed.quote ?? null,
      pendingOperationId:
        typeof parsed.pendingOperationId === 'string' ? parsed.pendingOperationId : null,
      pendingConfirmationId:
        typeof parsed.pendingConfirmationId === 'string' ? parsed.pendingConfirmationId : null,
      lastOrderId: typeof parsed.lastOrderId === 'string' ? parsed.lastOrderId : null,
    };
  } catch {
    return empty;
  }
}

export function saveBookingSessionState(state: BookingCoreSessionState): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      buildStorageKey({
        subjectUserId: state.subjectUserId,
        sessionId: state.sessionId,
        showtimeId: state.showtimeId,
      }),
      JSON.stringify(state)
    );
  } catch {
    // Ignore storage quota
  }
}

export function recordPendingCreateOperationRef(
  operationType: 'CREATE_ORDER' | 'RELEASE_ORDER',
  operationId: string,
  orderId?: string | null
): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      `${SESSION_PREFIX}:last_op`,
      JSON.stringify({ operationType, operationId, orderId: orderId ?? null, savedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota
  }
}

export function readLastBookingOperationRef(): {
  operationType: 'CREATE_ORDER' | 'RELEASE_ORDER';
  operationId: string;
  orderId: string | null;
} | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(`${SESSION_PREFIX}:last_op`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      operationType?: 'CREATE_ORDER' | 'RELEASE_ORDER';
      operationId?: string;
      orderId?: string | null;
      savedAt?: number;
    };
    if (
      (parsed.operationType === 'CREATE_ORDER' || parsed.operationType === 'RELEASE_ORDER') &&
      typeof parsed.operationId === 'string'
    ) {
      return {
        operationType: parsed.operationType,
        operationId: parsed.operationId,
        orderId: parsed.orderId ?? null,
      };
    }
  } catch {
    // Ignore
  }
  return null;
}

export function recordShowtimeSelectionHandoff(showtimeId: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      `${SESSION_PREFIX}:active_showtime`,
      JSON.stringify({ showtimeId, selectedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota
  }
}
