import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AccountStatus,
  ProfileErrorCode,
  SessionMode,
  type AuthSnapshot,
  type CustomerProfileView,
} from '@platform/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authClient } from '../src/lib/auth-client.ts';
import { ProfileClientError, profileClient } from '../src/lib/profile-client.ts';
import { AuthSessionProvider } from '../src/features/auth/components/AuthSessionProvider.tsx';
import {
  clearAuthTransitionNotice,
  consumeAuthTransitionNotice,
} from '../src/features/auth/model/auth-transition-notice.ts';
import { REAUTH_REQUIRED_STORAGE_KEY, clearAuthReauthLock } from '../src/features/auth/model/session-state.ts';
import { ProfileView } from '../src/features/profile/components/ProfileView.tsx';
import { HelpCenterView } from '../src/features/help/components/HelpCenterView.tsx';
import { CINE_PREFERENCES_STORAGE_KEY } from '../src/features/profile/model/profile-types.ts';

const replaceMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: replaceMock,
    refresh: vi.fn(),
  }),
  usePathname: () => '/profile',
}));

const activeSnapshot: AuthSnapshot = {
  user: {
    id: '01955000-0000-7000-8000-000000000301',
    email: 'customer.s27@test.cinora.local',
    name: 'Nguyễn Gia Huy',
    emailVerified: true,
    accountStatus: AccountStatus.ACTIVE,
  },
  session: {
    id: '01955000-0000-7000-8000-000000000401',
    mode: SessionMode.STANDARD,
    expiresAt: '2026-12-02T08:00:00.000Z',
    absoluteExpiresAt: '2026-12-02T19:00:00.000Z',
  },
};

function makeProfileResponse(overrides: Partial<CustomerProfileView> = {}): CustomerProfileView {
  return {
    userId: activeSnapshot.user.id,
    email: 'customer.s27@test.cinora.local',
    emailVerified: true,
    name: 'Nguyễn Gia Huy',
    phoneNumber: '+84908123456',
    dateOfBirth: '1998-05-14',
    gender: 'MALE',
    accountStatus: AccountStatus.ACTIVE,
    version: 2,
    passwordUpdatedAt: '2026-11-30T14:20:00.000Z',
    passwordCompromised: false,
    observedAt: '2026-12-01T10:00:00.000Z',
    emailChangeRevision: 1,
    session: {
      id: activeSnapshot.session.id,
      mode: SessionMode.STANDARD,
      expiresAt: activeSnapshot.session.expiresAt,
      absoluteExpiresAt: activeSnapshot.session.absoluteExpiresAt,
    },
    pendingEmailChange: null,
    ...overrides,
  };
}

