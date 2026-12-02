import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  AccountStatus,
  AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
  AuthErrorCode,
  SessionMode,
  type AuthSnapshot,
  type CustomerProfileView,
} from '@platform/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthClientError, authClient } from '../src/lib/auth-client.ts';
import { profileClient } from '../src/lib/profile-client.ts';
import { AuthSessionProvider } from '../src/features/auth/components/AuthSessionProvider.tsx';
import { PENDING_LOGOUT_STORAGE_KEY } from '../src/features/auth/model/session-state.ts';
import { Header } from '../src/components/layout/Header.tsx';
import { ProfileView } from '../src/features/profile/components/ProfileView.tsx';
import { MyTicketsView } from '../src/features/tickets/components/MyTicketsView.tsx';
import { MembershipView } from '../src/features/profile/components/MembershipView.tsx';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => '/profile',
}));

const accountA: AuthSnapshot = {
  user: {
    id: '01955000-0000-7000-8000-000000000101',
    email: 'account.a@test.cinora.local',
    name: 'Khách Hàng Alpha',
    emailVerified: false,
    accountStatus: AccountStatus.ACTIVE,
  },
  session: {
    id: '01955000-0000-7000-8000-000000000201',
    mode: SessionMode.STANDARD,
    expiresAt: '2026-11-29T08:00:00.000Z',
    absoluteExpiresAt: '2026-11-29T19:00:00.000Z',
  },
};

const accountB: AuthSnapshot = {
  user: {
    id: '01955000-0000-7000-8000-000000000102',
    email: 'account.b@test.cinora.local',
    name: 'Khách Hàng Beta',
    emailVerified: true,
    accountStatus: AccountStatus.PENDING_CLOSURE,
  },
  session: {
    id: '01955000-0000-7000-8000-000000000202',
    mode: SessionMode.REMEMBERED,
    expiresAt: '2026-12-06T07:00:00.000Z',
    absoluteExpiresAt: '2026-12-29T07:00:00.000Z',
  },
};

function makeMockProfileResponse(snapshot: AuthSnapshot): CustomerProfileView {
  return {
    userId: snapshot.user.id,
    email: snapshot.user.email,
    emailVerified: snapshot.user.emailVerified,
    name: snapshot.user.name,
    phoneNumber: null,
    dateOfBirth: null,
    gender: null,
    accountStatus: snapshot.user.accountStatus,
    version: 1,
    passwordUpdatedAt: null,
    passwordCompromised: false,
    observedAt: '2026-12-01T10:00:00.000Z',
    emailChangeRevision: 1,
    session: {
      id: snapshot.session.id,
      mode: snapshot.session.mode,
      expiresAt: snapshot.session.expiresAt,
      absoluteExpiresAt: snapshot.session.absoluteExpiresAt,
    },
    pendingEmailChange: null,
  };
}

