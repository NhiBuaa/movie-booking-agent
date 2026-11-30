import { AccountStatus, SessionMode, type AuthSnapshot } from '@platform/contracts';
import { describe, expect, it, vi } from 'vitest';
import { AUTH_LOCK_NAME, createWebSessionStore } from '../src/features/auth/model/session-state.ts';
import {
  buildDeferredRecoveryClearKey,
  buildSessionCachePartitionPrefix,
  captureConfirmSendAnchor,
  executeWebConfirmCacheFence,
  type SessionCacheStorageLike,
} from '../src/features/auth/utils/session-cache-fence.ts';

function makeSnapshot(userSuffix: string, sessionSuffix: string): AuthSnapshot {
  return {
    user: {
      id: `01955000-0000-7000-8000-00000000000${userSuffix}`,
      email: `user${userSuffix}@test.cinora.local`,
      name: `User ${userSuffix}`,
      emailVerified: true,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: `01955000-0000-7000-8000-00000000010${sessionSuffix}`,
      mode: SessionMode.STANDARD,
      expiresAt: '2026-11-30T20:00:00.000Z',
      absoluteExpiresAt: '2026-12-01T08:00:00.000Z',
    },
  };
}

function createInspectableStorage(initial: Record<string, string> = {}): SessionCacheStorageLike & {
  dump(): Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function createStrictMockLockManager() {
  let queue: Promise<void> = Promise.resolve();
  const acquiredNames: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  return {
    get acquiredNames() {
      return [...acquiredNames];
    },
    get maxConcurrent() {
      return maxConcurrent;
    },
    request<T>(name: string, fn: () => Promise<T>): Promise<T> {
      acquiredNames.push(name);
      const next = queue.then(async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          return await fn();
        } finally {
          inFlight -= 1;
        }
      });
      queue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}

describe('T040 — R6 Web Session & Partitioned Client Cache Fence', () => {
  it('cleans ONLY matching (subject, sid) partition under AUTH_LOCK_NAME while preserving other accounts', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapB = makeSnapshot('2', 'b');
    const prefixA = buildSessionCachePartitionPrefix(snapA.user.id, snapA.session.id);
    const prefixB = buildSessionCachePartitionPrefix(snapB.user.id, snapB.session.id);

    const storage = createInspectableStorage({
      [`${prefixA}profile`]: '{"name":"A"}',
      [`${prefixA}orders`]: '["ord-a"]',
      [`${prefixB}profile`]: '{"name":"B"}',
      'unrelated.theme': 'dark',
    });

    const lockManager = createStrictMockLockManager();
    const deletedCaches: string[] = [];
    const cacheApi = {
      keys: vi.fn(async () => [
        `cinora-session-${snapA.user.id}-${snapA.session.id}-api`,
        `cinora-session-${snapB.user.id}-${snapB.session.id}-api`,
      ]),
      delete: vi.fn(async (name: string) => {
        deletedCaches.push(name);
        return true;
      }),
    };

    const broadcasts: Array<{ kind: string }> = [];
    const store = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapA),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn(),
        touchSession: vi.fn(),
      },
      storage,
      lockManager,
      onBroadcast: (ev) => broadcasts.push(ev),
    });

    await store.initialize();
    const anchor = captureConfirmSendAnchor(store);

    const outcome = await executeWebConfirmCacheFence({
      anchor,
      confirmResult: { currentClientSessionInvalidated: true },
      store,
      // Confirm invalidated all server sessions of Account A -> getSession returns null
      getSession: vi.fn(async () => null),
      storage,
      cacheApi,
      hasNavigatorLocks: true,
      isStorageCoordinated: true,
    });

    expect(outcome.outcome).toBe('CLEANED_PARTITION');
    if (outcome.outcome === 'CLEANED_PARTITION') {
      expect(outcome.removedStorageKeys).toBe(2);
      expect(outcome.removedCacheEntries).toBe(1);
    }

    const dump = storage.dump();
    expect(dump[`${prefixA}profile`]).toBeUndefined();
    expect(dump[`${prefixA}orders`]).toBeUndefined();
    expect(dump[`${prefixB}profile`]).toBe('{"name":"B"}');
    expect(dump['unrelated.theme']).toBe('dark');

    expect(deletedCaches).toEqual([`cinora-session-${snapA.user.id}-${snapA.session.id}-api`]);
    expect(store.getState().status).toBe('unauthenticated');
    expect(store.getState().snapshot).toBeNull();
    expect(broadcasts.at(-1)?.kind).toBe('LOGGED_OUT');
    expect(lockManager.acquiredNames).toContain(AUTH_LOCK_NAME);
  });

  it('guards Account B switch AND fresh re-login A_new in [getSession(), cleanup) without wiping live session', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapANew = makeSnapshot('1', 'n');
    const snapB = makeSnapshot('2', 'b');
    const prefixA = buildSessionCachePartitionPrefix(snapA.user.id, snapA.session.id);
    const prefixANew = buildSessionCachePartitionPrefix(snapANew.user.id, snapANew.session.id);
    const prefixB = buildSessionCachePartitionPrefix(snapB.user.id, snapB.session.id);

    // Case 1: Account B signs in during [getSession(), cleanup) window -> B preserved!
    const storage1 = createInspectableStorage({
      [`${prefixA}profile`]: 'stale-A',
      [`${prefixB}profile`]: 'live-B',
    });
    const store1 = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapA),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn(),
        touchSession: vi.fn(),
      },
      storage: storage1,
      lockManager: createStrictMockLockManager(),
    });
    await store1.initialize();
    const anchorA1 = captureConfirmSendAnchor(store1);

    const outB = await executeWebConfirmCacheFence({
      anchor: anchorA1,
      confirmResult: { currentClientSessionInvalidated: true },
      store: store1,
      getSession: vi.fn(async () => snapB),
      storage: storage1,
      cacheApi: null,
      hasNavigatorLocks: true,
      isStorageCoordinated: true,
    });
    expect(outB.outcome).toBe('PRESERVED_ACTIVE_SESSION');
    if (outB.outcome === 'PRESERVED_ACTIVE_SESSION') {
      expect(outB.reason).toBe('DIFFERENT_ACCOUNT_B_ACTIVE');
    }
    expect(store1.getState().snapshot?.user.id).toBe(snapB.user.id);
    expect(storage1.dump()[`${prefixB}profile`]).toBe('live-B');
    expect(storage1.dump()[`${prefixA}profile`]).toBeUndefined();

    // Case 2: User re-authenticates as A_new before cleanup completes -> A_new preserved, old A purged!
    const storage2 = createInspectableStorage({
      [`${prefixA}profile`]: 'old-A-sid',
      [`${prefixANew}profile`]: 'fresh-A-new-sid',
    });
    const lockManager2 = createStrictMockLockManager();
    const store2 = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapA),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn(),
        touchSession: vi.fn(),
      },
      storage: storage2,
      lockManager: lockManager2,
    });
    await store2.initialize();
    const anchorA2 = captureConfirmSendAnchor(store2);

    const outANew = await executeWebConfirmCacheFence({
      anchor: anchorA2,
      confirmResult: { currentClientSessionInvalidated: true },
      store: store2,
      getSession: vi.fn(async () => snapANew),
      storage: storage2,
      cacheApi: null,
      hasNavigatorLocks: true,
      isStorageCoordinated: true,
    });

    expect(outANew.outcome).toBe('PRESERVED_ACTIVE_SESSION');
    if (outANew.outcome === 'PRESERVED_ACTIVE_SESSION') {
      expect(outANew.reason).toBe('NEW_SESSION_A_NEW_ACTIVE');
    }
    expect(store2.getState().snapshot?.session.id).toBe(snapANew.session.id);
    expect(storage2.dump()[`${prefixANew}profile`]).toBe('fresh-A-new-sid');
    expect(storage2.dump()[`${prefixA}profile`]).toBeUndefined();
  });

  it('DEFERs partition cleanup when !hasNavigatorLocks or storage is uncoordinated', async () => {
    const snapA = makeSnapshot('1', 'a');
    const prefixA = buildSessionCachePartitionPrefix(snapA.user.id, snapA.session.id);
    const storage = createInspectableStorage({
      [`${prefixA}profile`]: 'keep-until-coordinated',
    });

    const store = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapA),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn(),
        touchSession: vi.fn(),
      },
      storage,
      lockManager: createStrictMockLockManager(),
    });
    await store.initialize();
    const anchor = captureConfirmSendAnchor(store);

    const deferredNoLocks = await executeWebConfirmCacheFence({
      anchor,
      confirmResult: { currentClientSessionInvalidated: true },
      store,
      getSession: vi.fn(async () => null),
      storage,
      cacheApi: null,
      hasNavigatorLocks: false,
      isStorageCoordinated: true,
    });

    expect(deferredNoLocks).toMatchObject({
      outcome: 'DEFERRED',
      reason: 'NO_WEB_LOCKS',
      deferredAccountKey: buildDeferredRecoveryClearKey(snapA.user.id),
    });
    expect(storage.dump()[`${prefixA}profile`]).toBe('keep-until-coordinated');
    expect(storage.getItem(buildDeferredRecoveryClearKey(snapA.user.id))).toContain(snapA.session.id);

    const deferredUncoord = await executeWebConfirmCacheFence({
      anchor,
      confirmResult: { currentClientSessionInvalidated: true },
      store,
      getSession: vi.fn(async () => null),
      storage,
      cacheApi: null,
      hasNavigatorLocks: true,
      isStorageCoordinated: false,
    });

    expect(deferredUncoord).toMatchObject({
      outcome: 'DEFERRED',
      reason: 'UNCOORDINATED_STORAGE',
    });
  });

  it('re-checks generation & serializes concurrent login vs confirm fence under AUTH_LOCK_NAME', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapB = makeSnapshot('2', 'b');
    const prefixA = buildSessionCachePartitionPrefix(snapA.user.id, snapA.session.id);
    const prefixB = buildSessionCachePartitionPrefix(snapB.user.id, snapB.session.id);
    const storage = createInspectableStorage({
      [`${prefixA}cart`]: 'cart-a',
      [`${prefixB}cart`]: 'cart-b',
    });
    const lockManager = createStrictMockLockManager();
    let releaseGetSession!: (v: AuthSnapshot | null) => void;

    const getSession = vi.fn(
      () =>
        new Promise<AuthSnapshot | null>((resolve) => {
          releaseGetSession = resolve;
        })
    );
    const signInEmail = vi.fn(async () => snapB);

    const store = createWebSessionStore({
      client: {
        getSession,
        signInEmail,
        logoutCurrent: vi.fn(),
        touchSession: vi.fn(),
      },
      storage,
      lockManager,
    });

    // Establish initial session A
    getSession.mockResolvedValueOnce(snapA);
    await store.initialize();
    const anchorA = captureConfirmSendAnchor(store);

    // Start confirm fence (holds AUTH_LOCK_NAME while awaiting slow getSession call #2)
    const pFence = executeWebConfirmCacheFence({
      anchor: anchorA,
      confirmResult: { currentClientSessionInvalidated: true },
      store,
      getSession,
      storage,
      cacheApi: null,
      hasNavigatorLocks: true,
      isStorageCoordinated: true,
    });
    // Start concurrent B login immediately -> MUST wait behind AUTH_LOCK_NAME!
    const pLoginB = store.signIn({
      email: 'user2@test.cinora.local',
      password: 'PasswordB123456!',
      rememberMe: false,
    });

    await vi.waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(signInEmail).not.toHaveBeenCalled();

    // Queue authoritative post-signIn getSession response for B before releasing fence
    getSession.mockResolvedValueOnce(snapB);
    releaseGetSession(null);
    const fenceRes = await pFence;
    await pLoginB;

    expect(lockManager.maxConcurrent).toBe(1);
    expect(fenceRes.outcome).toBe('CLEANED_PARTITION');
    expect(store.getState().snapshot?.user.id).toBe(snapB.user.id);
    expect(storage.dump()[`${prefixB}cart`]).toBe('cart-b');
    expect(storage.dump()[`${prefixA}cart`]).toBeUndefined();
  });
});