describe('T016 Profile S27 View, FR-001 Fail-Closed, SP-05/06/M1/Q3, Help Q163', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
    clearAuthReauthLock();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(CINE_PREFERENCES_STORAGE_KEY);
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
    clearAuthReauthLock();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('FR-001 fail-closed: hides all private profile UI when GET /api/profile returns 401 or 503 even if session snapshot exists', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(activeSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.UNAUTHENTICATED,
        message: 'Phiên đăng nhập đã hết hiệu lực.',
        status: 401,
      })
    );
    render(<ProfileView />);

    const alert401 = await screen.findByRole('alert');
    expect(alert401).toHaveTextContent(/hết hiệu lực/i);
    expect(screen.queryByTestId('personal-info-form')).toBeNull();
    expect(screen.queryByText('Nguyễn Gia Huy')).toBeNull();
    expect(screen.queryByText(/customer\.s27@test\.cinora\.local/i)).toBeNull();

    cleanup();
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(activeSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Identity unreachable',
        status: 503,
      })
    );
    render(<ProfileView />);

    const alert503 = await screen.findByRole('alert');
    expect(alert503).toHaveTextContent(/gián đoạn/i);
    expect(screen.queryByTestId('personal-info-form')).toBeNull();
    expect(screen.queryByText('Nguyễn Gia Huy')).toBeNull();
  });

  it('renders S27 real identity, clean A-02 slot, zero 2FA/SMS/fake counters, exact shortcuts, and local CinePreferences', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(activeSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeProfileResponse({ passwordCompromised: true }));
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Nguyễn Gia Huy' })).toBeInTheDocument();
    });

    expect(screen.getByTestId('a02-verification-banner-slot')).toBeEmptyDOMElement();
    expect(screen.queryByText(/Xác thực hai lớp|2FA/i)).toBeNull();
    expect(screen.queryByText(/SMS/i)).toBeNull();
    expect(screen.queryByText(/5 phút trước \(V2\.4\)/i)).toBeNull();
    expect(screen.queryByText('3 mới')).toBeNull();
    expect(screen.getByTestId('password-compromised-warning')).toBeInTheDocument();

    expect(screen.getByRole('link', { name: /Hạng thành viên/i })).toHaveAttribute('href', '/membership');
    expect(screen.getByRole('link', { name: /Kho voucher & Ưu đãi/i })).toHaveAttribute('href', '/vouchers');
    expect(screen.getByRole('link', { name: /Trung tâm thông báo/i })).toHaveAttribute('href', '/notifications');
    expect(screen.getByRole('link', { name: /Hỗ trợ & FAQ/i })).toHaveAttribute('href', '/help');
    expect(screen.getByTestId('talk-to-buaa-cta')).toHaveAttribute('href', '/chat');

    fireEvent.click(screen.getByTestId('save-cine-prefs-btn'));
    expect(window.localStorage.getItem(CINE_PREFERENCES_STORAGE_KEY)).toBeTruthy();
  });

  it('shows conditional currentPassword only when phone changes, sends explicit null on M1 clear, and reconciles 409 conflict', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValue(activeSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeProfileResponse());
    const updateSpy = vi
      .spyOn(profileClient, 'updateProfile')
      .mockRejectedValueOnce(
        new ProfileClientError({
          code: ProfileErrorCode.PROFILE_CONFLICT,
          message: 'Hồ sơ đã thay đổi từ phiên khác.',
          status: 409,
          latestProfile: makeProfileResponse({ version: 5, name: 'Tên Từ Tab Khác' }),
        })
      )
      .mockResolvedValueOnce({
        profile: makeProfileResponse({
          version: 6,
          name: 'Tên Từ Tab Khác',
          phoneNumber: null,
        }),
        phoneNumberChanged: true,
      });

    render(<ProfileView />);
    await waitFor(() => {
      expect(screen.getByLabelText(/Họ và tên/i)).toBeInTheDocument();
    });

    // Normalized equivalent local format (0908123456 vs +84908123456) must NOT trigger reauth password field
    fireEvent.change(screen.getByLabelText(/Số điện thoại/i), { target: { value: '0908123456' } });
    expect(screen.queryByTestId('reauth-current-password-group')).toBeNull();

    // Editing name and hitting 409 conflict displays reconcile CTA
    fireEvent.change(screen.getByLabelText(/Họ và tên/i), { target: { value: 'Tên Cục Bộ' } });
    fireEvent.click(screen.getByTestId('save-personal-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('profile-conflict-banner')).toBeInTheDocument();
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('apply-latest-profile-btn'));
    await waitFor(() => {
      expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Tên Từ Tab Khác');
    });

    // Explicitly clearing phone shows currentPassword and submits phoneNumber: null + version: 5
    fireEvent.click(screen.getByTestId('clear-phone-btn'));
    const reauthInput = await screen.findByLabelText(/Mật khẩu hiện tại/i);
    fireEvent.change(reauthInput, { target: { value: 'ValidPassword#2026_Strong' } });
    fireEvent.click(screen.getByTestId('save-personal-btn'));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(2);
    });
    expect(updateSpy.mock.calls[1]?.[0]).toMatchObject({
      name: 'Tên Từ Tab Khác',
      phoneNumber: null,
      expectedVersion: 5,
      currentPassword: 'ValidPassword#2026_Strong',
    });
  });

  it('Q3=A enforces read-only inputs and hides mutation controls when PENDING_CLOSURE', async () => {
    const closingSnapshot: AuthSnapshot = {
      ...activeSnapshot,
      user: { ...activeSnapshot.user, accountStatus: AccountStatus.PENDING_CLOSURE },
    };
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(closingSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(
      makeProfileResponse({ accountStatus: AccountStatus.PENDING_CLOSURE })
    );
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByText(/Tài khoản đang chờ đóng \(PENDING_CLOSURE\)/i)).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Họ và tên/i)).toBeDisabled();
    expect(screen.queryByTestId('save-personal-btn')).toBeNull();
    expect(screen.queryByTestId('open-change-password-btn')).toBeNull();
    expect(screen.getByTestId('logout-current-btn')).toBeEnabled();
  });

  it('renders unauthenticated auth gate with valid /search link (no dead /movies link)', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(null);
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Bạn chưa đăng nhập/i })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /Đăng nhập/i })).toHaveAttribute('href', '/auth/login?next=%2Fprofile');
    expect(screen.getByRole('link', { name: /Khám phá lịch chiếu/i })).toHaveAttribute('href', '/search');
  });

  it('HelpCenterView exposes FR-012 Q163 FAQ guiding customer without OTP bypass or manual replacement', () => {
    render(<HelpCenterView />);
    const qBtn = screen.getByRole('button', { name: /Q163/i });
    fireEvent.click(qBtn);
    expect(screen.getByText(/tuyệt đối không bỏ qua xác minh OTP hộp thư cũ/i)).toBeInTheDocument();
    expect(screen.getByText(/khôi phục hộp thư qua nhà cung cấp email/i)).toBeInTheDocument();
    expect(screen.getByText(/không đổi tay email bằng mã QR, mã đơn hàng hay bằng chứng thanh toán/i)).toBeInTheDocument();
    expect(screen.queryByText(/1900 8899|khôi phục thủ công/i)).toBeNull();
  });

  it('preserves ChangePasswordModal typed inputs across visibilitychange tab refresh, scrolls to top on logout, and redirects with password-changed notice', async () => {
    replaceMock.mockReset();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const matchMediaOrig = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;

    try {
      let currentSessionActive = true;
      vi.spyOn(authClient, 'getSession').mockImplementation(async () =>
        currentSessionActive
          ? {
              user: { ...activeSnapshot.user },
              session: { ...activeSnapshot.session },
            }
          : null
      );
      vi.spyOn(authClient, 'touchSession').mockImplementation(async () => ({
        user: { ...activeSnapshot.user },
        session: { ...activeSnapshot.session },
      }));
      vi.spyOn(profileClient, 'getProfile').mockResolvedValue(makeProfileResponse());
      vi.spyOn(profileClient, 'updateProfile').mockResolvedValueOnce({
        profile: makeProfileResponse({ version: 3, name: 'Nguyễn Gia Huy Updated' }),
        phoneNumberChanged: false,
      });

      render(
        <AuthSessionProvider>
          <ProfileView />
        </AuthSessionProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('logout-current-btn')).toHaveTextContent('Đăng xuất');
      });

      // Verify updated shorter save toast text
      fireEvent.change(screen.getByLabelText(/Họ và tên/i), { target: { value: 'Nguyễn Gia Huy Updated' } });
      fireEvent.click(screen.getByTestId('save-personal-btn'));
      expect(await screen.findByTestId('profile-toast')).toHaveTextContent('Đã lưu thông tin hồ sơ.');

      // Open ChangePasswordModal and type draft passwords
      fireEvent.click(screen.getByTestId('open-change-password-btn'));
      const modal = await screen.findByTestId('change-password-modal');
      const curInput = modal.querySelector('#modal-current-password') as HTMLInputElement;
      const newInput = modal.querySelector('#modal-new-password') as HTMLInputElement;
      const confInput = modal.querySelector('#modal-confirm-password') as HTMLInputElement;
      fireEvent.change(curInput, { target: { value: 'OldPass#Strong2026!' } });
      fireEvent.change(newInput, { target: { value: 'NewDraft#Password2026!' } });
      fireEvent.change(confInput, { target: { value: 'NewDraft#Password2026!' } });

      // Simulate switching away and returning to browser tab (`visibilitychange` triggers `store.refresh()` with a new snapshot reference)
      await act(async () => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(screen.getByTestId('change-password-modal')).toBeInTheDocument();
      expect((document.querySelector('#modal-current-password') as HTMLInputElement).value).toBe('OldPass#Strong2026!');
      expect((document.querySelector('#modal-new-password') as HTMLInputElement).value).toBe('NewDraft#Password2026!');
      expect((document.querySelector('#modal-confirm-password') as HTMLInputElement).value).toBe(
        'NewDraft#Password2026!'
      );

      // Completing confirmed password change redirects cleanly to `/auth/login` with single-use CONFIRMED notice
      vi.spyOn(profileClient, 'changePassword').mockResolvedValueOnce({
        changed: true,
        currentSessionRevoked: true,
        redirectTo: '/auth/login',
      });
      currentSessionActive = false;
      fireEvent.click(screen.getByTestId('change-password-submit-btn'));

      await waitFor(() => {
        expect(replaceMock).toHaveBeenCalledWith('/auth/login');
      });
      expect(consumeAuthTransitionNotice()).toBe('PASSWORD_CHANGED_CONFIRMED');

      // Logging out from authenticated state scrolls smoothly back to top
      cleanup();
      scrollToSpy.mockClear();
      currentSessionActive = true;
      vi.spyOn(authClient, 'logoutCurrent').mockImplementationOnce(async () => {
        currentSessionActive = false;
        return { state: 'ENDED' };
      });
      render(
        <AuthSessionProvider>
          <ProfileView />
        </AuthSessionProvider>
      );
      await waitFor(() => {
        expect(screen.getByTestId('logout-current-btn')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId('logout-current-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('profile-unauthenticated')).toBeInTheDocument();
      });
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    } finally {
      window.matchMedia = matchMediaOrig;
      scrollToSpy.mockRestore();
    }
  });

  it('PR-30-R06 & PR-30-R07: publishes UNCERTAIN notice on timeout+null, refreshes clean profile from sibling tab without closing modal, preserves dirty form with conflict banner, and clears state on 401/account change', async () => {
    replaceMock.mockReset();

    let sessionSnap: AuthSnapshot | null = activeSnapshot;
    vi.spyOn(authClient, 'getSession').mockImplementation(async () =>
      sessionSnap
        ? {
            user: { ...sessionSnap.user },
            session: { ...sessionSnap.session },
          }
        : null
    );
    vi.spyOn(authClient, 'touchSession').mockImplementation(async () => ({
      user: { ...activeSnapshot.user },
      session: { ...activeSnapshot.session },
    }));

    const getProfileSpy = vi
      .spyOn(profileClient, 'getProfile')
      // 1. Initial load: v2
      .mockResolvedValueOnce(makeProfileResponse({ version: 2, name: 'Nguyễn Gia Huy' }))
      // 2. Background revalidation on refocus while clean: updated from sibling tab to v3
      .mockResolvedValueOnce(makeProfileResponse({ version: 3, name: 'Tên Mới Từ Tab Khác' }))
      // 3. Background revalidation on refocus while form is dirty: updated to v4
      .mockResolvedValueOnce(makeProfileResponse({ version: 4, name: 'Tên Server V4' }))
      // 4. Subsequent revalidation hits 401 UNAUTHENTICATED
      .mockRejectedValueOnce(
        new ProfileClientError({
          code: ProfileErrorCode.UNAUTHENTICATED,
          message: 'Phiên đã bị thu hồi.',
          status: 401,
        })
      );

    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );

    await waitFor(() => {
      expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Nguyễn Gia Huy');
    });

    // Open ChangePasswordModal & fill inputs before refocusing
    fireEvent.click(screen.getByTestId('open-change-password-btn'));
    const modal = await screen.findByTestId('change-password-modal');
    fireEvent.change(modal.querySelector('#modal-current-password') as HTMLInputElement, {
      target: { value: 'OldPass#Keep2026!' },
    });
    fireEvent.change(modal.querySelector('#modal-new-password') as HTMLInputElement, {
      target: { value: 'DraftNew#Keep2026!' },
    });

    // Trigger visibilitychange: form is clean -> revalidates to v3 while keeping modal & inputs intact!
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 25));
    });

    await waitFor(() => {
      expect(getProfileSpy).toHaveBeenCalledTimes(2);
      expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Tên Mới Từ Tab Khác');
    });
    expect(screen.getByTestId('change-password-modal')).toBeInTheDocument();
    expect((document.querySelector('#modal-current-password') as HTMLInputElement).value).toBe('OldPass#Keep2026!');
    expect((document.querySelector('#modal-new-password') as HTMLInputElement).value).toBe('DraftNew#Keep2026!');

    // Close modal with Escape & type dirty unsaved name
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.change(screen.getByLabelText(/Họ và tên/i), { target: { value: 'Đang Sửa Dở Cục Bộ' } });

    // Refocus when dirty & server moved to v4 -> dirty input preserved, conflict banner surfaced!
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 25));
    });

    await waitFor(() => {
      expect(getProfileSpy).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('profile-conflict-banner')).toHaveTextContent('v4');
    });
    expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Đang Sửa Dở Cục Bộ');

    // Refocus hits 401 -> clears all private profile data
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 25));
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
      expect(screen.queryByTestId('personal-info-form')).toBeNull();
    });

    // Test timeout+null password change from ProfileView -> navigates to `/auth/login` with UNCERTAIN notice (NOT CONFIRMED)
    cleanup();
    clearAuthTransitionNotice();
    sessionSnap = activeSnapshot;
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeProfileResponse({ version: 2 }));
    vi.spyOn(profileClient, 'changePassword').mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Timeout',
        status: 503,
      })
    );
    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('open-change-password-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('open-change-password-btn'));
    const m2 = await screen.findByTestId('change-password-modal');
    fireEvent.change(m2.querySelector('#modal-current-password') as HTMLInputElement, {
      target: { value: 'OldPass#Keep2026!' },
    });
    fireEvent.change(m2.querySelector('#modal-new-password') as HTMLInputElement, {
      target: { value: 'NewStrong#Pass2026!' },
    });
    fireEvent.change(m2.querySelector('#modal-confirm-password') as HTMLInputElement, {
      target: { value: 'NewStrong#Pass2026!' },
    });
    sessionSnap = null;
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/auth/login');
    });
    expect(consumeAuthTransitionNotice()).toBe('PASSWORD_CHANGE_UNCERTAIN');
  });

  it('PR-30-R06: locks ProfileView private data behind an unbypassable reauth gate on timeout + active session, prevents auto-retry, and recovers only after re-login', async () => {
    vi.spyOn(authClient, 'getSession').mockImplementation(async () => ({
      user: { ...activeSnapshot.user },
      session: { ...activeSnapshot.session },
    }));
    vi.spyOn(authClient, 'touchSession').mockResolvedValue(activeSnapshot);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValue(makeProfileResponse({ version: 2 }));
    const changePwdSpy = vi.spyOn(profileClient, 'changePassword').mockRejectedValueOnce(
      new ProfileClientError({
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: 'Timeout waiting for password rotation',
        status: 503,
      })
    );

    const view = render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('personal-info-form')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('open-change-password-btn'));
    const modal = await screen.findByTestId('change-password-modal');
    fireEvent.change(modal.querySelector('#modal-current-password') as HTMLInputElement, {
      target: { value: 'OldPass#Keep2026!' },
    });
    fireEvent.change(modal.querySelector('#modal-new-password') as HTMLInputElement, {
      target: { value: 'NewStrong#Pass2026!' },
    });
    fireEvent.change(modal.querySelector('#modal-confirm-password') as HTMLInputElement, {
      target: { value: 'NewStrong#Pass2026!' },
    });
    fireEvent.click(screen.getByTestId('change-password-submit-btn'));

    // ProfileView immediately locks private data behind reauth gate, hides form/modal, and NEVER claims server revocation
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-info-form')).toBeNull();
    expect(screen.queryByTestId('change-password-modal')).toBeNull();
    expect(screen.queryByText('Nguyễn Gia Huy')).toBeNull();
    expect(screen.queryByText(/customer\.s27@test\.cinora\.local/i)).toBeNull();
    expect(screen.queryByTestId('retry-profile-btn')).toBeNull();
    const reauthLink = screen.getByTestId('profile-reauth-login-link');
    expect(reauthLink).toHaveAttribute('href', '/auth/login?next=%2Fprofile');
    expect(screen.getByTestId('profile-error')).toHaveTextContent(/chưa xác nhận phiên cũ đã được thu hồi/i);
    expect(window.localStorage.getItem(REAUTH_REQUIRED_STORAGE_KEY)).toBe('1');
    expect(changePwdSpy).toHaveBeenCalledTimes(1);

    // Tab refocus (`visibilitychange`) while ambiguous cookie persists MUST NOT bypass reauth gate or auto-retry
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    expect(screen.queryByTestId('personal-info-form')).toBeNull();
    expect(changePwdSpy).toHaveBeenCalledTimes(1);

    // Reloading `/profile` while reauth lock persists MUST STILL keep private data locked
    view.unmount();
    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-info-form')).toBeNull();

    // Clicking reauth login CTA records UNCERTAIN notice (NEVER CONFIRMED)
    fireEvent.click(screen.getByTestId('profile-reauth-login-link'));
    expect(consumeAuthTransitionNotice()).toBe('PASSWORD_CHANGE_UNCERTAIN');
  });

  it('PR-30-R07: fails closed on background 503, network error, and invalid response contract without infinite loops, recovers on retry, and drops late responses from invalidated identities', async () => {
    vi.spyOn(authClient, 'getSession').mockImplementation(async () => ({
      user: { ...activeSnapshot.user },
      session: { ...activeSnapshot.session },
    }));
    vi.spyOn(authClient, 'touchSession').mockResolvedValue(activeSnapshot);

    const v2 = makeProfileResponse({ version: 2, name: 'Nguyễn Gia Huy' });
    let profileFetchMode: 'ok_v2' | 'http_503' | 'network_err' | 'invalid_contract' = 'ok_v2';
    let profileFetchCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/profile') {
          profileFetchCount += 1;
          if (profileFetchMode === 'http_503') {
            return new Response(
              JSON.stringify({ code: ProfileErrorCode.SERVICE_UNAVAILABLE, message: 'Identity temporarily down' }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (profileFetchMode === 'network_err') {
            throw new TypeError('Failed to fetch');
          }
          if (profileFetchMode === 'invalid_contract') {
            return new Response(JSON.stringify({ unexpected: 'shape' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify(v2), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      })
    );

    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('personal-info-form')).toBeInTheDocument();
    });
    expect(profileFetchCount).toBe(1);

    // 1. Background 503 -> hides all private profile UI immediately and stops (no infinite refresh loop)
    profileFetchMode = 'http_503';
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-info-form')).toBeNull();
    expect(screen.queryByText('Nguyễn Gia Huy')).toBeNull();
    expect(profileFetchCount).toBe(2);
    await new Promise((r) => setTimeout(r, 40));
    expect(profileFetchCount).toBe(2);

    // 2. Explicit retry succeeds -> recovers cleanly in a single authoritative fetch
    profileFetchMode = 'ok_v2';
    fireEvent.click(screen.getByTestId('retry-profile-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('personal-info-form')).toBeInTheDocument();
    });
    expect(profileFetchCount).toBe(3);

    // 3. Background network error -> fails closed
    profileFetchMode = 'network_err';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-info-form')).toBeNull();

    // Recover cleanly again
    profileFetchMode = 'ok_v2';
    fireEvent.click(screen.getByTestId('retry-profile-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('personal-info-form')).toBeInTheDocument();
    });

    // 4. Invalid response contract -> fails closed
    profileFetchMode = 'invalid_contract';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 30));
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('personal-info-form')).toBeNull();

    // 5. Late response from an invalidated identity CANNOT restore protected data
    cleanup();
    const userB: AuthSnapshot = {
      user: {
        ...activeSnapshot.user,
        id: '01955000-0000-7000-8000-000000000399',
        email: 'user.b@test.cinora.local',
        name: 'Khách Hàng B',
      },
      session: {
        ...activeSnapshot.session,
        id: '01955000-0000-7000-8000-000000000499',
      },
    };
    const delayedAResolver = Promise.withResolvers<CustomerProfileView>();
    vi.spyOn(profileClient, 'getProfile')
      .mockResolvedValueOnce(makeProfileResponse({ version: 2, name: 'Tài Khoản A Ban Đầu' }))
      .mockImplementationOnce(() => delayedAResolver.promise)
      .mockResolvedValueOnce(
        makeProfileResponse({
          userId: userB.user.id,
          email: userB.user.email,
          name: 'Khách Hàng B',
          version: 1,
          session: userB.session,
        })
      );

    let currentAuthSnap: AuthSnapshot | null = activeSnapshot;
    vi.spyOn(authClient, 'getSession').mockImplementation(async () =>
      currentAuthSnap
        ? { user: { ...currentAuthSnap.user }, session: { ...currentAuthSnap.session } }
        : null
    );

    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );

    await waitFor(() => {
      expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Tài Khoản A Ban Đầu');
    });

    // Start slow background revalidation for Account A
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 15));
    });

    // Switch active session to Account B BEFORE Account A's background response settles
    currentAuthSnap = userB;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 25));
    });

    await waitFor(() => {
      expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Khách Hàng B');
    });

    // Now resolve Account A's late response -> MUST be discarded and never overwrite Account B
    await act(async () => {
      delayedAResolver.resolve(makeProfileResponse({ version: 99, name: 'Dữ Liệu Muộn Tài Khoản A' }));
      await new Promise((r) => setTimeout(r, 25));
    });

    expect((screen.getByLabelText(/Họ và tên/i) as HTMLInputElement).value).toBe('Khách Hàng B');
    expect(screen.queryByText(/Dữ Liệu Muộn Tài Khoản A/i)).toBeNull();
    expect(screen.queryByText(/customer\.s27@test\.cinora\.local/i)).toBeNull();
  });
});
