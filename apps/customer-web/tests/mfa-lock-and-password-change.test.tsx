import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AUTH_SHARED_COORD_STORAGE_KEY,
  AccountStatus,
  AuthErrorCode,
  LogoutState,
  ProfileErrorCode,
  SessionMode,
  type AuthSnapshot,
  type SignInMfaChallengeResponse,
} from '@platform/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthClientError, authClient } from '../src/lib/auth-client.ts';
import { ProfileClientError, profileClient } from '../src/lib/profile-client.ts';
import { AuthSessionProvider } from '../src/features/auth/components/AuthSessionProvider.tsx';
import { LoginView } from '../src/features/auth/components/LoginView.tsx';
import { ChangePasswordModal } from '../src/features/profile/components/ChangePasswordModal.tsx';
import {
  AUTH_LOCK_NAME,
  createWebSessionStore,
  type AuthBroadcastEvent,
} from '../src/features/auth/model/session-state.ts';

const replaceMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: replaceMock,
    refresh: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams('next=%2Fprofile'),
  usePathname: () => '/auth/login',
}));

function makeSnapshot(userIdSuffix: string, sessionIdSuffix: string): AuthSnapshot {
  return {
    user: {
      id: `01955000-0000-7000-8000-00000000050${userIdSuffix}`,
      email: `mfa${userIdSuffix}@test.cinora.local`,
      name: `User MFA ${userIdSuffix}`,
      emailVerified: true,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: `01955000-0000-7000-8000-00000000060${sessionIdSuffix}`,
      mode: SessionMode.STANDARD,
      expiresAt: '2026-12-02T08:00:00.000Z',
      absoluteExpiresAt: '2026-12-02T19:00:00.000Z',
    },
  };
}

function makeMfaChallenge(challengeId = '01955000-0000-7000-8000-000000000901'): SignInMfaChallengeResponse {
  return {
    status: 'MFA_REQUIRED',
    challengeId,
    challengeExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    recoveryTtlSeconds: 90,
    allowedMethods: ['TOTP', 'BACKUP_CODE'],
  };
}

function createSharedStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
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

