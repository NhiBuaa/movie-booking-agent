import {
  AccountStatus,
  AuthErrorCode,
  LogoutState,
  SessionMode,
  type AuthSnapshot,
} from '@platform/contracts';
import { describe, expect, it, vi } from 'vitest';
import { AuthClientError } from '../src/lib/auth-client.ts';
import { createWebSessionStore, type AuthBroadcastEvent } from '../src/features/auth/model/session-state.ts';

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
      expiresAt: '2026-11-29T08:00:00.000Z',
      absoluteExpiresAt: '2026-11-29T19:00:00.000Z',
    },
  };
}

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createMockLockManager() {
  let queue: Promise<void> = Promise.resolve();
  const activeNames: string[] = [];
  let maxConcurrent = 0;
  let current = 0;

  return {
    get maxConcurrent() {
      return maxConcurrent;
    },
    get activeNames() {
      return [...activeNames];
    },
    request<T>(name: string, fn: () => Promise<T>): Promise<T> {
      activeNames.push(name);
      const next = queue.then(async () => {
        current += 1;
        maxConcurrent = Math.max(maxConcurrent, current);
        try {
          return await fn();
        } finally {
          current -= 1;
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

describe('T022 Web Auth session-state store, generation & lock safety', () => {
  it('discards delayed Account A response when Account B login supersedes generation', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapB = makeSnapshot('2', 'b');
    let resolveA!: (value: AuthSnapshot | null) => void;

    const getSession = vi.fn(
      () =>
        new Promise<AuthSnapshot | null>((resolve) => {
          resolveA = resolve;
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
      storage: createMemoryStorage(),
      lockManager: createMockLockManager(),
    });

    // Launch initial refresh for Account A (delayed on network)
    const refreshPromise = store.initialize();
    await vi.waitFor(() => expect(getSession).toHaveBeenCalledTimes(1));

    // Account B signs in immediately before Account A refresh resolves
    getSession.mockResolvedValueOnce(snapB);
    await store.signIn({ email: 'user2@test.cinora.local', password: 'secret', rememberMe: false });
    expect(store.getState().snapshot?.user.id).toBe(snapB.user.id);

    // Delayed Account A response resolves -> MUST be discarded by generation/epoch guard
    resolveA(snapA);
    await refreshPromise;
    expect(store.getState().status).toBe('authenticated');
    expect(store.getState().snapshot?.user.id).toBe(snapB.user.id);
    expect(store.getState().snapshot?.user.email).not.toBe(snapA.user.email);
  });

  it('locks private UI on 503 LOGOUT_UNCONFIRMED, survives reload via tokenless flag, and retries only logout', async () => {
    const snapA = makeSnapshot('1', 'a');
    const storage = createMemoryStorage();
    const lockManager = createMockLockManager();
    let serverSession: AuthSnapshot | null = snapA;
    const signInSpy = vi.fn(async () => snapA);
    const getSessionSpy = vi.fn(async () => serverSession);
    const logoutSpy = vi
      .fn<() => Promise<{ state: LogoutState }>>()
      .mockRejectedValueOnce(
        new AuthClientError(AuthErrorCode.LOGOUT_UNCONFIRMED, 'DB revoke timeout', 503)
      )
      .mockImplementationOnce(async () => {
        serverSession = null;
        return { state: LogoutState.ENDED };
      });

    const broadcasts: AuthBroadcastEvent[] = [];
    const store1 = createWebSessionStore({
      client: {
        getSession: getSessionSpy,
        signInEmail: signInSpy,
        logoutCurrent: logoutSpy,
        touchSession: vi.fn(),
      },
      storage,
      lockManager,
      onBroadcast: (ev) => broadcasts.push(ev),
    });

    await store1.initialize();
    expect(store1.getState().status).toBe('authenticated');

    await expect(store1.logoutCurrent()).rejects.toMatchObject({
      code: AuthErrorCode.LOGOUT_UNCONFIRMED,
    });
    expect(store1.getState().status).toBe('pending_logout');
    expect(store1.getState().pendingLogout).toBe(true);
    expect(store1.getState().snapshot).toBeNull();
    expect(broadcasts.at(-1)?.kind).toBe('PENDING_LOGOUT');
    // Broadcast and persisted marker contain zero PII/tokens
    expect(JSON.stringify(broadcasts)).not.toContain('user1@test.cinora.local');

    // Simulate full page reload reading the same storage: MUST NOT restore private snapshot!
    const storeReloaded = createWebSessionStore({
      client: {
        getSession: getSessionSpy,
        signInEmail: signInSpy,
        logoutCurrent: logoutSpy,
        touchSession: vi.fn(),
      },
      storage,
      lockManager,
    });
    await storeReloaded.initialize();
    expect(storeReloaded.getState().status).toBe('pending_logout');
    expect(storeReloaded.getState().pendingLogout).toBe(true);
    expect(storeReloaded.getState().snapshot).toBeNull();

    // Retry logout confirms ENDED and unlocks unauthenticated state without invoking signIn
    const res = await storeReloaded.retryLogout();
    expect(res.state).toBe(LogoutState.ENDED);
    expect(logoutSpy).toHaveBeenCalledTimes(2);
    expect(signInSpy).not.toHaveBeenCalled();
    expect(storeReloaded.getState().status).toBe('unauthenticated');
    expect(storeReloaded.getState().pendingLogout).toBe(false);
  });

  it('serializes overlapping mutations with Web Locks, detects cookie owner change, and distinguishes 503 outage', async () => {
    const snapA = makeSnapshot('1', 'a');
    const snapB = makeSnapshot('2', 'b');
    const lockManager = createMockLockManager();
    let releaseSlowLogout!: () => void;
    let callCount = 0;

    const getSessionSpy = vi.fn(async (): Promise<AuthSnapshot | null> => {
      callCount += 1;
      if (callCount === 1) {
        throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Identity down', 503);
      }
      if (callCount === 2) {
        // Post-logout authoritative check sees no active cookie session
        return null;
      }
      // Post-signIn authoritative check sees sibling tab overwrote cookie jar with Account B
      return snapB;
    });

    const logoutSpy = vi.fn(
      () =>
        new Promise<{ state: LogoutState }>((resolve) => {
          releaseSlowLogout = () => resolve({ state: LogoutState.ENDED });
        })
    );
    const signInSpy = vi.fn(async () => snapA);

    const store = createWebSessionStore({
      client: {
        getSession: getSessionSpy,
        signInEmail: signInSpy,
        logoutCurrent: logoutSpy,
        touchSession: vi.fn(),
      },
      storage: createMemoryStorage(),
      lockManager,
    });

    // Outage is explicit 'error', NEVER fake unauthenticated or clear anything silently
    await store.initialize();
    expect(store.getState().status).toBe('error');

    // Start slow logout AND overlapping signIn -> lockManager must serialize them strictly (maxConcurrent === 1)
    const pLogout = store.logoutCurrent();
    const pLogin = store.signIn({ email: 'user1@test.cinora.local', password: 'pw', rememberMe: false });
    await vi.waitFor(() => expect(logoutSpy).toHaveBeenCalledTimes(1));
    expect(signInSpy).not.toHaveBeenCalled();

    releaseSlowLogout();
    await pLogout;
    await pLogin;

    expect(lockManager.maxConcurrent).toBe(1);
    expect(lockManager.activeNames.every((n) => n === 'cinora.auth.session.v1')).toBe(true);
    // Because authoritative post-mutation cookie verification returned snapB, store adopts authoritative B
    expect(store.getState().snapshot?.user.id).toBe(snapB.user.id);
  });

  it('throttles foreground activity touch to at most once every 5 minutes and skips hidden tabs', async () => {
    let nowMs = Date.parse('2026-11-29T07:00:00.000Z');
    const snapA = makeSnapshot('1', 'a');
    const touchedSnap = makeSnapshot('1', 'a');
    touchedSnap.session.expiresAt = '2026-11-29T07:35:00.000Z';

    let visible = true;
    const touchSpy = vi.fn(async () => touchedSnap);

    const store = createWebSessionStore({
      client: {
        getSession: vi.fn(async () => snapA),
        signInEmail: vi.fn(),
        logoutCurrent: vi.fn(),
        touchSession: touchSpy,
      },
      storage: createMemoryStorage(),
      lockManager: createMockLockManager(),
      now: () => nowMs,
      isForegroundVisible: () => visible,
    });

    await store.initialize();
    await store.recordActivity();
    expect(touchSpy).toHaveBeenCalledTimes(1);

    // 2 minutes later -> throttled
    nowMs += 2 * 60 * 1000;
    await store.recordActivity();
    expect(touchSpy).toHaveBeenCalledTimes(1);

    // 4 more minutes later (6m total) while tab is hidden -> skipped
    nowMs += 4 * 60 * 1000;
    visible = false;
    await store.recordActivity();
    expect(touchSpy).toHaveBeenCalledTimes(1);

    // Foreground again -> executes touch
    visible = true;
    await store.recordActivity();
    expect(touchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails closed when strictWebLocks is required and Web Locks API is missing, and isolates cross-tab signals', async () => {
    const originalLocks = (navigator as unknown as { locks?: unknown }).locks;
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
    try {
      const store = createWebSessionStore({
        client: {
          getSession: vi.fn(async () => makeSnapshot('1', 'a')),
          signInEmail: vi.fn(),
          logoutCurrent: vi.fn(),
          touchSession: vi.fn(),
        },
        storage: createMemoryStorage(),
        strictWebLocks: true,
      });

      await expect(
        store.signIn({ email: 'user1@test.cinora.local', password: 'pw', rememberMe: false })
      ).rejects.toMatchObject({
        code: AuthErrorCode.AUTH_UNAVAILABLE,
      });

      const storeB = createWebSessionStore({
        client: {
          getSession: vi.fn(async () => null),
          signInEmail: vi.fn(),
          logoutCurrent: vi.fn(),
          touchSession: vi.fn(),
        },
        storage: createMemoryStorage(),
        lockManager: createMockLockManager(),
        tabId: 'tab-2',
      });
      storeB.handleExternalSignal({ kind: 'PENDING_LOGOUT', seq: 1, originTabId: 'tab-1' });
      expect(storeB.getState().status).toBe('pending_logout');
      expect(storeB.getState().snapshot).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'locks', { value: originalLocks, configurable: true });
    }
  });
});
