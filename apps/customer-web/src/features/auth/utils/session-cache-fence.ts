import { AuthSnapshotSchema, type AuthSnapshot } from '@platform/contracts';
import {
  AUTH_LOCK_NAME,
  PENDING_LOGOUT_STORAGE_KEY,
  hasBrowserNavigatorLocks,
} from '../model/session-state.ts';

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
    pendingLogout?: boolean;
  };
  runWithAuthLock<T>(fn: () => Promise<T>): Promise<T>;
  clearSessionIfMatches(expected: {
    generation: number;
    subjectId: string | null;
    sessionId: string | null;
  }): boolean;
  lockUnverifiedSessionIfMatches?(expected: {
    generation: number;
    subjectId: string | null;
    sessionId: string | null;
  }): boolean;
  adoptSessionFromFence?(
    snapshot: AuthSnapshot,
    expected?: {
      generation: number;
      subjectId: string | null;
      sessionId: string | null;
    }
  ): boolean | void;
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
        | 'NEW_SESSION_A_NEW_ACTIVE'
        | 'OLD_SESSION_STILL_ACTIVE'
        | 'PENDING_LOGOUT_ACTIVE';
      activeSubject: string | null;
      activeSid: string | null;
      cleanedOrphanedPartition: string | null;
    }
  | {
      outcome: 'UNVERIFIED_PENDING_VERIFICATION';
      reason: 'GET_SESSION_INFRA_ERROR' | 'GET_SESSION_INVALID_CONTRACT';
      lockedOldSession: boolean;
      deferredAccountKey: string | null;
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
function readPendingLogoutMarker(storage: SessionCacheStorageLike | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(PENDING_LOGOUT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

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
  // Server reported the caller's session was NOT invalidated: strict no-op BEFORE any storage/store/get-session access
  if (!params.confirmResult.currentClientSessionInvalidated) {
    return {
      outcome: 'NOOP_NOT_INVALIDATED',
      reason: 'SERVER_REPORTED_NOT_INVALIDATED',
    };
  }

  // Only process an anchor that actually captured an authenticated (subject, sid) when Confirm left the client
  if (!params.anchor.confirmSendSubject || !params.anchor.confirmSendSid) {
    return {
      outcome: 'NOOP_GUEST',
      reason: 'NO_AUTHENTICATED_SUBJECT',
    };
  }

  const expectedSubject = params.anchor.confirmSendSubject;
  const expectedSid = params.anchor.confirmSendSid;
  const expectedGen = params.anchor.confirmSendAuthGen;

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

  // R6: Missing Web Locks or uncoordinated storage MUST DEFER or only touch strictly matched/confirmed old SID
  if (!hasLocks || !storageCoordinated) {
    const initial = params.store.getState();
    const initialSubject = initial.snapshot?.user.id ?? null;
    const initialSid = initial.snapshot?.session.id ?? null;
    const markerActive = Boolean(initial.pendingLogout) || readPendingLogoutMarker(storage);
    if (
      markerActive ||
      initial.generation !== expectedGen ||
      initialSubject !== expectedSubject ||
      initialSid !== expectedSid
    ) {
      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason: markerActive
          ? 'PENDING_LOGOUT_ACTIVE'
          : initialSubject !== expectedSubject && initialSubject !== null
            ? 'DIFFERENT_ACCOUNT_B_ACTIVE'
            : initialSubject === expectedSubject &&
                initialSid !== expectedSid &&
                initialSid !== null
              ? 'NEW_SESSION_A_NEW_ACTIVE'
              : 'SESSION_CHANGED_DURING_CONFIRM',
        activeSubject: initialSubject,
        activeSid: initialSid,
        cleanedOrphanedPartition: null,
      };
    }

    const deferredAccountKey = recordDeferredPartitionCleanup(
      storage,
      expectedSubject,
      expectedSid
    );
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
    const beforePending = Boolean(beforeCheck.pendingLogout) || readPendingLogoutMarker(storage);

    // Case 1: Session already shifted (including pending_logout) before lock acquired
    if (
      beforePending ||
      beforeCheck.generation !== expectedGen ||
      beforeSubject !== expectedSubject ||
      beforeSid !== expectedSid
    ) {
      let cleanedOrphanedPartition: string | null = null;
      if (
        !beforePending &&
        (expectedSubject !== beforeSubject || expectedSid !== beforeSid)
      ) {
        const res = await purgePartition({
          storage,
          cacheApi,
          subjectId: expectedSubject,
          sessionId: expectedSid,
        });
        cleanedOrphanedPartition = res.partitionPrefix;
      }
      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason: beforePending
          ? 'PENDING_LOGOUT_ACTIVE'
          : beforeSubject !== expectedSubject && beforeSubject !== null
            ? 'DIFFERENT_ACCOUNT_B_ACTIVE'
            : beforeSubject === expectedSubject &&
                beforeSid !== expectedSid &&
                beforeSid !== null
              ? 'NEW_SESSION_A_NEW_ACTIVE'
              : 'SESSION_CHANGED_DURING_CONFIRM',
        activeSubject: beforeSubject,
        activeSid: beforeSid,
        cleanedOrphanedPartition,
      };
    }

    // Authoritative server check INSIDE AUTH_LOCK_NAME: distinguish valid session, confirmed unauthenticated, and infra/contract error
    let checkStatus: 'VALID_SESSION' | 'CONFIRMED_UNAUTHENTICATED' | 'INFRA_ERROR' | 'INVALID_CONTRACT';
    let liveSession: AuthSnapshot | null = null;
    try {
      const rawSession = await params.getSession();
      if (rawSession === null) {
        checkStatus = 'CONFIRMED_UNAUTHENTICATED';
      } else {
        const parsed = AuthSnapshotSchema.safeParse(rawSession);
        if (parsed.success) {
          checkStatus = 'VALID_SESSION';
          liveSession = parsed.data;
        } else {
          checkStatus = 'INVALID_CONTRACT';
        }
      }
    } catch {
      checkStatus = 'INFRA_ERROR';
    }

    // Re-check local anchor + pending_logout AFTER awaiting getSession()
    const midCheck = params.store.getState();
    const midSubject = midCheck.snapshot?.user.id ?? null;
    const midSid = midCheck.snapshot?.session.id ?? null;
    const midPending = Boolean(midCheck.pendingLogout) || readPendingLogoutMarker(storage);
    if (
      midPending ||
      midCheck.generation !== expectedGen ||
      midSubject !== expectedSubject ||
      midSid !== expectedSid
    ) {
      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason: midPending ? 'PENDING_LOGOUT_ACTIVE' : 'SESSION_CHANGED_DURING_CONFIRM',
        activeSubject: midSubject,
        activeSid: midSid,
        cleanedOrphanedPartition: null,
      };
    }

    // Case 2: 503 / timeout / invalid contract -> keep pending verification, lock only matching old SID view, NEVER emit LOGGED_OUT
    if (checkStatus === 'INFRA_ERROR' || checkStatus === 'INVALID_CONTRACT') {
      const deferredAccountKey = recordDeferredPartitionCleanup(
        storage,
        expectedSubject,
        expectedSid
      );
      const lockedOldSession =
        params.store.lockUnverifiedSessionIfMatches?.({
          generation: expectedGen,
          subjectId: expectedSubject,
          sessionId: expectedSid,
        }) ?? false;
      return {
        outcome: 'UNVERIFIED_PENDING_VERIFICATION',
        reason:
          checkStatus === 'INFRA_ERROR'
            ? 'GET_SESSION_INFRA_ERROR'
            : 'GET_SESSION_INVALID_CONTRACT',
        lockedOldSession,
        deferredAccountKey,
      };
    }

    // Case 3: Server returned a valid AuthSnapshot
    if (checkStatus === 'VALID_SESSION' && liveSession !== null) {
      const liveSubject = liveSession.user.id;
      const liveSid = liveSession.session.id;

      if (liveSubject !== expectedSubject || liveSid !== expectedSid) {
        const res = await purgePartition({
          storage,
          cacheApi,
          subjectId: expectedSubject,
          sessionId: expectedSid,
        });
        params.store.adoptSessionFromFence?.(liveSession, {
          generation: expectedGen,
          subjectId: expectedSubject,
          sessionId: expectedSid,
        });
        return {
          outcome: 'PRESERVED_ACTIVE_SESSION',
          reason:
            liveSubject !== expectedSubject
              ? 'DIFFERENT_ACCOUNT_B_ACTIVE'
              : 'NEW_SESSION_A_NEW_ACTIVE',
          activeSubject: liveSubject,
          activeSid: liveSid,
          cleanedOrphanedPartition: res.partitionPrefix,
        };
      }

      return {
        outcome: 'PRESERVED_ACTIVE_SESSION',
        reason: 'OLD_SESSION_STILL_ACTIVE',
        activeSubject: liveSubject,
        activeSid: liveSid,
        cleanedOrphanedPartition: null,
      };
    }

    // Case 4: Confirmed unauthenticated (getSession returned valid null) -> purge ONLY matching (subA, sidA) & clear store -> LOGGED_OUT
    const purged = await purgePartition({
      storage,
      cacheApi,
      subjectId: expectedSubject,
      sessionId: expectedSid,
    });

    params.store.clearSessionIfMatches({
      generation: expectedGen,
      subjectId: expectedSubject,
      sessionId: expectedSid,
    });

    return {
      outcome: 'CLEANED_PARTITION',
      ...purged,
    };
  });
}