function createSpyLockManager() {
  let queue: Promise<void> = Promise.resolve();
  let active = 0;
  const acquired: string[] = [];

  return {
    get isLocked() {
      return active > 0;
    },
    get acquired() {
      return [...acquired];
    },
    request<T>(name: string, fn: () => Promise<T>): Promise<T> {
      acquired.push(name);
      const next = queue.then(async () => {
        active += 1;
        try {
          return await fn();
        } finally {
          active -= 1;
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

describe('T022 Web MFA AUTH_LOCK_NAME Serialization, cinora.auth.coord.v1 & ChangePasswordModal (R1 / FR-016 / N8)', () => {
  beforeEach(() => {
    replaceMock.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('releases AUTH_LOCK_NAME while user inputs MFA code and detects sibling-tab login via cinora.auth.coord.v1 without BroadcastChannel', async () => {
    const sharedStorage = createSharedStorage();
    const lockManager = createSpyLockManager();
    const broadcasts: AuthBroadcastEvent[] = [];
    let currentTime = Date.parse('2026-12-01T10:00:00.000Z');
    const snapB = makeSnapshot('2', 'b');
    const challenge = makeMfaChallenge();

    const verifyMfaSpy = vi.fn(async () => makeSnapshot('1', 'a'));
    let activeCookieSession: AuthSnapshot | null = null;

    const storeTabA = createWebSessionStore({
      storage: sharedStorage,
      lockManager,
      now: () => currentTime,
      tabId: 'tab-a',
      onBroadcast: (ev) => broadcasts.push(ev),
      client: {
        getSession: async () => activeCookieSession,
        signInEmail: vi.fn(),
        signInIdentifierStep: async () => challenge,
        verifyMfa: verifyMfaSpy,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => activeCookieSession!,
      },
    });

    const storeTabB = createWebSessionStore({
      storage: sharedStorage,
      lockManager,
      now: () => currentTime,
      tabId: 'tab-b',
      client: {
        getSession: async () => snapB,
        signInEmail: async () => snapB,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => snapB,
      },
    });

    await storeTabA.initialize();
    const stepRes = await storeTabA.signInStep({
      identifier: 'mfa@test.cinora.local',
      password: 'Valid#Password2026',
      rememberMe: false,
    });
    expect(stepRes.kind).toBe('MFA_REQUIRED');
    // Crucial R1: AUTH_LOCK_NAME released immediately after step 1 & NO SIGNED_IN broadcast emitted!
    expect(lockManager.isLocked).toBe(false);
    expect(broadcasts).toEqual([]);
    expect(storeTabA.getState().status).toBe('mfa_required');

    // Sibling Tab B signs in BEFORE BroadcastChannel delivers anything to Tab A
    activeCookieSession = snapB;
    await storeTabB.signIn({ email: 'other@test.cinora.local', password: 'Other#Password2026', rememberMe: false });
    const coordAfterB = JSON.parse(sharedStorage.getItem(AUTH_SHARED_COORD_STORAGE_KEY)!);
    expect(coordAfterB.activeUserId).toBe(snapB.user.id);

    // Tab A calls verifyMfa -> evaluateWebMfaLockEntry sees coord shifted INSIDE AUTH_LOCK_NAME -> aborts BEFORE HTTP verifyMfa!
    await expect(
      storeTabA.verifyMfa({
        action: 'VERIFY',
        challengeId: challenge.challengeId,
        method: 'TOTP',
        code: '123456',
      })
    ).rejects.toThrow();
    expect(verifyMfaSpy).not.toHaveBeenCalled();
    expect(storeTabA.getState().status).toBe('authenticated');
    expect(storeTabA.getState().snapshot?.user.id).toBe(snapB.user.id);
    expect(lockManager.acquired.every((n) => n === AUTH_LOCK_NAME)).toBe(true);
  });

  it('reconciles uncertain VERIFY timeout via getSession() inside AUTH_LOCK_NAME and supports RECOVER_SESSION', async () => {
    const sharedStorage = createSharedStorage();
    const lockManager = createSpyLockManager();
    const challenge = makeMfaChallenge();
    const mfaSnap = makeSnapshot('1', 'mfa');
    let serverCommitted = false;

    const store = createWebSessionStore({
      storage: sharedStorage,
      lockManager,
      now: () => Date.parse('2026-12-01T10:00:00.000Z'),
      client: {
        getSession: async () => (serverCommitted ? mfaSnap : null),
        signInEmail: vi.fn(),
        signInIdentifierStep: async () => challenge,
        verifyMfa: async (req) => {
          if (req.action === 'VERIFY') {
            throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Timeout', 503);
          }
          serverCommitted = true;
          return mfaSnap;
        },
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => mfaSnap,
      },
    });

    await store.initialize();
    await store.signInStep({ identifier: 'mfa@test.cinora.local', password: 'Valid#Password2026', rememberMe: false });

    // Timeout when cookie was NOT committed -> transitions cleanly to RECOVERY_ELIGIBLE
    const timeoutOutcome = await store.verifyMfa({
      action: 'VERIFY',
      challengeId: challenge.challengeId,
      method: 'BACKUP_CODE',
      code: 'CINORA-9922-ABCD',
    });
    expect(timeoutOutcome).toEqual({ status: 'RECOVERY_ELIGIBLE', challengeId: challenge.challengeId });
    expect(store.getState().mfaRecoveryEligible).toBe(true);

    // Executing RECOVER_SESSION finishes authentication cleanly without re-entering code!
    const recoverOutcome = await store.verifyMfa({
      action: 'RECOVER_SESSION',
      challengeId: challenge.challengeId,
    });
    expect(recoverOutcome.status).toBe('AUTHENTICATED');
    if (recoverOutcome.status === 'AUTHENTICATED') {
      expect(recoverOutcome.snapshot.session.id).toBe(mfaSnap.session.id);
    }
  });

  it('fails closed 503 under strictWebLocks when Web Locks API is missing, and renders LoginView MFA + RECOVER_SESSION without early redirect', async () => {
    const strictStore = createWebSessionStore({
      storage: createSharedStorage(),
      strictWebLocks: true,
      lockManager: undefined,
    });
    await expect(
      strictStore.signInStep({ identifier: 'a@b.com', password: 'Password#2026_123', rememberMe: false })
    ).rejects.toMatchObject({ code: AuthErrorCode.AUTH_UNAVAILABLE, status: 503 });

    // LoginView UI MFA + RECOVER_SESSION 90s button test
    const challenge = makeMfaChallenge();
    const finalSnap = makeSnapshot('3', 'ui');
    vi.spyOn(authClient, 'getSession').mockResolvedValue(null);
    vi.spyOn(authClient, 'signInIdentifierStep').mockResolvedValueOnce(challenge);
    const verifySpy = vi
      .spyOn(authClient, 'verifyMfa')
      .mockRejectedValueOnce(new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Timeout', 503))
      .mockResolvedValueOnce(finalSnap);

    render(
      <AuthSessionProvider>
        <LoginView />
      </AuthSessionProvider>
    );

    fireEvent.change(screen.getByLabelText(/Email hoặc Số điện thoại/i), {
      target: { value: 'mfa-ui@test.cinora.local' },
    });
    fireEvent.change(screen.getByLabelText(/^Mật khẩu$/i), { target: { value: 'Secret#2026_Strong' } });
    fireEvent.click(screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }));

    // MFA step rendered, ZERO redirect before completion
    await waitFor(() => {
      expect(screen.getByTestId('login-mfa-step')).toBeInTheDocument();
    });
    expect(replaceMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Mã xác thực 6 số/i), { target: { value: '654321' } });
    fireEvent.click(screen.getByTestId('mfa-verify-submit-btn'));

    // Uncertain timeout surfaces 90s RECOVER_SESSION button
    const recoverBtn = await screen.findByTestId('mfa-recover-session-btn');
    fireEvent.click(recoverBtn);

    await waitFor(() => {
      expect(verifySpy).toHaveBeenCalledWith({
        action: 'RECOVER_SESSION',
        challengeId: challenge.challengeId,
      });
      expect(replaceMock).toHaveBeenCalledWith('/profile');
    });
  });

  it('ChangePasswordModal starts empty, returns focus on Escape, rejects N8/422, and handles FR-016 timeout via getSession() inside lock', async () => {
    const sharedStorage = createSharedStorage();
    const triggerRef = React.createRef<HTMLButtonElement>();
    const onSuccessRedirect = vi.fn();
    const onClose = vi.fn();

    const changePwdSpy = vi
      .spyOn(profileClient, 'changePassword')
      .mockRejectedValueOnce(
        new ProfileClientError({
          code: ProfileErrorCode.PASSWORD_UNCHANGED,
          message: 'Mật khẩu mới trùng với mật khẩu hiện tại (không có thay đổi).',
          status: 409,
        })
      )
      .mockRejectedValueOnce(
        new ProfileClientError({
          code: ProfileErrorCode.SERVICE_UNAVAILABLE,
          message: 'Request timeout',
          status: 503,
        })
      );

    let activeSnap: AuthSnapshot | null = makeSnapshot('4', 'pwd');
    const store = createWebSessionStore({
      storage: sharedStorage,
      lockManager: createSpyLockManager(),
      client: {
        getSession: async () => activeSnap,
        signInEmail: vi.fn(),
        changePassword: async (req) => {
          const res = await changePwdSpy(req);
          return res;
        },
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => activeSnap!,
      },
    });
    await store.initialize();

    const { rerender } = render(
      <div>
        <button ref={triggerRef} data-testid="trigger-btn">
          Mở đổi MK
        </button>
        <ChangePasswordModal
          isOpen={true}
          onClose={onClose}
          onSubmitChangePassword={(req) => store.changePassword(req)}
          onSuccessRedirect={onSuccessRedirect}
          returnFocusRef={triggerRef}
        />
      </div>
    );

    const currEl = screen.getByLabelText(/Mật khẩu hiện tại/i) as HTMLInputElement;
    const newEl = screen.getByLabelText(/^Mật khẩu mới/i) as HTMLInputElement;
    const confEl = screen.getByLabelText(/^Xác nhận mật khẩu mới/i) as HTMLInputElement;
    expect(currEl.value).toBe('');
    expect(newEl.value).toBe('');
    expect(confEl.value).toBe('');

    // NFKC unchanged legacy password triggers 409 PASSWORD_UNCHANGED cleanly (N8 did not falsely block locally!)
    fireEvent.change(currEl, { target: { value: 'ABCDEF' } });
    fireEvent.change(newEl, { target: { value: 'ＡＢＣＤＥＦ' } });
    fireEvent.change(confEl, { target: { value: 'ＡＢＣＤＥＦ' } });
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    expect(await screen.findByTestId('change-password-error')).toHaveTextContent(/không có thay đổi/i);

    // FR-016: Server actually completed rotation & revoked session despite 503 timeout response
    activeSnap = null;
    fireEvent.change(currEl, { target: { value: 'Old#Password2026_1' } });
    fireEvent.change(newEl, { target: { value: 'New#StrongPassword2026!' } });
    fireEvent.change(confEl, { target: { value: 'New#StrongPassword2026!' } });
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    await waitFor(() => {
      expect(onSuccessRedirect).toHaveBeenCalledTimes(1);
    });
    const coordAfterTimeout = JSON.parse(sharedStorage.getItem(AUTH_SHARED_COORD_STORAGE_KEY)!);
    expect(coordAfterTimeout.authEpoch).toBeGreaterThanOrEqual(1);
    expect(coordAfterTimeout.lastTransition).toBe('PASSWORD_CHANGED');

    // Escape closes modal and restores focus to trigger button
    rerender(
      <div>
        <button ref={triggerRef} data-testid="trigger-btn">
          Mở đổi MK
        </button>
        <ChangePasswordModal
          isOpen={true}
          onClose={onClose}
          onSubmitChangePassword={(req) => store.changePassword(req)}
          onSuccessRedirect={onSuccessRedirect}
          returnFocusRef={triggerRef}
        />
      </div>
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('trigger-btn'));
  });
});
