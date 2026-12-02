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

  it('returns immediate no-op BEFORE accessing storage or getSession when currentClientSessionInvalidated=false (preserves B pending_logout)', async () => {
    const snapB = makeSnapshot('2', 'b');
    const prefixB = buildSessionCachePartitionPrefix(snapB.user.id, snapB.session.id);
    const baseStorage = createInspectableStorage({
      [`${prefixB}tickets`]: 'b-cached-tickets',
    });
    let storageReads = 0;
    let storageWrites = 0;
    const spiedStorage: SessionCacheStorageLike = {
      get length() {
        storageReads += 1;
        return baseStorage.length;
      },
      key(index: number) {
        storageReads += 1;
        return baseStorage.key(index);
      },
      getItem(key: string) {
        storageReads += 1;
        return baseStorage.getItem(key);
      },
      setItem(key: string, value: string) {
        storageWrites += 1;
        baseStorage.setItem(key, value);
      },
      removeItem(key: string) {
        storageWrites += 1;
        baseStorage.removeItem(key);
      },
    };

    const broadcasts: Array<{ kind: string }> = [];
    const store = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapB),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn().mockRejectedValue(new Error('503 logout down')),
        touchSession: vi.fn(),
      },
      storage: baseStorage,
      lockManager: createStrictMockLockManager(),
      onBroadcast: (ev) => broadcasts.push(ev),
    });

    await store.initialize();
    await expect(store.logoutCurrent()).rejects.toThrow();
    expect(store.getState().status).toBe('pending_logout');
    expect(store.getState().pendingLogout).toBe(true);
    expect(baseStorage.getItem('cinora.auth.pendingLogout.v1')).toBe('1');

    const anchorB = captureConfirmSendAnchor(store);
    const getSessionSpy = vi.fn(async () => null);
    const readsBefore = storageReads;
    const writesBefore = storageWrites;
    const broadcastsBefore = broadcasts.length;

    const outcome = await executeWebConfirmCacheFence({
      anchor: anchorB,
      confirmResult: { currentClientSessionInvalidated: false },
      store,
      getSession: getSessionSpy,
      storage: spiedStorage,
      cacheApi: null,
      hasNavigatorLocks: false,
      isStorageCoordinated: false,
    });

    expect(outcome).toEqual({
      outcome: 'NOOP_NOT_INVALIDATED',
      reason: 'SERVER_REPORTED_NOT_INVALIDATED',
    });
    expect(getSessionSpy).not.toHaveBeenCalled();
    expect(storageReads).toBe(readsBefore);
    expect(storageWrites).toBe(writesBefore);
    expect(broadcasts.length).toBe(broadcastsBefore);
    expect(store.getState().status).toBe('pending_logout');
    expect(store.getState().pendingLogout).toBe(true);
    expect(baseStorage.getItem('cinora.auth.pendingLogout.v1')).toBe('1');
    expect(baseStorage.dump()[`${prefixB}tickets`]).toBe('b-cached-tickets');
  });

  it('preserves B pending_logout (valid cookie & expired cookie) even when currentClientSessionInvalidated=true and blocks adoptSessionFromFence', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapB = makeSnapshot('2', 'b');
    const prefixB = buildSessionCachePartitionPrefix(snapB.user.id, snapB.session.id);

    // 1. B has valid cookie on server + pending_logout marker in browser
    const storage1 = createInspectableStorage({
      [`${prefixB}seat`]: 'hold-b',
      'cinora.auth.pendingLogout.v1': '1',
    });
    const broadcasts1: Array<{ kind: string }> = [];
    const store1 = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapB),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn().mockRejectedValue(new Error('503 logout')),
        touchSession: vi.fn(),
      },
      storage: storage1,
      lockManager: createStrictMockLockManager(),
      onBroadcast: (ev) => broadcasts1.push(ev),
    });
    await store1.initialize(); // enters pending_logout because marker=1

    expect(store1.getState().status).toBe('pending_logout');
    expect(store1.adoptSessionFromFence(snapB)).toBe(false);
    expect(store1.getState().status).toBe('pending_logout');
    expect(storage1.getItem('cinora.auth.pendingLogout.v1')).toBe('1');

    const anchorStaleA = {
      confirmSendAuthGen: 1,
      confirmSendSubject: snapA.user.id,
      confirmSendSid: snapA.session.id,
    };
    const out1 = await executeWebConfirmCacheFence({
      anchor: anchorStaleA,
      confirmResult: { currentClientSessionInvalidated: true },
      store: store1,
      getSession: vi.fn(async () => snapB),
      storage: storage1,
      cacheApi: null,
      hasNavigatorLocks: true,
      isStorageCoordinated: true,
    });
    expect(out1.outcome).toBe('PRESERVED_ACTIVE_SESSION');
    expect(store1.getState().status).toBe('pending_logout');
    expect(store1.getState().pendingLogout).toBe(true);
    expect(storage1.getItem('cinora.auth.pendingLogout.v1')).toBe('1');
    expect(storage1.dump()[`${prefixB}seat`]).toBe('hold-b');
    expect(broadcasts1.filter((b) => b.kind === 'LOGGED_OUT')).toHaveLength(0);

    // 2. B has EXPIRED cookie (getSession -> null) & active pending_logout -> STILL untouched!
    const out2 = await executeWebConfirmCacheFence({
      anchor: anchorStaleA,
      confirmResult: { currentClientSessionInvalidated: true },
      store: store1,
      getSession: vi.fn(async () => null),
      storage: storage1,
      cacheApi: null,
      hasNavigatorLocks: false,
      isStorageCoordinated: false,
    });
    expect(out2.outcome).toBe('PRESERVED_ACTIVE_SESSION');
    expect(store1.getState().status).toBe('pending_logout');
    expect(storage1.getItem('cinora.auth.pendingLogout.v1')).toBe('1');
  });

  it('distinguishes 503/timeout/invalid contract getSession errors: locks only matching old SID view, keeps pending verification, never emits LOGGED_OUT', async () => {
    const snapA = makeSnapshot('1', 'a');
    const prefixA = buildSessionCachePartitionPrefix(snapA.user.id, snapA.session.id);

    for (const badGetSession of [
      () => Promise.reject(new Error('503 Service Unavailable')),
      () => Promise.reject(new DOMException('Aborted', 'AbortError')),
      async () => ({ bogus: true }) as unknown as AuthSnapshot | null,
    ]) {
      const storage = createInspectableStorage({
        [`${prefixA}orders`]: 'orders-a',
      });
      const broadcasts: Array<{ kind: string }> = [];
      const store = createWebSessionStore({
        client: {
          getSession: vi.fn(async () => snapA),
          signInEmail: vi.fn(),
          logoutCurrent: vi.fn(),
          touchSession: vi.fn(),
        },
        storage,
        lockManager: createStrictMockLockManager(),
        onBroadcast: (ev) => broadcasts.push(ev),
      });
      await store.initialize();
      const anchorA = captureConfirmSendAnchor(store);

      const outcome = await executeWebConfirmCacheFence({
        anchor: anchorA,
        confirmResult: { currentClientSessionInvalidated: true },
        store,
        getSession: badGetSession,
        storage,
        cacheApi: null,
        hasNavigatorLocks: true,
        isStorageCoordinated: true,
      });

      expect(outcome.outcome).toBe('UNVERIFIED_PENDING_VERIFICATION');
      if (outcome.outcome === 'UNVERIFIED_PENDING_VERIFICATION') {
        expect(outcome.lockedOldSession).toBe(true);
      }
      expect(store.getState().status).toBe('error');
      expect(store.getState().snapshot).toBeNull();
      expect(store.getState().pendingLogout).toBe(false);
      expect(broadcasts.filter((b) => b.kind === 'LOGGED_OUT')).toHaveLength(0);
      expect(storage.getItem(buildDeferredRecoveryClearKey(snapA.user.id))).toContain(
        snapA.session.id
      );
    }
  });
});
