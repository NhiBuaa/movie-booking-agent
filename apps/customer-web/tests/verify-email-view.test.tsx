import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountStatus,
  AuthErrorCode,
  LogoutState,
  SessionMode,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
  VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_USER_MISMATCH_MESSAGE,
  type AuthSnapshot,
  type CustomerProfileView,
  type DiscoveryCinemaDetailDto,
  type PublicShowtimeSnippet,
  type SeatMapDto,
  type SeatStateDto,
} from '@platform/contracts';
import { AuthSessionContext, type AuthSessionState } from '../src/features/auth/model/session-context.ts';
import { profileClient } from '../src/lib/profile-client.ts';
import { VerifyEmailView } from '../src/features/auth/components/VerifyEmailView.tsx';
import { ProfileView } from '../src/features/profile/components/ProfileView.tsx';
import { SeatSelectionView } from '../src/features/booking/components/SeatSelectionView.tsx';
import BookingSeatsPage from '../src/app/(cinema)/booking/[movieId]/seats/page.tsx';
import ShowtimeSeatsPage from '../src/app/(cinema)/showtimes/[showtimeId]/seats/page.tsx';
import CinemaDetailPage from '../src/app/(cinema)/cinemas/[cinemaId]/page.tsx';
import { GET as getLiveSeatMap } from '../src/app/api/seats/route.ts';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/auth/verify-email',
  notFound: () => { throw new Error('Route not found'); },
}));

const { requestHeaders } = vi.hoisted(() => ({ requestHeaders: vi.fn() }));
vi.mock('next/headers', () => ({ headers: requestHeaders }));

