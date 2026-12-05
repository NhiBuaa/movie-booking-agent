'use client';

export interface CoreQuoteSummaryRef {
  quoteId: string;
  quoteVersion: number;
  canonicalDigest: string;
  expiresAt?: string;
}

export interface CreateOrderCanonicalPayload {
  quoteId: string;
  quoteVersion: number;
  canonicalDigest: string;
  admissionPolicyVersion: number;
  seatIds: string[];
}

export type UnresolvedCreateLifecycle =
  | 'PREPARED'
  | 'UNRESOLVED'
  | 'PROCESSING'
  | 'RETRYABLE_SAME_OP';

export interface UnresolvedCreateCommandState {
  operationType: 'CREATE_ORDER';
  operationId: string;
  confirmationId: string;
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
  quote: CoreQuoteSummaryRef;
  canonicalPayload: CreateOrderCanonicalPayload;
  lifecycle: UnresolvedCreateLifecycle;
  lookupNotFoundCount: number;
  lastErrorMessage: string | null;
  updatedAtMs: number;
}

export interface PersistentReleaseCommandState {
  operationType: 'RELEASE_ORDER';
  operationId: string;
  subjectUserId: string;
  sessionId: string;
  orderId: string;
  baseRevision: number;
  holdId: string;
  reason: 'USER_CANCELLED' | 'USER_ABANDONED_SHOWTIME';
  lifecycle: 'PREPARED' | 'UNRESOLVED' | 'PROCESSING' | 'RETRYABLE_SAME_OP' | 'SUCCEEDED' | 'REJECTED';
  lookupNotFoundCount: number;
  updatedAtMs: number;
}

export interface BookingOperationOwnerScope {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId?: string | null;
  orderId?: string | null;
}

export interface BookingCoreSessionState {
  subjectUserId: string | null;
  sessionId: string | null;
  showtimeId: string;
  selectedSeatIds: string[];
  quote: CoreQuoteSummaryRef | null;
  pendingOperationId: string | null;
  pendingConfirmationId: string | null;
  unresolvedCreateCommand: UnresolvedCreateCommandState | null;
  lastOrderId: string | null;
}

const SESSION_PREFIX = 'cinora_booking_core_v1';
const ANON_HANDOFF_PREFIX = 'cinora_booking_core_anon_handoff';

export function isCreateCommandUnresolved(cmd: UnresolvedCreateCommandState | null | undefined): boolean {
  if (!cmd) return false;
  return (
    cmd.lifecycle === 'UNRESOLVED' ||
    cmd.lifecycle === 'PROCESSING' ||
    cmd.lifecycle === 'RETRYABLE_SAME_OP'
  );
}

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
    unresolvedCreateCommand: null,
    lastOrderId: null,
  };
}

function sameSeatSelection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, idx) => v === sb[idx]);
}

/**
 * Updates mutable seat selection draft and clears stale quote preview.
 * Preserves any active unresolved/PROCESSING CREATE_ORDER command intact so draft edits
 * or snapshot refreshes cannot discard an in-flight/ambiguous operation ID.
 */
