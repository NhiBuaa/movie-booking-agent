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
import {
  clearAuthTransitionNotice,
  consumeAuthTransitionNotice,
  publishAuthTransitionNotice,
} from '../src/features/auth/model/auth-transition-notice.ts';
import { ChangePasswordModal } from '../src/features/profile/components/ChangePasswordModal.tsx';
import {
  AUTH_LOCK_NAME,
  REAUTH_REQUIRED_STORAGE_KEY,
  clearAuthReauthLock,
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
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
    clearAuthReauthLock();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
    clearAuthReauthLock();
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
    expect(onSuccessRedirect).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'UNCERTAIN_TIMEOUT',
        changed: false,
        uncertainTimeout: true,
        sessionCheckStatus: 'REVOKED_OR_ABSENT',
      })
    );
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

  it('PR-30-R06: distinguishes confirmed 2xx vs uncertain timeout (getSession null or 503 unavailable) vs active session or 401/422 failure', async () => {
    // 1. Confirmed 2xx password change -> outcome: 'CONFIRMED', changed: true, local state cleared, AUTH_LOCK_NAME acquired
    const sharedConfirmed = createSharedStorage();
    const lockConfirmed = createSpyLockManager();
    const confirmedBroadcasts: AuthBroadcastEvent[] = [];
    const storeConfirmed = createWebSessionStore({
      storage: sharedConfirmed,
      lockManager: lockConfirmed,
      onBroadcast: (ev) => confirmedBroadcasts.push(ev),
      client: {
        getSession: async () => makeSnapshot('10', 'c10'),
        signInEmail: vi.fn(),
        changePassword: async () => ({
          changed: true,
          currentSessionRevoked: true,
          redirectTo: '/auth/login',
        }),
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => makeSnapshot('10', 'c10'),
      },
    });
    await storeConfirmed.initialize();
    const confirmedRes = await storeConfirmed.changePassword({
      currentPassword: 'Current#Password2026!',
      newPassword: 'Confirmed#Password2026!',
      confirmPassword: 'Confirmed#Password2026!',
    });
    expect(confirmedRes).toMatchObject({
      outcome: 'CONFIRMED',
      changed: true,
      uncertainTimeout: false,
    });
    expect(storeConfirmed.getState().status).toBe('unauthenticated');
    expect(storeConfirmed.getState().snapshot).toBeNull();
    expect(lockConfirmed.acquired).toContain(AUTH_LOCK_NAME);
    expect(confirmedBroadcasts.some((ev) => ev.kind === 'LOGGED_OUT')).toBe(true);

    // 2. Timeout + unavailable getSession() (503) -> does NOT claim confirmed success or PASSWORD_CHANGED, locks local data
    const sharedUnavail = createSharedStorage();
    const lockUnavail = createSpyLockManager();
    const unavailBroadcasts: AuthBroadcastEvent[] = [];
    const storeUnavail = createWebSessionStore({
      storage: sharedUnavail,
      lockManager: lockUnavail,
      onBroadcast: (ev) => unavailBroadcasts.push(ev),
      client: {
        getSession: vi
          .fn()
          .mockResolvedValueOnce(makeSnapshot('11', 'u11'))
          .mockRejectedValueOnce(new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Session down', 503)),
        signInEmail: vi.fn(),
        changePassword: async () => {
          throw new ProfileClientError({
            code: ProfileErrorCode.SERVICE_UNAVAILABLE,
            message: 'Gateway timeout',
            status: 503,
          });
        },
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => makeSnapshot('11', 'u11'),
      },
    });
    await storeUnavail.initialize();
    const unavailOutcome = await storeUnavail.changePassword({
      currentPassword: 'Current#Password2026!',
      newPassword: 'Uncertain#Password2026!',
      confirmPassword: 'Uncertain#Password2026!',
    });
    expect(unavailOutcome).toMatchObject({
      outcome: 'UNCERTAIN_TIMEOUT',
      changed: false,
      uncertainTimeout: true,
      sessionCheckStatus: 'UNAVAILABLE',
    });
    expect(storeUnavail.getState().status).toBe('error');
    expect(storeUnavail.getState().snapshot).toBeNull();
    expect(lockUnavail.acquired).toContain(AUTH_LOCK_NAME);
    expect(unavailBroadcasts.some((ev) => ev.kind === 'LOGGED_OUT')).toBe(true);
    const coordUnavail = JSON.parse(sharedUnavail.getItem(AUTH_SHARED_COORD_STORAGE_KEY)!);
    expect(coordUnavail.lastTransition).not.toBe('PASSWORD_CHANGED');
    expect(coordUnavail.activeUserId).toBeNull();

    // 3. Timeout + active session intact -> locks private session behind explicit reauth gate (cannot bypass via refresh),
    // clears modal secrets, never claims server revocation, never auto-retries, and unlocks only on explicit re-auth
    const sharedPresent = createSharedStorage();
    const onRedirectPresent = vi.fn();
    const onRedirectFail = vi.fn();
    const changePwdPresentSpy = vi.fn().mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Upstream timeout',
        status: 503,
      })
    );
    const presentSnap = makeSnapshot('12', 'p12');
    const storePresent = createWebSessionStore({
      storage: sharedPresent,
      lockManager: createSpyLockManager(),
      client: {
        getSession: async () => presentSnap,
        signInIdentifierStep: async () => presentSnap,
        signInEmail: async () => presentSnap,
        changePassword: changePwdPresentSpy,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => presentSnap,
      },
    });
    await storePresent.initialize();

    render(
      <ChangePasswordModal
        isOpen={true}
        onClose={vi.fn()}
        onSubmitChangePassword={(req) => storePresent.changePassword(req)}
        onSuccessRedirect={onRedirectPresent}
      />
    );
    const currInput = screen.getByLabelText(/Mật khẩu hiện tại/i) as HTMLInputElement;
    const newInput = screen.getByLabelText(/^Mật khẩu mới/i) as HTMLInputElement;
    const confInput = screen.getByLabelText(/^Xác nhận mật khẩu mới/i) as HTMLInputElement;

    fireEvent.change(currInput, { target: { value: 'OldSecret#2026_123' } });
    fireEvent.change(newInput, { target: { value: 'NewSecret#2026_123' } });
    fireEvent.change(confInput, { target: { value: 'NewSecret#2026_123' } });
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    expect(await screen.findByTestId('change-password-error')).toHaveTextContent(/hết thời gian chờ|mất kết nối/i);
    expect(currInput.value).toBe('');
    expect(newInput.value).toBe('');
    expect(confInput.value).toBe('');
    expect(onRedirectPresent).not.toHaveBeenCalled();
    expect(changePwdPresentSpy).toHaveBeenCalledTimes(1);

    // Local store state MUST be locked behind explicit reauth gate despite still-active server session
    expect(storePresent.getState().status).toBe('error');
    expect(storePresent.getState().snapshot).toBeNull();
    expect(storePresent.getState().reauthRequired).toBe(true);
    expect(sharedPresent.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBe('1');
    const coordPresent = JSON.parse(sharedPresent.getItem(AUTH_SHARED_COORD_STORAGE_KEY)!);
    expect(coordPresent.lastTransition).not.toBe('PASSWORD_CHANGED');
    expect(coordPresent.activeUserId).toBeNull();

    // Background refresh MUST NOT bypass reauth gate while ambiguous cookie persists
    const bypassed = await storePresent.refresh();
    expect(bypassed).toBeNull();
    expect(storePresent.getState().status).toBe('error');
    expect(storePresent.getState().snapshot).toBeNull();
    expect(storePresent.getState().reauthRequired).toBe(true);

    // Explicit re-authentication via A-03 clears reauth lock and unlocks cleanly without replaying password change
    await storePresent.signInStep({
      identifier: 'mfa12@test.cinora.local',
      password: 'NewSecret#2026_123',
      rememberMe: false,
    });
    expect(storePresent.getState().status).toBe('authenticated');
    expect(storePresent.getState().reauthRequired).toBe(false);
    expect(sharedPresent.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBeNull();
    expect(changePwdPresentSpy).toHaveBeenCalledTimes(1);

    // 4. Definitive pre-commit failure (e.g. invalid current password / 401) keeps session authenticated without lock or redirect
    cleanup();
    const sharedFail = createSharedStorage();
    const storeFail = createWebSessionStore({
      storage: sharedFail,
      lockManager: createSpyLockManager(),
      client: {
        getSession: async () => makeSnapshot('13', 'f13'),
        signInEmail: vi.fn(),
        changePassword: async () => {
          throw new ProfileClientError({
            code: ProfileErrorCode.REAUTH_RATE_LIMITED,
            message: 'Sai mật khẩu hiện tại.',
            status: 401,
          });
        },
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => makeSnapshot('13', 'f13'),
      },
    });
    await storeFail.initialize();

    render(
      <ChangePasswordModal
        isOpen={true}
        onClose={vi.fn()}
        onSubmitChangePassword={(req) => storeFail.changePassword(req)}
        onSuccessRedirect={onRedirectFail}
      />
    );
    fireEvent.change(screen.getByLabelText(/Mật khẩu hiện tại/i), { target: { value: 'WrongCurrent#2026' } });
    fireEvent.change(screen.getByLabelText(/^Mật khẩu mới/i), { target: { value: 'NewSecret#2026_123' } });
    fireEvent.change(screen.getByLabelText(/^Xác nhận mật khẩu mới/i), { target: { value: 'NewSecret#2026_123' } });
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    expect(await screen.findByTestId('change-password-error')).toBeInTheDocument();
    expect(onRedirectFail).not.toHaveBeenCalled();
    expect(storeFail.getState().status).toBe('authenticated');
    expect(storeFail.getState().reauthRequired).toBe(false);

    // 5. Transition notice helper is strictly single-use and ignores expired payloads
    publishAuthTransitionNotice('PASSWORD_CHANGED_CONFIRMED', undefined, 10_000);
    expect(consumeAuthTransitionNotice(undefined, 10_000 + 61_000)).toBeNull();
    publishAuthTransitionNotice('PASSWORD_CHANGE_UNCERTAIN', undefined, 10_000);
    expect(consumeAuthTransitionNotice(undefined, 10_500)).toBe('PASSWORD_CHANGE_UNCERTAIN');
    expect(consumeAuthTransitionNotice(undefined, 10_600)).toBeNull();
  });

  it('PR-30-R06 storage fallback: keeps reauth lock authoritative when writes throw, clears on explicit reauth, and preserves cross-tab unlock', async () => {
    // 1. Storage where reads succeed (returning null) while writes throw QuotaExceededError
    const readOnlyStore = new Map<string, string>();
    const writeFailingStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
      getItem: (k) => readOnlyStore.get(k) ?? null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('QuotaExceededError');
      },
    };

    const snap = makeSnapshot('14', 'wf14');
    const getSessionWriteFailSpy = vi.fn(async () => snap);
    const changePwdWriteFailSpy = vi.fn().mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Gateway timeout',
        status: 503,
      })
    );
    const touchWriteFailSpy = vi.fn(async () => snap);

    const storeWriteFail = createWebSessionStore({
      storage: writeFailingStorage,
      lockManager: createSpyLockManager(),
      client: {
        getSession: getSessionWriteFailSpy,
        signInIdentifierStep: async () => snap,
        signInEmail: async () => snap,
        changePassword: changePwdWriteFailSpy,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: touchWriteFailSpy,
      },
    });
    await storeWriteFail.initialize();
    expect(storeWriteFail.getState().status).toBe('authenticated');

    await expect(
      storeWriteFail.changePassword({
        currentPassword: 'OldSecret#2026_123',
        newPassword: 'NewSecret#2026_123',
        confirmPassword: 'NewSecret#2026_123',
      })
    ).rejects.toMatchObject({
      code: ProfileErrorCode.SERVICE_UNAVAILABLE,
    });

    // Lock persistence failed (getItem still returns null), yet in-memory fallback locks local session
    expect(writeFailingStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBeNull();
    expect(changePwdWriteFailSpy).toHaveBeenCalledTimes(1);
    expect(storeWriteFail.getState().status).toBe('error');
    expect(storeWriteFail.getState().snapshot).toBeNull();
    expect(storeWriteFail.getState().reauthRequired).toBe(true);

    // Refresh and activity tracking MUST NOT restore authenticated state despite getItem returning null
    const refreshed = await storeWriteFail.refresh();
    expect(refreshed).toBeNull();
    expect(storeWriteFail.getState().status).toBe('error');
    expect(storeWriteFail.getState().snapshot).toBeNull();
    expect(storeWriteFail.getState().reauthRequired).toBe(true);

    await storeWriteFail.recordActivity();
    expect(touchWriteFailSpy).not.toHaveBeenCalled();
    expect(storeWriteFail.getState().status).toBe('error');
    expect(storeWriteFail.getState().snapshot).toBeNull();
    expect(changePwdWriteFailSpy).toHaveBeenCalledTimes(1);

    // Explicit re-authentication clears in-memory fallback and stays unlocked on subsequent refresh
    await storeWriteFail.signInStep({
      identifier: 'mfa14@test.cinora.local',
      password: 'NewSecret#2026_123',
      rememberMe: false,
    });
    expect(storeWriteFail.getState().status).toBe('authenticated');
    expect(storeWriteFail.getState().snapshot?.user.id).toBe(snap.user.id);
    expect(storeWriteFail.getState().reauthRequired).toBe(false);

    const postReauthRefresh = await storeWriteFail.refresh();
    expect(postReauthRefresh?.user.id).toBe(snap.user.id);
    expect(storeWriteFail.getState().status).toBe('authenticated');
    expect(storeWriteFail.getState().reauthRequired).toBe(false);
    expect(changePwdWriteFailSpy).toHaveBeenCalledTimes(1);

    // 2. Normal shared storage: sibling tab explicit login MUST unlock locked Tab A (no stale memoryReauthLocked trap)
    const crossTabStorage = createSharedStorage();
    const initialSnap = makeSnapshot('15', 'ct15a');
    const reauthedSnap = makeSnapshot('15', 'ct15b');
    let activeCrossSnap: AuthSnapshot | null = initialSnap;

    const tabABroadcasts: AuthBroadcastEvent[] = [];
    const tabB = { current: null as ReturnType<typeof createWebSessionStore> | null };
    const tabA = createWebSessionStore({
      storage: crossTabStorage,
      lockManager: createSpyLockManager(),
      tabId: 'tab-a',
      onBroadcast: (ev) => {
        tabABroadcasts.push(ev);
        tabB.current?.handleExternalSignal(ev);
      },
      client: {
        getSession: async () => activeCrossSnap,
        signInEmail: async () => activeCrossSnap!,
        changePassword: vi.fn().mockRejectedValue(
          new ProfileClientError({
            code: ProfileErrorCode.SERVICE_UNAVAILABLE,
            message: 'Gateway timeout',
            status: 503,
          })
        ),
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => activeCrossSnap!,
      },
    });

    const storeTabB = createWebSessionStore({
      storage: crossTabStorage,
      lockManager: createSpyLockManager(),
      tabId: 'tab-b',
      onBroadcast: (ev) => tabA.handleExternalSignal(ev),
      client: {
        getSession: async () => activeCrossSnap,
        signInIdentifierStep: async () => {
          activeCrossSnap = reauthedSnap;
          return reauthedSnap;
        },
        signInEmail: async () => activeCrossSnap!,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => activeCrossSnap!,
      },
    });
    tabB.current = storeTabB;

    await tabA.initialize();
    await storeTabB.initialize();

    await expect(
      tabA.changePassword({
        currentPassword: 'OldSecret#2026_123',
        newPassword: 'NewSecret#2026_123',
        confirmPassword: 'NewSecret#2026_123',
      })
    ).rejects.toMatchObject({
      code: ProfileErrorCode.SERVICE_UNAVAILABLE,
    });

    expect(crossTabStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBe('1');
    expect(tabABroadcasts.some((ev) => ev.kind === 'LOGGED_OUT')).toBe(true);
    expect(tabA.getState().reauthRequired).toBe(true);

    // Sibling Tab B performs explicit login -> clears shared lock & unlocks Tab A cleanly
    await storeTabB.signInStep({
      identifier: 'mfa15@test.cinora.local',
      password: 'NewSecret#2026_123',
      rememberMe: false,
    });
    expect(crossTabStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBeNull();

    await waitFor(() => {
      expect(tabA.getState().status).toBe('authenticated');
    });
    expect(tabA.getState().reauthRequired).toBe(false);
    expect(tabA.getState().snapshot?.session.id).toBe(reauthedSnap.session.id);

    // Also verify refreshInternal directly adopts unlocked shared storage without BroadcastChannel delivery
    await expect(
      tabA.changePassword({
        currentPassword: 'OldSecret#2026_123',
        newPassword: 'NewSecret#2026_123',
        confirmPassword: 'NewSecret#2026_123',
      })
    ).rejects.toMatchObject({
      code: ProfileErrorCode.SERVICE_UNAVAILABLE,
    });
    expect(crossTabStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBe('1');
    expect(tabA.getState().reauthRequired).toBe(true);

    // Clear persisted lock via normal cross-tab re-login without firing handleExternalSignal on tabA
    const storeTabC = createWebSessionStore({
      storage: crossTabStorage,
      lockManager: createSpyLockManager(),
      tabId: 'tab-c',
      client: {
        getSession: async () => reauthedSnap,
        signInIdentifierStep: async () => reauthedSnap,
        signInEmail: async () => reauthedSnap,
        logoutCurrent: async () => ({ state: LogoutState.ENDED }),
        touchSession: async () => reauthedSnap,
      },
    });
    await storeTabC.signInStep({
      identifier: 'mfa15@test.cinora.local',
      password: 'NewSecret#2026_123',
      rememberMe: false,
    });
    expect(crossTabStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBeNull();

    const postCrossRefresh = await tabA.refresh();
    expect(postCrossRefresh?.session.id).toBe(reauthedSnap.session.id);
    expect(tabA.getState().status).toBe('authenticated');
    expect(tabA.getState().reauthRequired).toBe(false);
  });
});