describe('T017 Minimum identity wiring & no-mock-leakage', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('Header shows Login CTA when unauthenticated and never exposes fake notification count', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(null);
    render(<Header />);

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Đăng nhập/i })).toHaveAttribute('href', '/auth/login');
    });
    expect(screen.queryByText('3 mới')).toBeNull();
    expect(screen.queryByText(/Nguyễn Minh An/i)).toBeNull();
  });

  it('Header displays real customer name when authenticated', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountA);
    render(<Header />);

    await waitFor(() => {
      expect(screen.getByText('Khách Hàng Alpha')).toBeInTheDocument();
    });
  });

  it('ProfileView blocks private UI when unauthenticated and surfaces 503 outage distinctly', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(null);
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByText(/Bạn chưa đăng nhập/i)).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /Đăng nhập/i })).toHaveAttribute(
      'href',
      '/auth/login?next=%2Fprofile'
    );
    expect(screen.queryByText(/Nguyễn Minh An/i)).toBeNull();
    expect(screen.queryByText(/CINORA-GOLD-88991/i)).toBeNull();
    expect(screen.queryByText(/1\.250/)).toBeNull();

    cleanup();
    vi.spyOn(authClient, 'getSession').mockRejectedValueOnce(
      new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Down', 503)
    );
    render(<ProfileView />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/tạm thời gián đoạn|không thể xác minh/i);
    expect(screen.queryByText(/Nguyễn Minh An/i)).toBeNull();
  });

  it('ProfileView shows authentic user identity for Account A and B without leaking mock points or stale user data', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountA);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeMockProfileResponse(accountA));
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Khách Hàng Alpha' })).toBeInTheDocument();
    });
    expect(screen.getAllByText(/account\.a@test\.cinora\.local/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/chưa xác minh/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Tiêu chuẩn \(STANDARD\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Nguyễn Minh An/i)).toBeNull();
    expect(screen.queryByText(/CINORA-GOLD-88991/i)).toBeNull();
    expect(screen.queryByText(/1\.250/)).toBeNull();

    cleanup();
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountB);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeMockProfileResponse(accountB));
    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Khách Hàng Beta' })).toBeInTheDocument();
    });
    expect(screen.getAllByText(/account\.b@test\.cinora\.local/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/PENDING_CLOSURE/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Ghi nhớ \(REMEMBERED\)/i)).toBeInTheDocument();
    expect(screen.queryByText('Khách Hàng Alpha')).toBeNull();
    expect(screen.queryByText(/account\.a@test\.cinora\.local/i)).toBeNull();
  });

  it('MyTicketsView and MembershipView gate unauthenticated visitors and do not fake fixture tickets/points as server account data', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(null);
    render(<MyTicketsView />);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Đăng nhập/i })).toHaveAttribute(
        'href',
        '/auth/login?next=%2Fmy-tickets'
      );
    });
    expect(screen.queryByText(/MB-2026-000128/i)).toBeNull();

    cleanup();
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountA);
    render(<MyTicketsView />);
    await waitFor(() => {
      expect(screen.getByText(/Chưa có vé nào/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/MB-2026-000128/i)).toBeNull();

    cleanup();
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountA);
    render(<MembershipView />);
    await waitFor(() => {
      expect(screen.getByText('Khách Hàng Alpha')).toBeInTheDocument();
    });
    expect(screen.getByText(/account\.a@test\.cinora\.local/i)).toBeInTheDocument();
    expect(screen.queryByText(/MINH AN/i)).toBeNull();
    expect(screen.queryByText(/CN88929904/i)).toBeNull();
    expect(screen.queryByText(/1\.250/)).toBeNull();
  });

  it('AuthSessionProvider + ProfileView locks private UI on LOGOUT_UNCONFIRMED and unlocks on retry success', async () => {
    window.localStorage.removeItem(PENDING_LOGOUT_STORAGE_KEY);
    let serverHasSession = true;
    vi.spyOn(authClient, 'getSession').mockImplementation(async () =>
      serverHasSession ? accountA : null
    );
    vi.spyOn(profileClient, 'getProfile').mockResolvedValue(makeMockProfileResponse(accountA));
    const logoutSpy = vi
      .spyOn(authClient, 'logoutCurrent')
      .mockRejectedValueOnce(
        new AuthClientError(AuthErrorCode.LOGOUT_UNCONFIRMED, 'Server busy', 503)
      )
      .mockImplementationOnce(async () => {
        serverHasSession = false;
        return { state: 'ENDED' };
      });

    render(
      <AuthSessionProvider>
        <ProfileView />
      </AuthSessionProvider>
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Khách Hàng Alpha' })).toBeInTheDocument();
    });

    screen.getByTestId('logout-current-btn').click();

    await waitFor(() => {
      expect(screen.getByTestId('retry-logout-btn')).toBeInTheDocument();
    });
    expect(screen.queryByRole('heading', { name: 'Khách Hàng Alpha' })).toBeNull();

    screen.getByTestId('retry-logout-btn').click();

    await waitFor(() => {
      expect(screen.getByText(/Bạn chưa đăng nhập/i)).toBeInTheDocument();
    });
    expect(logoutSpy).toHaveBeenCalledTimes(2);
    window.localStorage.removeItem(PENDING_LOGOUT_STORAGE_KEY);
  });

  it('ProfileView renders A-02 verification CTA for unverified account and sends code cleanly', async () => {
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountA);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeMockProfileResponse(accountA));
    const sendSpy = vi
      .spyOn(authClient, 'sendAuthenticatedVerification')
      .mockResolvedValueOnce({
        ok: true,
        data: {
          sent: true,
          alreadyVerified: false,
          message: AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
          cooldownSeconds: 60,
        },
      });

    render(<ProfileView />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /gửi mã xác minh/i })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /nhập mã otp xác minh/i })).toHaveAttribute(
      'href',
      '/auth/verify-email?returnTo=/profile'
    );

    await act(async () => {
      screen.getByRole('button', { name: /gửi mã xác minh/i }).click();
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith({ email: accountA.user.email }, expect.any(AbortSignal));
    expect(screen.getByRole('status')).toHaveTextContent(AUTHENTICATED_VERIFICATION_SENT_MESSAGE);

    cleanup();
    vi.spyOn(authClient, 'getSession').mockResolvedValueOnce(accountB);
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeMockProfileResponse(accountB));
    render(<ProfileView />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Khách Hàng Beta' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /gửi mã xác minh/i })).toBeNull();
  });
});