export function applySeatDraftChange(
  state: BookingCoreSessionState,
  seatIds: readonly string[]
): BookingCoreSessionState {
  const unique = Array.from(new Set(seatIds));
  if (sameSeatSelection(state.selectedSeatIds, unique)) {
    return state;
  }
  if (isCreateCommandUnresolved(state.unresolvedCreateCommand)) {
    return {
      ...state,
      selectedSeatIds: unique,
      quote: null,
    };
  }
  return {
    ...state,
    selectedSeatIds: unique,
    quote: null,
    pendingOperationId: null,
    pendingConfirmationId: null,
    unresolvedCreateCommand: null,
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
 * Reuses the exact `(operationId, confirmationId, canonicalPayload)` across retries or unresolved lookup
 * recovery, never minting a replacement operation while an unresolved/PROCESSING operation exists.
 */
export function beginCreateOrderAttempt(
  state: BookingCoreSessionState,
  quote: CoreQuoteSummaryRef,
  options?: { admissionPolicyVersion?: number; seatIds?: readonly string[] }
): {
  nextState: BookingCoreSessionState;
  operationId: string;
  confirmationId: string;
  blockedByUnresolved: boolean;
} {
  if (isCreateCommandUnresolved(state.unresolvedCreateCommand)) {
    const existing = state.unresolvedCreateCommand!;
    return {
      nextState: state,
      operationId: existing.operationId,
      confirmationId: existing.confirmationId,
      blockedByUnresolved: true,
    };
  }

  if (
    isSameQuoteMaterial(state.quote, quote) &&
    state.pendingOperationId &&
    state.pendingConfirmationId
  ) {
    const existingPrepared: UnresolvedCreateCommandState =
      state.unresolvedCreateCommand ?? {
        operationType: 'CREATE_ORDER',
        operationId: state.pendingOperationId,
        confirmationId: state.pendingConfirmationId,
        subjectUserId: state.subjectUserId,
        sessionId: state.sessionId,
        showtimeId: state.showtimeId,
        quote,
        canonicalPayload: {
          quoteId: quote.quoteId,
          quoteVersion: quote.quoteVersion,
          canonicalDigest: quote.canonicalDigest,
          admissionPolicyVersion: options?.admissionPolicyVersion ?? 1,
          seatIds: [...(options?.seatIds ?? state.selectedSeatIds)],
        },
        lifecycle: 'PREPARED',
        lookupNotFoundCount: 0,
        lastErrorMessage: null,
        updatedAtMs: Date.now(),
      };
    return {
      nextState: {
        ...state,
        unresolvedCreateCommand: existingPrepared,
      },
      operationId: state.pendingOperationId,
      confirmationId: state.pendingConfirmationId,
      blockedByUnresolved: false,
    };
  }

  const operationId = generateClientUuidV7();
  const confirmationId = generateClientUuidV7();
  const prepared: UnresolvedCreateCommandState = {
    operationType: 'CREATE_ORDER',
    operationId,
    confirmationId,
    subjectUserId: state.subjectUserId,
    sessionId: state.sessionId,
    showtimeId: state.showtimeId,
    quote,
    canonicalPayload: {
      quoteId: quote.quoteId,
      quoteVersion: quote.quoteVersion,
      canonicalDigest: quote.canonicalDigest,
      admissionPolicyVersion: options?.admissionPolicyVersion ?? 1,
      seatIds: [...(options?.seatIds ?? state.selectedSeatIds)],
    },
    lifecycle: 'PREPARED',
    lookupNotFoundCount: 0,
    lastErrorMessage: null,
    updatedAtMs: Date.now(),
  };

  return {
    nextState: {
      ...state,
      quote,
      pendingOperationId: operationId,
      pendingConfirmationId: confirmationId,
      unresolvedCreateCommand: prepared,
    },
    operationId,
    confirmationId,
    blockedByUnresolved: false,
  };
}

export function markCreateCommandUnresolved(
  state: BookingCoreSessionState,
  lifecycle: 'UNRESOLVED' | 'PROCESSING' | 'RETRYABLE_SAME_OP',
  options?: { lookupNotFoundCount?: number; lastErrorMessage?: string | null }
): BookingCoreSessionState {
  const existing = state.unresolvedCreateCommand;
  if (!existing) return state;
  return {
    ...state,
    pendingOperationId: existing.operationId,
    pendingConfirmationId: existing.confirmationId,
    unresolvedCreateCommand: {
      ...existing,
      lifecycle,
      lookupNotFoundCount: options?.lookupNotFoundCount ?? existing.lookupNotFoundCount,
      lastErrorMessage:
        options?.lastErrorMessage !== undefined ? options.lastErrorMessage : existing.lastErrorMessage,
      updatedAtMs: Date.now(),
    },
  };
}

export function resolveCreateCommandDefinitive(
  state: BookingCoreSessionState,
  outcome: { kind: 'SUCCEEDED'; orderId: string } | { kind: 'REJECTED' }
): BookingCoreSessionState {
  return {
    ...state,
    pendingOperationId: null,
    pendingConfirmationId: null,
    unresolvedCreateCommand: null,
    lastOrderId: outcome.kind === 'SUCCEEDED' ? outcome.orderId : state.lastOrderId,
  };
}

export function rotateConfirmationForActiveQuote(
  state: BookingCoreSessionState,
  quote: CoreQuoteSummaryRef,
  options?: { admissionPolicyVersion?: number; seatIds?: readonly string[] }
): {
  nextState: BookingCoreSessionState;
  operationId: string;
  confirmationId: string;
  blockedByUnresolved: boolean;
} {
  if (isCreateCommandUnresolved(state.unresolvedCreateCommand)) {
    const existing = state.unresolvedCreateCommand!;
    return {
      nextState: state,
      operationId: existing.operationId,
      confirmationId: existing.confirmationId,
      blockedByUnresolved: true,
    };
  }

  const operationId = generateClientUuidV7();
  const confirmationId = generateClientUuidV7();
  const prepared: UnresolvedCreateCommandState = {
    operationType: 'CREATE_ORDER',
    operationId,
    confirmationId,
    subjectUserId: state.subjectUserId,
    sessionId: state.sessionId,
    showtimeId: state.showtimeId,
    quote,
    canonicalPayload: {
      quoteId: quote.quoteId,
      quoteVersion: quote.quoteVersion,
      canonicalDigest: quote.canonicalDigest,
      admissionPolicyVersion: options?.admissionPolicyVersion ?? 1,
      seatIds: [...(options?.seatIds ?? state.selectedSeatIds)],
    },
    lifecycle: 'PREPARED',
    lookupNotFoundCount: 0,
    lastErrorMessage: null,
    updatedAtMs: Date.now(),
  };

  return {
    nextState: {
      ...state,
      quote,
      pendingOperationId: operationId,
      pendingConfirmationId: confirmationId,
      unresolvedCreateCommand: prepared,
    },
    operationId,
    confirmationId,
    blockedByUnresolved: false,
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
    const unresolvedCreate =
      parsed.unresolvedCreateCommand &&
      typeof parsed.unresolvedCreateCommand === 'object' &&
      parsed.unresolvedCreateCommand.subjectUserId === scope.subjectUserId &&
      parsed.unresolvedCreateCommand.sessionId === scope.sessionId &&
      parsed.unresolvedCreateCommand.showtimeId === scope.showtimeId &&
      typeof parsed.unresolvedCreateCommand.operationId === 'string' &&
      typeof parsed.unresolvedCreateCommand.confirmationId === 'string'
        ? parsed.unresolvedCreateCommand
        : null;

    return {
      ...empty,
      selectedSeatIds: Array.isArray(parsed.selectedSeatIds)
        ? parsed.selectedSeatIds.filter((s): s is string => typeof s === 'string')
        : [],
      quote: parsed.quote ?? null,
      pendingOperationId:
        unresolvedCreate?.operationId ??
        (typeof parsed.pendingOperationId === 'string' ? parsed.pendingOperationId : null),
      pendingConfirmationId:
        unresolvedCreate?.confirmationId ??
        (typeof parsed.pendingConfirmationId === 'string' ? parsed.pendingConfirmationId : null),
      unresolvedCreateCommand: unresolvedCreate,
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

function buildScopedOpRefKey(scope: { subjectUserId: string; sessionId: string }): string {
  return `${SESSION_PREFIX}:op_ref:${scope.subjectUserId}:${scope.sessionId}`;
}

export function clearLegacyUnscopedOperationRef(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(`${SESSION_PREFIX}:last_op`);
  } catch {
    // Ignore
  }
}

export function recordPendingCreateOperationRef(
  operationType: 'CREATE_ORDER' | 'RELEASE_ORDER',
  operationId: string,
  orderId: string | null | undefined,
  scope: BookingOperationOwnerScope
): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  clearLegacyUnscopedOperationRef();
  if (!scope.subjectUserId || !scope.sessionId) return;
  try {
    window.sessionStorage.setItem(
      buildScopedOpRefKey({ subjectUserId: scope.subjectUserId, sessionId: scope.sessionId }),
      JSON.stringify({
        operationType,
        operationId,
        orderId: orderId ?? scope.orderId ?? null,
        showtimeId: scope.showtimeId ?? null,
        subjectUserId: scope.subjectUserId,
        sessionId: scope.sessionId,
        savedAt: Date.now(),
      })
    );
  } catch {
    // Ignore storage quota
  }
}

export function readLastBookingOperationRef(
  scope: BookingOperationOwnerScope
): {
  operationType: 'CREATE_ORDER' | 'RELEASE_ORDER';
  operationId: string;
  orderId: string | null;
  showtimeId: string | null;
} | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  clearLegacyUnscopedOperationRef();
  if (!scope.subjectUserId || !scope.sessionId) return null;
  try {
    const raw = window.sessionStorage.getItem(
      buildScopedOpRefKey({ subjectUserId: scope.subjectUserId, sessionId: scope.sessionId })
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      operationType?: 'CREATE_ORDER' | 'RELEASE_ORDER';
      operationId?: string;
      orderId?: string | null;
      showtimeId?: string | null;
      subjectUserId?: string;
      sessionId?: string;
    };
    if (
      parsed.subjectUserId !== scope.subjectUserId ||
      parsed.sessionId !== scope.sessionId
    ) {
      return null;
    }
    if (scope.orderId && parsed.orderId && parsed.orderId !== scope.orderId) {
      return null;
    }
    if (
      (parsed.operationType === 'CREATE_ORDER' || parsed.operationType === 'RELEASE_ORDER') &&
      typeof parsed.operationId === 'string'
    ) {
      return {
        operationType: parsed.operationType,
        operationId: parsed.operationId,
        orderId: parsed.orderId ?? null,
        showtimeId: parsed.showtimeId ?? null,
      };
    }
  } catch {
    // Ignore
  }
  return null;
}

function buildReleaseCommandKey(scope: {
  subjectUserId: string;
  sessionId: string;
  orderId: string;
}): string {
  return `${SESSION_PREFIX}:release_cmd:${scope.subjectUserId}:${scope.sessionId}:${scope.orderId}`;
}

export function loadPersistentReleaseCommand(scope: {
  subjectUserId: string | null;
  sessionId: string | null;
  orderId: string;
  baseRevision?: number;
  holdId?: string;
}): PersistentReleaseCommandState | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  if (!scope.subjectUserId || !scope.sessionId) return null;
  try {
    const raw = window.sessionStorage.getItem(
      buildReleaseCommandKey({
        subjectUserId: scope.subjectUserId,
        sessionId: scope.sessionId,
        orderId: scope.orderId,
      })
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistentReleaseCommandState>;
    if (
      parsed.subjectUserId !== scope.subjectUserId ||
      parsed.sessionId !== scope.sessionId ||
      parsed.orderId !== scope.orderId ||
      typeof parsed.operationId !== 'string'
    ) {
      return null;
    }
    if (scope.baseRevision !== undefined && parsed.baseRevision !== scope.baseRevision) {
      return null;
    }
    if (scope.holdId !== undefined && parsed.holdId !== scope.holdId) {
      return null;
    }
    return parsed as PersistentReleaseCommandState;
  } catch {
    return null;
  }
}

export function getOrCreatePersistentReleaseCommand(params: {
  subjectUserId: string;
  sessionId: string;
  orderId: string;
  baseRevision: number;
  holdId: string;
  reason?: 'USER_CANCELLED' | 'USER_ABANDONED_SHOWTIME';
}): PersistentReleaseCommandState {
  const existing = loadPersistentReleaseCommand({
    subjectUserId: params.subjectUserId,
    sessionId: params.sessionId,
    orderId: params.orderId,
    baseRevision: params.baseRevision,
    holdId: params.holdId,
  });
  if (
    existing &&
    (existing.lifecycle === 'PREPARED' ||
      existing.lifecycle === 'UNRESOLVED' ||
      existing.lifecycle === 'PROCESSING' ||
      existing.lifecycle === 'RETRYABLE_SAME_OP')
  ) {
    return existing;
  }
  const created: PersistentReleaseCommandState = {
    operationType: 'RELEASE_ORDER',
    operationId: generateClientUuidV7(),
    subjectUserId: params.subjectUserId,
    sessionId: params.sessionId,
    orderId: params.orderId,
    baseRevision: params.baseRevision,
    holdId: params.holdId,
    reason: params.reason ?? 'USER_CANCELLED',
    lifecycle: 'PREPARED',
    lookupNotFoundCount: 0,
    updatedAtMs: Date.now(),
  };
  savePersistentReleaseCommand(created);
  return created;
}

export function savePersistentReleaseCommand(cmd: PersistentReleaseCommandState): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      buildReleaseCommandKey({
        subjectUserId: cmd.subjectUserId,
        sessionId: cmd.sessionId,
        orderId: cmd.orderId,
      }),
      JSON.stringify({ ...cmd, updatedAtMs: Date.now() })
    );
  } catch {
    // Ignore storage quota
  }
}

export function clearPersistentReleaseCommand(scope: {
  subjectUserId: string | null;
  sessionId: string | null;
  orderId: string;
}): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  if (!scope.subjectUserId || !scope.sessionId) return;
  try {
    window.sessionStorage.removeItem(
      buildReleaseCommandKey({
        subjectUserId: scope.subjectUserId,
        sessionId: scope.sessionId,
        orderId: scope.orderId,
      })
    );
  } catch {
    // Ignore
  }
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