function buildAuthContextValue(overrides: Partial<AuthSessionState> = {}): AuthSessionState {
  return {
    status: 'unauthenticated',
    snapshot: null,
    pendingMfa: null,
    mfaRecoveryEligible: false,
    error: null,
    pendingLogout: false,
    lastErrorMessage: null,
    refresh: vi.fn(async () => null),
    signIn: vi.fn(async () => {
      throw new Error('Not mocked');
    }),
    signInStep: vi.fn(async () => {
      throw new Error('Not mocked');
    }),
    verifyMfa: vi.fn(async () => {
      throw new Error('Not mocked');
    }),
    changePassword: vi.fn(async () => {
      throw new Error('Not mocked');
    }),
    clearMfaChallenge: vi.fn(),
    logoutCurrent: vi.fn(async () => ({ state: LogoutState.ENDED })),
    retryLogout: vi.fn(async () => ({ state: LogoutState.ENDED })),
    recordActivity: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeUnverifiedSnapshot(): AuthSnapshot {
  return {
    user: {
      id: '01955000-0000-7000-8000-000000000002',
      email: 'unverified.customer@example.com',
      name: 'Khách Chưa Xác Minh',
      emailVerified: false,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: 'sess-unverified-001',
      mode: SessionMode.STANDARD,
      expiresAt: '2026-11-30T14:00:00.000Z',
      absoluteExpiresAt: '2026-11-30T22:00:00.000Z',
    },
  };
}

function seatMapResponse(
  showtimeId: string,
  seats: SeatStateDto[],
  movie?: Pick<SeatMapDto, 'movieId' | 'movieTitle'>
) {
  const data: SeatMapDto = {
    showtimeId,
    auditoriumId: 'aud-test',
    auditoriumName: 'Phòng thử',
    movieId: 'chuyen-tau-cuoi-he',
    movieTitle: 'Chuyến tàu cuối hè',
    cinemaName: 'Rạp thử',
    format: 'IMAX',
    totalSeats: seats.length,
    availableCount: seats.filter((seat) => seat.status === 'available').length,
    seats,
    ...movie,
  };
  return Response.json({ success: true, data });
}

const TEST_SEAT: SeatStateDto = {
  id: 'C4', row: 'C', col: 4, label: 'C4', type: 'vip', status: 'available', price: 178000,
};

const CINEMA: DiscoveryCinemaDetailDto = {
  cinemaId: 'cgv-vincom-dong-khoi',
  slug: 'cgv-vincom-dong-khoi',
  name: 'CGV Đồng Khởi',
  city: 'TP.HCM',
  address: '72 Lê Thánh Tôn',
  timezone: 'Asia/Ho_Chi_Minh',
  amenities: [],
  formats: ['2D'],
  showtimes: [],
};

const MOVIE = {
  movieId: 'thanh-pho-khong-ngu',
  slug: 'thanh-pho-khong-ngu',
  title: 'Thành phố không ngủ',
  ageRating: 'T13',
  catalogVersion: 1,
  releaseStatus: 'NOW_SHOWING',
  genres: [],
  durationMinutes: 110,
  formats: ['2D'],
} as const;

describe('A-02 Customer Web Views (VerifyEmailView, ProfileView A-02, SeatSelectionView Gate)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    requestHeaders.mockReset().mockResolvedValue(new Headers());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('pastes 6-digit OTP preserving leading zeros, handles unauthenticated verify -> login link (0 session mutations)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/verification/verify')) {
        const body = JSON.parse(String(init?.body)) as { email?: string; otp: string };
        expect(body.email).toBe('guest.user@example.com');
        expect(body.otp).toBe('004819');
        expect(body).not.toHaveProperty('sessionMode');
        expect(init?.credentials).toBe('omit');
        return new Response(
          JSON.stringify({
            verified: true,
            sessionMode: 'unauthenticated',
            nextAction: 'login',
            message: VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshSpy = vi.fn(async () => null);
    render(
      <AuthSessionContext.Provider value={buildAuthContextValue({ refresh: refreshSpy })}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );

    fireEvent.change(screen.getByTestId('verify-email-input'), {
      target: { value: '  Guest.User@Example.COM  ' },
    });

    const box0 = screen.getByTestId('otp-box-0') as HTMLInputElement;
    fireEvent.paste(box0, {
      clipboardData: {
        getData: () => '004-819',
      },
    });

    expect((screen.getByTestId('otp-box-0') as HTMLInputElement).value).toBe('0');
    expect((screen.getByTestId('otp-box-1') as HTMLInputElement).value).toBe('0');
    expect((screen.getByTestId('otp-box-5') as HTMLInputElement).value).toBe('9');

    const successPanel = await screen.findByTestId('verify-email-success');
    expect(successPanel).toHaveTextContent(VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE);
    expect(screen.getByTestId('verify-success-login-link')).toHaveAttribute('href', '/auth/login');
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it('auto-submits only the sixth typed digit and waits for an explicit retry after a network error', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('Network unreachable'); });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <AuthSessionContext.Provider value={buildAuthContextValue()}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    fireEvent.change(screen.getByTestId('verify-email-input'), { target: { value: 'guest.user@example.com' } });
    for (const [index, value] of [...'01234'].entries()) {
      fireEvent.change(screen.getByTestId(`otp-box-${index}`), { target: { value } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('otp-box-5'), { target: { value: '5' } });
    expect(await screen.findByTestId('verify-error-alert')).toHaveTextContent('Không thể kết nối tới máy chủ');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.paste(screen.getByTestId('otp-box-0'), { clipboardData: { getData: () => '012345' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('verify-submit-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('pins email in authenticated mode, triggers refresh() on success, and renders safe returnTo CTA', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/verification/send')) {
        expect(JSON.parse(String(init?.body))).toEqual({ email: 'unverified.customer@example.com' });
        return new Response(
          JSON.stringify({
            sent: true,
            alreadyVerified: false,
            message: 'Mã OTP đã gửi.',
            cooldownSeconds: 60,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/auth/verification/verify')) {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: 'unverified.customer@example.com',
          otp: '123456',
          sessionMode: 'authenticated',
        });
        expect(init?.credentials).toBe('include');
        return new Response(
          JSON.stringify({
            verified: true,
            sessionMode: 'authenticated',
            nextAction: 'continue',
            message: VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
            user: {
              id: '01955000-0000-7000-8000-000000000002',
              emailVerified: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const refreshSpy = vi.fn(async () => null);
    render(
      <AuthSessionContext.Provider
        value={buildAuthContextValue({
          status: 'authenticated',
          snapshot: makeUnverifiedSnapshot(),
          refresh: refreshSpy,
        })}
      >
        <VerifyEmailView initialReturnTo="/booking/chuyen-tau-cuoi-he/seats" />
      </AuthSessionContext.Provider>
    );

    const lockedInput = screen.getByTestId('verify-email-locked-input') as HTMLInputElement;
    expect(lockedInput).toHaveAttribute('readonly');
    expect(lockedInput.value).toBe('unverified.customer@example.com');

    fireEvent.click(screen.getByTestId('verify-resend-btn'));
    const resendInfo = await screen.findByTestId('verify-resend-info');
    expect(resendInfo).toHaveTextContent('Mã OTP đã gửi.');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Mã OTP đã gửi.');

    const box0 = screen.getByTestId('otp-box-0') as HTMLInputElement;
    fireEvent.paste(box0, {
      clipboardData: { getData: () => '123456' },
    });
    fireEvent.click(screen.getByTestId('verify-submit-btn'));

    await screen.findByTestId('verify-email-success');
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: /Email đã được xác minh/i })
      );
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('verify-success-continue-link')).toHaveAttribute(
      'href',
      '/booking/chuyen-tau-cuoi-he/seats'
    );
  });

  it.each([
    ['USER_MISMATCH', 403, VERIFICATION_USER_MISMATCH_MESSAGE],
    ['AUTH_REQUIRED', 401, 'Vui lòng đăng nhập để thực hiện thao tác này.'],
  ])('clears a pending OTP and refreshes the session when resend reports %s', async (code, status, message) => {
    const snapshot = makeUnverifiedSnapshot();
    const refresh = vi.fn(async () => snapshot);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      success: false,
      error: { code, message },
    }, { status })));
    render(
      <AuthSessionContext.Provider value={buildAuthContextValue({ status: 'authenticated', snapshot, refresh })}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    fireEvent.change(screen.getByTestId('otp-box-0'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('verify-resend-btn'));

    expect(await screen.findByTestId('verify-error-alert')).toHaveTextContent(message);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('otp-box-0')).toHaveValue('');
    expect(screen.queryByTestId('verify-resend-info')).toBeNull();
  });

  it('clears the OTP draft when the signed-in account changes', () => {
    const previous = makeUnverifiedSnapshot();
    const next = {
      ...previous,
      user: {
        ...previous.user,
        id: '01955000-0000-7000-8000-000000000003',
        email: 'next.customer@example.com',
      },
    };
    const draw = (snapshot: AuthSnapshot) => (
      <AuthSessionContext.Provider value={buildAuthContextValue({ status: 'authenticated', snapshot })}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    const { rerender } = render(draw(previous));
    fireEvent.change(screen.getByTestId('otp-box-0'), { target: { value: '0' } });
    expect(screen.getByTestId('otp-box-0')).toHaveValue('0');

    rerender(draw(next));
    expect(screen.getByTestId('verify-email-locked-input')).toHaveValue(next.user.email);
    for (let i = 0; i < 6; i++) {
      expect(screen.getByTestId(`otp-box-${i}`)).toHaveValue('');
    }
  });

  it('does not apply a pending OTP response to the account that signs in next', async () => {
    const previous = makeUnverifiedSnapshot();
    const next = {
      ...previous,
      user: {
        ...previous.user,
        id: '01955000-0000-7000-8000-000000000003',
        email: 'next.customer@example.com',
      },
    };
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => response.promise));
    const refresh = vi.fn(async () => null);
    const draw = (snapshot: AuthSnapshot) => (
      <AuthSessionContext.Provider value={buildAuthContextValue({ status: 'authenticated', snapshot, refresh })}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    const { rerender } = render(draw(previous));
    fireEvent.paste(screen.getByTestId('otp-box-0'), {
      clipboardData: { getData: () => '012345' },
    });
    fireEvent.click(screen.getByTestId('verify-submit-btn'));
    expect(screen.getByTestId('verify-submit-btn')).toBeDisabled();

    rerender(draw(next));
    expect(screen.getByTestId('verify-submit-btn')).toBeEnabled();
    await act(async () => {
      response.resolve(Response.json({
        verified: true,
        sessionMode: 'authenticated',
        nextAction: 'continue',
        message: VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
        user: { id: previous.user.id, emailVerified: true },
      }));
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByTestId('verify-email-success')).toBeNull();
    expect(screen.getByTestId('verify-email-locked-input')).toHaveValue(next.user.email);
  });

  it.each(['verify', 'resend'] as const)('keeps the submitted email and OTP fixed during a pending %s', async (action) => {
    const response = Promise.withResolvers<Response>();
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() => response.promise);
    vi.stubGlobal('fetch', fetchMock);
    render(
      <AuthSessionContext.Provider value={buildAuthContextValue()}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );

    const email = screen.getByTestId('verify-email-input');
    const otp = screen.getByTestId('otp-box-0');
    const submit = screen.getByTestId('verify-submit-btn');
    const resend = screen.getByTestId('verify-resend-btn');
    fireEvent.change(email, { target: { value: 'first@example.com' } });
    if (action === 'verify') {
      fireEvent.paste(otp, { clipboardData: { getData: () => '012345' } });
      fireEvent.submit(submit.closest('form')!);
    } else {
      fireEvent.change(otp, { target: { value: '0' } });
      fireEvent.click(resend);
    }

    expect(email).toHaveAttribute('readonly');
    expect(otp).toHaveAttribute('readonly');
    expect(submit).toBeDisabled();
    expect(resend).toBeDisabled();
    fireEvent.change(email, { target: { value: 'second@example.com' } });
    fireEvent.keyDown(otp, { key: 'Backspace' });
    fireEvent.paste(otp, { clipboardData: { getData: () => '987654' } });
    expect(email).toHaveValue('first@example.com');
    expect(otp).toHaveValue('0');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toEqual(action === 'verify' ? { email: 'first@example.com', otp: '012345' } : { email: 'first@example.com' });

    await act(async () => {
      response.resolve(Response.json(action === 'verify' ? {
        verified: true,
        sessionMode: 'unauthenticated',
        nextAction: 'login',
        message: VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
      } : {
        accepted: true,
        message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
        cooldownSeconds: 60,
      }));
    });
    if (action === 'verify') {
      expect(screen.getByTestId('verify-email-success')).toBeInTheDocument();
    } else {
      expect(screen.getByTestId('verify-resend-info')).toBeInTheDocument();
      expect(email).not.toHaveAttribute('readonly');
      fireEvent.change(email, { target: { value: 'second@example.com' } });
      expect(screen.queryByTestId('verify-resend-info')).toBeNull();
      expect(screen.getByTestId('verify-otp-grid')).not.toHaveTextContent(UNIFIED_VERIFICATION_RESEND_MESSAGE);
    }
  });

  it('aborts public resend on unmount and discards its late response', async () => {
    const response = Promise.withResolvers<Response>();
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() => response.promise);
    vi.stubGlobal('fetch', fetchMock);
    const draw = () => (
      <AuthSessionContext.Provider value={buildAuthContextValue()}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    const { unmount } = render(draw());
    fireEvent.change(screen.getByTestId('verify-email-input'), { target: { value: 'first@example.com' } });
    fireEvent.click(screen.getByTestId('verify-resend-btn'));
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);

    render(draw());
    await act(async () => response.resolve(Response.json({
      accepted: true, message: UNIFIED_VERIFICATION_RESEND_MESSAGE, cooldownSeconds: 60,
    })));
    expect(screen.queryByTestId('verify-resend-info')).toBeNull();
    expect(screen.getByTestId('verify-resend-btn')).toBeEnabled();
  });

  it('rejects invalid OTP paste in full without partial letter-stripping while preserving valid leading zeros (#17)', async () => {
    render(
      <AuthSessionContext.Provider value={buildAuthContextValue()}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );

    const box0 = screen.getByTestId('otp-box-0') as HTMLInputElement;
    const box1 = screen.getByTestId('otp-box-1') as HTMLInputElement;

    fireEvent.paste(box0, {
      clipboardData: { getData: () => '12ab56' },
    });
    expect(await screen.findByTestId('verify-error-alert')).toHaveTextContent(/không hợp lệ/i);
    expect(box0.value).toBe('');
    expect(box1.value).toBe('');

    fireEvent.paste(box0, {
      clipboardData: { getData: () => '1234567' },
    });
    expect(await screen.findByTestId('verify-error-alert')).toHaveTextContent(/không hợp lệ/i);
    expect(box0.value).toBe('');

    fireEvent.paste(box0, {
      clipboardData: { getData: () => ' 007-420 ' },
    });
    expect(screen.getByTestId('verify-error-alert')).toHaveTextContent('Vui lòng nhập đúng định dạng địa chỉ email.');
    expect(box0.value).toBe('0');
    expect(box1.value).toBe('0');
    expect((screen.getByTestId('otp-box-5') as HTMLInputElement).value).toBe('0');
  });

  it('keeps the guest email across a failed session refresh and clears it after a confirmed sign-in', () => {
    const draw = (session: Partial<AuthSessionState> = {}) => (
      <AuthSessionContext.Provider value={buildAuthContextValue(session)}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );
    const { rerender } = render(draw());
    fireEvent.change(screen.getByLabelText('Địa chỉ Email'), {
      target: { value: 'guest@example.test' },
    });
    fireEvent.paste(screen.getByTestId('otp-box-0'), {
      clipboardData: { getData: () => '012345' },
    });

    rerender(draw({ status: 'error', lastErrorMessage: 'Không thể kiểm tra phiên.' }));
    expect(screen.queryByTestId('verify-submit-btn')).toBeNull();
    rerender(draw());
    expect(screen.getByLabelText('Địa chỉ Email')).toHaveValue('guest@example.test');
    expect(screen.getByTestId('otp-box-0')).toHaveValue('');

    const snapshot = makeUnverifiedSnapshot();
    rerender(draw({ status: 'authenticated', snapshot }));
    expect(screen.getByTestId('verify-email-locked-input')).toHaveValue(snapshot.user.email);
    rerender(draw());
    expect(screen.getByLabelText('Địa chỉ Email')).toHaveValue('');
  });

  it('shows honest offline network error while retaining entered email', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Network unreachable');
      })
    );

    render(
      <AuthSessionContext.Provider value={buildAuthContextValue()}>
        <VerifyEmailView />
      </AuthSessionContext.Provider>
    );

    const emailField = screen.getByTestId('verify-email-input') as HTMLInputElement;
    fireEvent.change(emailField, { target: { value: 'offline@example.com' } });
    fireEvent.paste(screen.getByTestId('otp-box-0'), {
      clipboardData: { getData: () => '098765' },
    });
    const alert = await screen.findByTestId('verify-error-alert');
    expect(alert).toHaveTextContent('Không thể kết nối tới máy chủ');
    expect(emailField.value).toBe('offline@example.com');
    expect(screen.queryByTestId('verify-email-success')).toBeNull();
  });

function makeUnverifiedProfile(snapshot: AuthSnapshot): CustomerProfileView {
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

  it('ProfileView displays live send verification CTA and verify link for unverified ACTIVE user', async () => {
    const snapshot = makeUnverifiedSnapshot();
    vi.spyOn(profileClient, 'getProfile').mockResolvedValueOnce(makeUnverifiedProfile(snapshot));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            sent: true,
            alreadyVerified: false,
            message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
            cooldownSeconds: 60,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    render(
      <AuthSessionContext.Provider
        value={buildAuthContextValue({
          status: 'authenticated',
          snapshot,
        })}
      >
        <ProfileView />
      </AuthSessionContext.Provider>
    );

    const banner = await screen.findByTestId('profile-email-unverified-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).not.toHaveAttribute('role', 'status');
    expect(screen.getByTestId('profile-verify-email-link')).toHaveAttribute(
      'href',
      '/auth/verify-email?returnTo=/profile'
    );

    fireEvent.click(screen.getByTestId('profile-send-verification-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('profile-email-unverified-banner')).toHaveTextContent(
        UNIFIED_VERIFICATION_RESEND_MESSAGE
      );
    });
  });

  it('keeps a completed resend for the previous session out of the current profile', async () => {
    const previous = makeUnverifiedSnapshot();
    const next = {
      ...previous,
      user: { ...previous.user, email: 'new.address@example.com' },
    };
    vi.spyOn(profileClient, 'getProfile')
      .mockResolvedValueOnce(makeUnverifiedProfile(previous))
      .mockResolvedValueOnce(makeUnverifiedProfile(next));
    const response = Promise.withResolvers<Response>();
    const sendVerification = vi.fn<typeof fetch>(() => response.promise);
    const fetchMock = vi.fn<typeof fetch>((input, init) =>
      String(input).endsWith('/api/auth/verification/send')
        ? sendVerification(input, init)
        : Promise.resolve(Response.json({ success: false }, { status: 503 }))
    );
    vi.stubGlobal('fetch', fetchMock);
    const draw = (snapshot: AuthSnapshot) => (
      <AuthSessionContext.Provider value={buildAuthContextValue({ status: 'authenticated', snapshot })}>
        <ProfileView />
      </AuthSessionContext.Provider>
    );

    const { rerender } = render(draw(previous));
    const prevBtn = await screen.findByTestId('profile-send-verification-btn');
    fireEvent.click(prevBtn);
    expect(screen.getByTestId('profile-send-verification-btn')).toBeDisabled();

    rerender(draw(next));
    await waitFor(() => {
      expect(screen.getByTestId('profile-send-verification-btn')).toBeEnabled();
    });
    expect(sendVerification).toHaveBeenCalledOnce();
    expect(sendVerification.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      response.resolve(Response.json({
        sent: true,
        alreadyVerified: false,
        message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
        cooldownSeconds: 60,
      }));
    });

    expect(screen.getByTestId('profile-send-verification-btn')).toBeEnabled();
    expect(screen.getByTestId('profile-email-unverified-banner')).not.toHaveTextContent(
      UNIFIED_VERIFICATION_RESEND_MESSAGE
    );
  });

  it('withholds booking navigation until an unresolved session becomes a confirmed guest', async () => {
    window.sessionStorage.clear();
    const fetchMock = vi.fn(async () => seatMapResponse('st-2', [TEST_SEAT]));
    vi.stubGlobal('fetch', fetchMock);
    const refresh = vi.fn(async () => null);
    const draw = (status: AuthSessionState['status']) => (
      <AuthSessionContext.Provider value={buildAuthContextValue({ status, refresh })}>
        <SeatSelectionView initialMovieId="chuyen-tau-cuoi-he" initialShowtimeId="st-2" />
      </AuthSessionContext.Provider>
    );
    const { rerender } = render(draw('loading'));
    fireEvent.click(await screen.findByRole('button', { name: /Ghế C4, VIP, 178[.]000 đ/i }));
    expect(screen.queryByRole('link', { name: /XÁC NHẬN/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /XÁC NHẬN/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('Đang kiểm tra trạng thái đăng nhập');

    rerender(draw('error'));
    expect(screen.queryByRole('link', { name: /XÁC NHẬN/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /XÁC NHẬN/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể kiểm tra trạng thái đăng nhập');
    expect(refresh).toHaveBeenCalledTimes(1);

    rerender(draw('pending_logout'));
    expect(screen.queryByRole('link', { name: /XÁC NHẬN/i })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể xác nhận đăng xuất');

    rerender(draw('unauthenticated'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('booking-verification-gate')).toBeNull();
    expect(screen.getByRole('link', { name: /XÁC NHẬN/i })).toHaveAttribute(
      'href', '/booking/chuyen-tau-cuoi-he/combo?showtimeId=st-2&seats=C4'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('SeatSelectionView intercepts unverified authenticated booking hold, preserves seat draft across returnTo, and does not leak orphan holds (#5)', async () => {
    window.sessionStorage.clear();
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => seatMapResponse('st-2', [TEST_SEAT])
    );
    vi.stubGlobal('fetch', fetchMock);

    const unverifiedSnap = makeUnverifiedSnapshot();
    const { rerender } = render(
      <AuthSessionContext.Provider
        value={buildAuthContextValue({
          status: 'authenticated',
          snapshot: unverifiedSnap,
        })}
      >
        <SeatSelectionView initialMovieId="chuyen-tau-cuoi-he" initialShowtimeId="st-2" />
      </AuthSessionContext.Provider>
    );

    const verifyCta = screen.getByTestId('booking-verify-email-link');
    expect(verifyCta).toHaveAttribute(
      'href',
      '/auth/verify-email?returnTo=%2Fbooking%2Fchuyen-tau-cuoi-he%2Fseats%3FshowtimeId%3Dst-2'
    );
    expect(screen.getByTestId('booking-verification-gate')).not.toHaveAttribute('role', 'status');

    // Select custom seat C4 -> persists to sessionStorage draft for st-2
    fireEvent.click(await screen.findByRole('button', { name: /Ghế C4, VIP, 178[.]000 đ/i }));
    await waitFor(() => {
      const saved = window.sessionStorage.getItem('cinora_seat_draft:chuyen-tau-cuoi-he:st-2');
      expect(saved).toContain('C4');
    });

    // Clicking confirm while unverified triggers alert role without navigating away
    expect(screen.queryByRole('link', { name: /XÁC NHẬN/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /XÁC NHẬN/i }));
    const gateBanner = await screen.findByTestId('booking-verification-gate');
    expect(gateBanner).toHaveAttribute('role', 'alert');
    expect(gateBanner).toHaveTextContent(AuthErrorCode.EMAIL_VERIFICATION_REQUIRED ? 'BR-02' : 'xác minh email');

    // Return verified -> gate clears cleanly, custom seat C4 remains, proceeding to combo does NOT call POST /api/hold
    const verifiedSnap = {
      ...unverifiedSnap,
      user: { ...unverifiedSnap.user, emailVerified: true },
    };
    rerender(
      <AuthSessionContext.Provider
        value={buildAuthContextValue({
          status: 'authenticated',
          snapshot: verifiedSnap,
        })}
      >
        <SeatSelectionView initialMovieId="chuyen-tau-cuoi-he" initialShowtimeId="st-2" />
      </AuthSessionContext.Provider>
    );
    expect(screen.queryByTestId('booking-verification-gate')).toBeNull();

    expect(screen.getByRole('link', { name: /XÁC NHẬN/i })).toHaveAttribute(
      'href', '/booking/chuyen-tau-cuoi-he/combo?showtimeId=st-2&seats=C4'
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('/api/hold'))).toBe(false);
  });

  it('uses the live seat map and keeps intentional empty drafts isolated when the showtime changes', async () => {
    window.sessionStorage.clear();
    let firstSeat = TEST_SEAT;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const showtimeId = new URL(String(input), 'http://localhost').searchParams.get('showtimeId');
      if (showtimeId === 'st-1') return seatMapResponse('st-1', [firstSeat]);
      if (showtimeId === 'st-2') {
        return seatMapResponse('st-2', [
          { ...TEST_SEAT, id: 'Z13', row: 'Z', col: 13, label: 'Z13' },
          { ...TEST_SEAT, id: 'Z14', row: 'Z', col: 14, label: 'Z14', status: 'maintenance' },
        ]);
      }
      return new Response(null, { status: 404 });
    }));

    const draw = (showtimeId: string) => (
      <SeatSelectionView
        initialMovieId="chuyen-tau-cuoi-he"
        initialShowtimeId={showtimeId}
        initialSelectedSeatIds={['C4']}
      />
    );
    const { rerender } = render(draw('st-1'));
    const first = await screen.findByRole('button', { name: /Ghế C4,/i });
    expect(first).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: /Ghế H8,/i })).toBeNull();
    fireEvent.click(first);
    const draft1 = 'cinora_seat_draft:chuyen-tau-cuoi-he:st-1';
    const draft2 = 'cinora_seat_draft:chuyen-tau-cuoi-he:st-2';
    expect(JSON.parse(window.sessionStorage.getItem(draft1)!)).toEqual({ seatIds: [] });

    rerender(draw('st-2'));
    const second = await screen.findByRole('button', { name: /Ghế Z13,/i });
    expect(screen.getByRole('button', { name: /Ghế Z14,.*Đang bảo trì/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Ghế C4,/i })).toBeNull();
    expect(second).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(second);
    expect(JSON.parse(window.sessionStorage.getItem(draft2)!)).toEqual({ seatIds: ['Z13'] });

    rerender(draw('st-1'));
    const restored = await screen.findByRole('button', { name: /Ghế C4,/i });
    expect(restored).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(restored);
    expect(JSON.parse(window.sessionStorage.getItem(draft1)!)).toEqual({ seatIds: ['C4'] });
    rerender(draw('missing'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể tải sơ đồ ghế');
    expect(screen.getByRole('button', { name: /XÁC NHẬN/i })).toBeDisabled();
    expect(window.sessionStorage.getItem('cinora_seat_draft:chuyen-tau-cuoi-he:missing')).toBeNull();

    firstSeat = { ...TEST_SEAT, status: 'held' };
    rerender(draw('st-1'));
    const held = await screen.findByRole('button', { name: /Ghế C4,/i });
    expect(held).toBeDisabled();
    expect(held).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => {
      expect(JSON.parse(window.sessionStorage.getItem(draft1)!)).toEqual({ seatIds: [] });
    });
  });

  it('validates both seat routes before passing query inputs to the view', async () => {
    const movie = { movieId: 'chuyen-tau-cuoi-he' };
    await expect(BookingSeatsPage({
      params: Promise.resolve(movie),
      searchParams: Promise.resolve({ showtimeId: ['st-1', 'st-2'] }),
    })).rejects.toThrow('Route not found');

    const booking = await BookingSeatsPage({
      params: Promise.resolve(movie),
      searchParams: Promise.resolve({ showtimeId: 'st-2', cinemaId: 'cgv-vincom', time: '25:00' }),
    });
    expect(booking.props).toMatchObject({
      initialShowtimeId: 'st-2',
    });
    expect(booking.props).not.toHaveProperty('initialTime');

    const canonical = await ShowtimeSeatsPage({
      params: Promise.resolve({ showtimeId: 'st-2' }),
      searchParams: Promise.resolve({ movie: ['a', 'b'], cinema: ['cgv-1', 'cgv-2'], time: '21:00' }),
    });
    expect(canonical.props).toMatchObject({
      initialMovieId: undefined,
      initialShowtimeId: 'st-2',
    });
    expect(canonical.props).not.toHaveProperty('initialTime');

    const secondMovie = await BookingSeatsPage({
      params: Promise.resolve({ movieId: 'movie-2' }),
      searchParams: Promise.resolve({}),
    });
    expect(secondMovie.props).toMatchObject({
      initialMovieId: 'thanh-pho-khong-ngu',
      initialShowtimeId: 'cgv-dong-khoi-slot-tp-04-1',
    });
    await expect(BookingSeatsPage({
      params: Promise.resolve({ movieId: 'mot-ngay-o-da-lat' }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow('Route not found');
  });

  it('resolves a direct showtime link from live movie metadata and rejects a mismatched movie-specific route', async () => {
    window.sessionStorage.clear();
    const movie = { movieId: 'phim-thu', movieTitle: 'Phim thử' };
    vi.stubGlobal('fetch', vi.fn(async () => seatMapResponse('st-canonical', [TEST_SEAT], movie)));

    const draw = (view: React.ReactNode) => (
      <AuthSessionContext.Provider value={buildAuthContextValue()}>{view}</AuthSessionContext.Provider>
    );
    const { rerender } = render(draw(await ShowtimeSeatsPage({
      params: Promise.resolve({ showtimeId: 'st-canonical' }),
      searchParams: Promise.resolve({}),
    })));
    expect(await screen.findByRole('heading', { name: movie.movieTitle })).toBeVisible();
    expect(screen.getByText(/Suất st-canonical/)).toHaveTextContent('Rạp thử · Phòng thử · Suất st-canonical');
    expect(screen.queryByText(/18:30 – Thứ Bảy/)).toBeNull();
    expect(screen.queryByRole('img', { name: movie.movieTitle })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Ghế C4,/i }));
    expect(screen.getByRole('link', { name: /XÁC NHẬN/i })).toHaveAttribute(
      'href',
      '/booking/phim-thu/combo?showtimeId=st-canonical&seats=C4'
    );
    expect(window.sessionStorage.getItem('cinora_seat_draft:phim-thu:st-canonical')).toBe('{"seatIds":["C4"]}');

    rerender(draw(<SeatSelectionView initialShowtimeId="st-alias" />));
    expect(await screen.findByRole('button', { name: /Ghế C4,/i })).toHaveAttribute('aria-pressed', 'true');

    rerender(draw(<SeatSelectionView initialMovieId="khac" initialShowtimeId="st-canonical" />));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể tải sơ đồ ghế');
    expect(screen.getByRole('button', { name: /XÁC NHẬN/i })).toBeDisabled();
    expect(window.sessionStorage.getItem('cinora_seat_draft:khac:st-canonical')).toBeNull();
  });

  it('keeps the cinema, movie and offer when checking a showtime on the selected date', async () => {
    vi.stubEnv('CINEMA_CORE_URL', 'http://cinema-core.test');
    vi.stubEnv('CATALOG_SERVICE_URL', 'http://catalog.test');
    vi.stubEnv('IDENTITY_SERVICE_URL', 'http://identity.test');
    vi.stubEnv('IDENTITY_MTLS_REQUIRED', 'false');
    requestHeaders.mockResolvedValue(new Headers({ cookie: 'auth_session=test' }));
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    const showtime: PublicShowtimeSnippet = {
      showtimeId: 'cgv-dong-khoi-slot-tp-05-1',
      movieId: MOVIE.movieId,
      cinemaId: CINEMA.cinemaId,
      cinemaName: CINEMA.name,
      startTime: '2026-11-05T12:30:00.000Z',
      localDate: '2026-11-05',
      localTime: '19:30',
      format: '2D',
      salesState: 'OPEN',
      availabilityState: 'AVAILABLE',
      basePriceVnd: 135000,
      priceConfirmed: true,
      availableSeatsCount: 32,
      offerRevision: 7,
    };
    const cinema = {
      ...CINEMA,
      showtimes: [
        {
          ...showtime,
          showtimeId: 'cgv-dong-khoi-slot-tp-04-1',
          startTime: '2026-11-04T03:00:00.000Z',
          localDate: '2026-11-04',
          localTime: '10:00',
        },
        showtime,
      ],
      movies: [MOVIE],
    };
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      switch (String(input)) {
        case 'http://identity.test/api/auth/get-session':
          return Response.json(makeUnverifiedSnapshot());
        case 'http://cinema-core.test/internal/public/cinemas':
          return Response.json({ cinemas: [CINEMA] });
        case `http://cinema-core.test/internal/public/cinemas/${CINEMA.slug}`:
          return Response.json({ cinema });
        case 'http://cinema-core.test/internal/public/selection/check':
          return Response.json({
            eligibleForBooking: true,
            status: 'VERIFIED_READY',
            handoffBoundary: 'BEFORE_SEAT_HOLD',
            movie: MOVIE,
            cinema: CINEMA,
            showtime: { ...showtime, currency: 'VND' },
            nextStep: { b01SeatMapAvailable: false },
          });
        default:
          return Response.json({ success: false }, { status: 503 });
      }
    });
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(await CinemaDetailPage({
      params: Promise.resolve({ cinemaId: CINEMA.slug }),
    }));
    const movie = () => screen.getByRole('heading', { name: MOVIE.title }).closest('article')!;
    expect(movie().querySelector('a[title="Đặt vé suất 19:30"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /05\/11/ }));
    expect(screen.getByRole('button', { name: /05\/11/ })).toHaveAttribute('aria-pressed', 'true');
    const href = movie().querySelector('a[title="Đặt vé suất 19:30"]')?.getAttribute('href');
    expect(href).toBe(`/showtimes/${showtime.showtimeId}/seats?movieId=${MOVIE.movieId}&cinemaId=${CINEMA.cinemaId}&expectedPrice=135000&offerRevision=7`);
    unmount();

    const route = new URL(href!, 'http://localhost');
    render(await ShowtimeSeatsPage({
      params: Promise.resolve({ showtimeId: route.pathname.split('/')[2] }),
      searchParams: Promise.resolve({ ...Object.fromEntries(route.searchParams), time: '00:01' }),
    }));
    const check = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/selection/check'));
    expect(JSON.parse(String(check?.[1]?.body))).toEqual({
      movieId: MOVIE.movieId,
      cinemaId: CINEMA.cinemaId,
      showtimeId: showtime.showtimeId,
      expectedBasePriceVnd: 135000,
      seenOfferRevision: 7,
    });
    expect(screen.getByTestId('d01-selection-verified-boundary')).toHaveTextContent(MOVIE.title);
    expect(screen.getByText(/2026-11-05 lúc 19:30/)).toBeVisible();
    expect(screen.queryByText(/00:01/)).toBeNull();
    const verification = new URL(screen.getByRole('link', { name: 'Xác minh email' }).getAttribute('href')!, route);
    expect(verification.pathname).toBe('/auth/verify-email');
    expect(verification.searchParams.get('returnTo')).toBe(
      `${route.pathname}?movieId=${MOVIE.movieId}&cinemaId=${CINEMA.cinemaId}`
    );
  });

  it('keeps the legacy showtime and movie alias on the canonical seat map even when a URL time is supplied', async () => {
    vi.stubEnv('DISCOVERY_STRICT_OWNERS', 'false');
    vi.stubEnv('CINEMA_CORE_URL', '');
    vi.stubEnv('CATALOG_SERVICE_URL', '');
    const showtimeId = 'cgv-dong-khoi-slot-tp-05-1';
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) =>
      getLiveSeatMap(new Request(new URL(String(input), 'http://localhost')))
    ));
    const draw = (time?: string) => ShowtimeSeatsPage({
      params: Promise.resolve({ showtimeId }),
      searchParams: Promise.resolve({ time }),
    });
    const { rerender } = render(await draw('00:01'));
    expect(await screen.findByRole('heading', { name: MOVIE.title })).toBeVisible();
    expect(screen.getByText(/Suất cgv-dong-khoi-slot-tp-05-1/)).toHaveTextContent(
      'CGV Đồng Khởi · Rạp 4 · 19:30'
    );
    expect(screen.queryByText(/00:01/)).toBeNull();
    expect(await screen.findByRole('button', { name: /Ghế C5,/i })).toBeEnabled();
    rerender(await draw());
    expect(screen.getByText(/Suất cgv-dong-khoi-slot-tp-05-1/)).toHaveTextContent(/19:30/);

    rerender(await BookingSeatsPage({
      params: Promise.resolve({ movieId: 'movie-2' }),
      searchParams: Promise.resolve({ showtimeId: 'cgv-vincom-dong-khoi-slot-tp-05-1', time: '00:01' }),
    }));
    expect(await screen.findByText(/Suất cgv-dong-khoi-slot-tp-05-1/)).toHaveTextContent(/19:30/);
    expect(screen.queryByText(/00:01/)).toBeNull();
  });

  it('shows an empty schedule for a known cinema with no published showtimes', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    vi.stubEnv('CINEMA_CORE_URL', 'http://cinema-core.test');
    const cinema = { ...CINEMA, cinemaId: 'bhd-star-bitexco', slug: 'bhd-star-bitexco', name: 'BHD Star Cineplex Bitexco' };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input) === `http://cinema-core.test/internal/public/cinemas/${cinema.slug}`) {
        return Response.json({ cinema });
      }
      if (String(input) === 'http://cinema-core.test/internal/public/cinemas') {
        return Response.json({ cinemas: [cinema] });
      }
      return Response.json({ success: false }, { status: 503 });
    }));
    render(await CinemaDetailPage({
      params: Promise.resolve({ cinemaId: 'bhd-star-bitexco' }),
    }));
    expect(screen.getByRole('heading', { name: 'BHD Star Cineplex Bitexco' })).toBeVisible();
    expect(screen.getByText('Không có lịch chiếu đã xác nhận cho ngày này.')).toBeVisible();
    expect(screen.queryByTestId('discovery-degraded-banner')).toBeNull();
    expect(screen.queryByRole('link', { name: /10:00|19:30/ })).toBeNull();
  });
});
