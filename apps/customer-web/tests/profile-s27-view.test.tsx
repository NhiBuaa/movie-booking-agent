import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AccountStatus,
  ProfileErrorCode,
  SessionMode,
  type AuthSnapshot,
  type CustomerProfileView,
} from '@platform/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authClient } from '../src/lib/auth-client.ts';
import { ProfileClientError, profileClient } from '../src/lib/profile-client.ts';
import { ProfileView } from '../src/features/profile/components/ProfileView.tsx';
import { HelpCenterView } from '../src/features/help/components/HelpCenterView.tsx';
import { CINE_PREFERENCES_STORAGE_KEY } from '../src/features/profile/model/profile-types.ts';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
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
  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(CINE_PREFERENCES_STORAGE_KEY);
    vi.restoreAllMocks();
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
});
