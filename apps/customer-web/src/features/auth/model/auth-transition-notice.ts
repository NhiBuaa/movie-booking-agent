export type AuthTransitionNoticeKind = 'PASSWORD_CHANGED_CONFIRMED' | 'PASSWORD_CHANGE_UNCERTAIN';

export const AUTH_TRANSITION_NOTICE_STORAGE_KEY = 'cinora.auth.transitionNotice.v1';
export const AUTH_TRANSITION_NOTICE_TTL_MS = 60_000;

interface StoredAuthTransitionNotice {
  readonly kind: AuthTransitionNoticeKind;
  readonly expiresAtMs: number;
}

type StorageReaderWriter = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

let memoryFallbackNotice: StoredAuthTransitionNotice | null = null;

function resolveSessionStorage(override?: StorageReaderWriter | null): StorageReaderWriter | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isValidNoticeKind(val: unknown): val is AuthTransitionNoticeKind {
  return val === 'PASSWORD_CHANGED_CONFIRMED' || val === 'PASSWORD_CHANGE_UNCERTAIN';
}

/**
 * Publishes a non-sensitive, short-lived, single-use transition notice before navigating to `/auth/login`.
 * Stores zero passwords, tokens, emails, or user identifiers.
 */
export function publishAuthTransitionNotice(
  kind: AuthTransitionNoticeKind,
  storageOverride?: StorageReaderWriter | null,
  nowMs: number = Date.now()
): void {
  const payload: StoredAuthTransitionNotice = {
    kind,
    expiresAtMs: nowMs + AUTH_TRANSITION_NOTICE_TTL_MS,
  };
  memoryFallbackNotice = payload;

  const storage = resolveSessionStorage(storageOverride);
  if (!storage) return;
  try {
    storage.setItem(AUTH_TRANSITION_NOTICE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Restricted storage contexts still fall back safely to in-memory single-read state.
  }
}

/**
 * Atomically reads and removes any non-expired transition notice so refresh, back navigation,
 * or subsequent login attempts cannot replay a one-time notice.
 */
export function consumeAuthTransitionNotice(
  storageOverride?: StorageReaderWriter | null,
  nowMs: number = Date.now()
): AuthTransitionNoticeKind | null {
  const fallback = memoryFallbackNotice;
  memoryFallbackNotice = null;

  const storage = resolveSessionStorage(storageOverride);
  let parsed: StoredAuthTransitionNotice | null = null;

  if (storage) {
    try {
      const raw = storage.getItem(AUTH_TRANSITION_NOTICE_STORAGE_KEY);
      storage.removeItem(AUTH_TRANSITION_NOTICE_STORAGE_KEY);
      if (raw) {
        const candidate = JSON.parse(raw) as Partial<StoredAuthTransitionNotice> | null;
        if (
          candidate &&
          typeof candidate === 'object' &&
          isValidNoticeKind(candidate.kind) &&
          typeof candidate.expiresAtMs === 'number' &&
          Number.isFinite(candidate.expiresAtMs)
        ) {
          parsed = { kind: candidate.kind, expiresAtMs: candidate.expiresAtMs };
        }
      }
    } catch {
      parsed = null;
    }
  }

  const effective = parsed ?? fallback;
  if (!effective || effective.expiresAtMs <= nowMs) {
    return null;
  }
  return effective.kind;
}

export function clearAuthTransitionNotice(storageOverride?: StorageReaderWriter | null): void {
  memoryFallbackNotice = null;
  const storage = resolveSessionStorage(storageOverride);
  if (!storage) return;
  try {
    storage.removeItem(AUTH_TRANSITION_NOTICE_STORAGE_KEY);
  } catch {
    // Ignore restricted storage cleanup errors
  }
}
