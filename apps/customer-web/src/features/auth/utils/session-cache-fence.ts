import type { AuthSnapshot } from '@platform/contracts';
import { AUTH_LOCK_NAME, hasBrowserNavigatorLocks } from '../model/session-state.ts';

export const SESSION_CACHE_PARTITION_PREFIX = 'cinora.session_cache.v1:';
export const DEFERRED_RECOVERY_CLEAR_PREFIX = 'cinora.recovery.deferred_clear.v1:';

export interface ConfirmSendSessionAnchor {
  confirmSendAuthGen: number;
  confirmSendSubject: string | null;
  confirmSendSid: string | null;
}

export type SessionCacheStorageLike = {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export interface CacheApiPartitionAdapter {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

export interface ConfirmCacheFenceStoreAdapter {
  getState(): {
    generation: number;
    snapshot: AuthSnapshot | null;
  };
  runWithAuthLock<T>(fn: () => Promise<T>): Promise<T>;
  clearSessionIfMatches(expected: {
    generation: number;
    subjectId: string | null;
    sessionId: string | null;
  }): boolean;
  adoptSessionFromFence?(snapshot: AuthSnapshot): void;
}

export type WebConfirmCacheFenceOutcome =
  | {
      outcome: 'CLEANED_PARTITION';
      partitionPrefix: string;
      removedStorageKeys: number;
      removedCacheEntries: number;
    }
  | {
      outcome: 'NOOP_GUEST';
      reason: 'NO_AUTHENTICATED_SUBJECT';
    }
  | {
      outcome: 'NOOP_NOT_INVALIDATED';
      reason: 'SERVER_REPORTED_NOT_INVALIDATED';
    }
  | {
      outcome: 'PRESERVED_ACTIVE_SESSION';
      reason:
        | 'SESSION_CHANGED_DURING_CONFIRM'
        | 'DIFFERENT_ACCOUNT_B_ACTIVE'
        | 'NEW_SESSION_A_NEW_ACTIVE';
      activeSubject: string | null;
      activeSid: string | null;
      cleanedOrphanedPartition: string | null;
    }
  | {
      outcome: 'DEFERRED';
      reason: 'NO_WEB_LOCKS' | 'UNCOORDINATED_STORAGE';
      deferredAccountKey: string | null;
    };

export function buildSessionCachePartitionPrefix(subjectId: string, sessionId: string): string {
  return `${SESSION_CACHE_PARTITION_PREFIX}${subjectId}:${sessionId}:`;
}

export function buildDeferredRecoveryClearKey(subjectId: string): string {
  return `${DEFERRED_RECOVERY_CLEAR_PREFIX}${subjectId}`;
}

export function detectBrowserStorageCoordinated(storage: SessionCacheStorageLike | null | undefined): boolean {
  if (!storage) return false;
  if (typeof BroadcastChannel !== 'function') return false;
  try {
    const probeKey = '__cinora_storage_probe__';
    storage.setItem(probeKey, '1');
    storage.removeItem(probeKey);
    return true;
  } catch {
    return false;
  }
}

export function recordDeferredPartitionCleanup(
  storage: SessionCacheStorageLike | null | undefined,
  subjectId: string,
  sessionId: string | null
): string | null {
  if (!storage) return null;
  const deferredKey = buildDeferredRecoveryClearKey(subjectId);
  try {
    storage.setItem(
      deferredKey,
      JSON.stringify({
        subjectId,
        staleSid: sessionId,
        recordedAtIso: new Date().toISOString(),
      })
    );
    return deferredKey;
  } catch {
    return null;
  }
}

async function purgePartition(params: {
  storage: SessionCacheStorageLike | null;
  cacheApi: CacheApiPartitionAdapter | null;
  subjectId: string;
  sessionId: string;
}): Promise<{ partitionPrefix: string; removedStorageKeys: number; removedCacheEntries: number }> {
  const partitionPrefix = buildSessionCachePartitionPrefix(params.subjectId, params.sessionId);
  let removedStorageKeys = 0;

  if (params.storage) {
    const keysToRemove: string[] = [];
    for (let i = 0; i < params.storage.length; i += 1) {
      const k = params.storage.key(i);
      if (k && k.startsWith(partitionPrefix)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      params.storage.removeItem(k);
      removedStorageKeys += 1;
    }
    // Consume any prior account-level deferred marker matching this account once cleanly fenced
    try {
      params.storage.removeItem(buildDeferredRecoveryClearKey(params.subjectId));
    } catch {
      // Ignore storage removal errors
    }
  }

  let removedCacheEntries = 0;
  if (params.cacheApi) {
    const cachePrefix = `cinora-session-${params.subjectId}-${params.sessionId}-`;
    const names = await params.cacheApi.keys().catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(cachePrefix)) {
        const deleted = await params.cacheApi.delete(name).catch(() => false);
        if (deleted) removedCacheEntries += 1;
      }
    }
  }

  return {
    partitionPrefix,
    removedStorageKeys,
    removedCacheEntries,
  };
}

/**
 * Captures the `(authGen, subject, sid)` tuple right as Confirm leaves the client (R6).
 */
export function captureConfirmSendAnchor(store: {
  getState(): { generation: number; snapshot: AuthSnapshot | null };
}): ConfirmSendSessionAnchor {
  const s = store.getState();
  return {
    confirmSendAuthGen: s.generation,
    confirmSendSubject: s.snapshot?.user.id ?? null,
    confirmSendSid: s.snapshot?.session.id ?? null,
  };
}

/**
 * R6: Executes post-confirm cache & state fencing inside `AUTH_LOCK_NAME` (`cinora.auth.session.v1`):
 * - Degrades safely to account-level `DEFER` when Web Locks (`!hasNavigatorLocks`) or storage coordination is absent.
 * - Re-checks `(confirmSendAuthGen, confirmSendSubject, confirmSendSid)` BEFORE and DURING `[getSession(), cleanup)`.
 * - NEVER clears an active session B or fresh session `A_new`; cleans ONLY matching or strictly orphaned partitions.
 */
export async function executeWebConfirmCacheFence(params: {
  anchor: ConfirmSendSessionAnchor;
  confirmResult: { currentClientSessionInvalidated: boolean };
  store: ConfirmCacheFenceStoreAdapter;
  getSession: () => Promise<AuthSnapshot | null>;
  storage?: SessionCacheStorageLike | null;
  cacheApi?: CacheApiPartitionAdapter | null;
  hasNavigatorLocks?: boolean;
  isStorageCoordinated?: boolean;
}): Promise<WebConfirmCacheFenceOutcome> {
  const storage =
    params.storage !== undefined
      ? params.storage
      : typeof window !== 'undefined' && window.localStorage
        ? (window.localStorage as SessionCacheStorageLike)
        : null;
  const cacheApi =
    params.cacheApi !== undefined
      ? params.cacheApi
      : typeof caches !== 'undefined'
        ? (caches as unknown as CacheApiPartitionAdapter)
        : null;
  const hasLocks = params.hasNavigatorLocks ?? hasBrowserNavigatorLocks();
  const storageCoordinated =
    params.isStorageCoordinated ?? detectBrowserStorageCoordinated(storage);

  // R6: Missing Web Locks or uncoordinated storage MUST DEFER partition cleanup instead of risking unsynchronized teardown
  if (!hasLocks || !storageCoordinated) {
    const deferredAccountKey = params.anchor.confirmSendSubject
      ? recordDeferredPartitionCleanup(
          storage,
          params.anchor.confirmSendSubject,
          params.anchor.confirmSendSid
        )
      : null;
    return {
      outcome: 'DEFERRED',
      reason: !hasLocks ? 'NO_WEB_LOCKS' : 'UNCOORDINATED_STORAGE',
      deferredAccountKey,
    };
  }

  return params.store.runWithAuthLock(async (): Promise<WebConfirmCacheFenceOutcome> => {
    void AUTH_LOCK_NAME;
    const beforeCheck = params.store.getState();
    const beforeSubject = beforeCheck.snapshot?.user.id ?? null;
    const beforeSid = beforeCheck.snapshot?.session.id ?? null;

    // Case 1: Session already shifted in this tab/cross-tab while confirm was in flight
    if (
      beforeCheck.generation !== params.anchor.confirmSendAuthGen ||
      beforeSubject !== params.anchor.confirmSendSubject ||
      beforeSid !== params.anchor.confirmSendSid
    ) {
      let cleanedOrphanedPartition: string | null = null;
      if (
        params.anchor.confirmSendSubject &&
        params.anchor.confirmSendSid &&
        (params.anchor.confirmSendSubject !== beforeSubject ||
          params.anchor.confirmSendSid !== beforeSid)
      ) {
        const res = await purgePartition({
          storage,
          cacheApi,
          subjectId: params.anchor.confirmSendSubject,
          sessionId: params.anchor.confirmSendSid,
        });
        cleanedOrphanedPartition = res.partitionPrefix;
      }
      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason:
          beforeSubject !== params.anchor.confirmSendSubject && beforeSubject !== null
            ? 'DIFFERENT_ACCOUNT_B_ACTIVE'
            : beforeSubject === params.anchor.confirmSendSubject &&
                beforeSid !== params.anchor.confirmSendSid &&
                beforeSid !== null
              ? 'NEW_SESSION_A_NEW_ACTIVE'
              : 'SESSION_CHANGED_DURING_CONFIRM',
        activeSubject: beforeSubject,
        activeSid: beforeSid,
        cleanedOrphanedPartition,
      };
    }

    // Authoritative server check INSIDE AUTH_LOCK_NAME: guarantees atomic `[getSession(), cleanup)` window
    let liveSession: AuthSnapshot | null = null;
    let getSessionFailed = false;
    try {
      liveSession = await params.getSession();
    } catch {
      getSessionFailed = true;
    }

    // Re-check local anchor after awaiting getSession()
    const midCheck = params.store.getState();
    const midSubject = midCheck.snapshot?.user.id ?? null;
    const midSid = midCheck.snapshot?.session.id ?? null;
    if (
      midCheck.generation !== params.anchor.confirmSendAuthGen ||
      midSubject !== params.anchor.confirmSendSubject ||
      midSid !== params.anchor.confirmSendSid
    ) {
      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason: 'SESSION_CHANGED_DURING_CONFIRM',
        activeSubject: midSubject,
        activeSid: midSid,
        cleanedOrphanedPartition: null,
      };
    }

    // Guard B (different user) or A_new (re-authenticated with a fresh session id)
    if (!getSessionFailed && liveSession !== null) {
      const liveSubject = liveSession.user.id;
      const liveSid = liveSession.session.id;

      if (
        liveSubject !== params.anchor.confirmSendSubject ||
        liveSid !== params.anchor.confirmSendSid
      ) {
        let cleanedOrphanedPartition: string | null = null;
        if (params.anchor.confirmSendSubject && params.anchor.confirmSendSid) {
          const res = await purgePartition({
            storage,
            cacheApi,
            subjectId: params.anchor.confirmSendSubject,
            sessionId: params.anchor.confirmSendSid,
          });
          cleanedOrphanedPartition = res.partitionPrefix;
        }
        params.store.adoptSessionFromFence?.(liveSession);
        return {
          outcome: 'PRESERVED_ACTIVE_SESSION',
          reason:
            liveSubject !== params.anchor.confirmSendSubject
              ? 'DIFFERENT_ACCOUNT_B_ACTIVE'
              : 'NEW_SESSION_A_NEW_ACTIVE',
          activeSubject: liveSubject,
          activeSid: liveSid,
          cleanedOrphanedPartition,
        };
      }

      if (!params.confirmResult.currentClientSessionInvalidated) {
        return {
          outcome: 'NOOP_NOT_INVALIDATED',
          reason: 'SERVER_REPORTED_NOT_INVALIDATED',
        };
      }
    }

    // Guest confirm with no local session to clear
    if (!params.anchor.confirmSendSubject || !params.anchor.confirmSendSid) {
      return {
        outcome: 'NOOP_GUEST',
        reason: 'NO_AUTHENTICATED_SUBJECT',
      };
    }

    if (!params.confirmResult.currentClientSessionInvalidated && getSessionFailed) {
      return {
        outcome: 'NOOP_NOT_INVALIDATED',
        reason: 'SERVER_REPORTED_NOT_INVALIDATED',
      };
    }

    // Atomic partition purge + local store clear + cross-tab LOGGED_OUT signal
    const purged = await purgePartition({
      storage,
      cacheApi,
      subjectId: params.anchor.confirmSendSubject,
      sessionId: params.anchor.confirmSendSid,
    });

    params.store.clearSessionIfMatches({
      generation: params.anchor.confirmSendAuthGen,
      subjectId: params.anchor.confirmSendSubject,
      sessionId: params.anchor.confirmSendSid,
    });

    return {
      outcome: 'CLEANED_PARTITION',
      ...purged,
    };
  });
}
