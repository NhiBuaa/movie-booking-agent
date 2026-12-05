import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthErrorCode, SessionMode, AccountStatus, type AuthSnapshot } from '@platform/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthClientError, authClient } from '../src/lib/auth-client.ts';
import { AuthMotionScope } from '../src/features/auth/components/AuthMotionScope.tsx';
import { LoginView } from '../src/features/auth/components/LoginView.tsx';
import {
  clearAuthTransitionNotice,
  publishAuthTransitionNotice,
} from '../src/features/auth/model/auth-transition-notice.ts';
import { mapLoginErrorToVietnamese, resolveSafePostLoginPath } from '../src/features/auth/model/login-utils.ts';

const pushMock = vi.fn();
const replaceMock = vi.fn();
let currentSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    refresh: vi.fn(),
  }),
  useSearchParams: () => currentSearchParams,
  usePathname: () => '/auth/login',
}));

const sampleSnapshot: AuthSnapshot = {
  user: {
    id: '01955000-0000-7000-8000-000000000001',
    email: 'verified@test.cinora.local',
    name: 'Minh Anh',
    emailVerified: true,
    accountStatus: AccountStatus.ACTIVE,
  },
  session: {
    id: '01955000-0000-7000-8000-000000000010',
    mode: SessionMode.STANDARD,
    expiresAt: '2026-11-29T08:00:00.000Z',
    absoluteExpiresAt: '2026-11-29T19:00:00.000Z',
  },
};

describe('T016 LoginView behavior and validation', () => {
  beforeEach(() => {
    pushMock.mockReset();
    replaceMock.mockReset();
    currentSearchParams = new URLSearchParams();
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    clearAuthTransitionNotice();
  });

  it('starts with empty identifier/password, unchecked rememberMe, neutral password placeholder, and honest Google/Apple controls matching Figma S31', () => {
    render(<LoginView />);

    const identifierInput = screen.getByLabelText(/Email hoặc Số điện thoại/i) as HTMLInputElement;
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i) as HTMLInputElement;
    const rememberCheckbox = screen.getByRole('checkbox', {
      name: /Ghi nhớ đăng nhập trên thiết bị này/i,
    }) as HTMLInputElement;

    expect(identifierInput.value).toBe('');
    expect(identifierInput.type).toBe('text');
    expect(identifierInput.getAttribute('autocomplete')).toBe('username');

    expect(passwordInput.value).toBe('');
    expect(passwordInput.type).toBe('password');
    expect(passwordInput.placeholder).toBe('Nhập mật khẩu của bạn');
    expect(passwordInput.placeholder).not.toMatch(/tối thiểu 8 ký tự/i);
    expect(passwordInput.hasAttribute('minlength')).toBe(false);

    expect(rememberCheckbox.checked).toBe(false);

    const googleBtn = screen.getByRole('button', { name: /Tiếp tục với Google/i });
    const appleBtn = screen.getByRole('button', { name: /Tiếp tục với Apple/i });
    expect(googleBtn).toBeInTheDocument();
    expect(appleBtn).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Đặt vé nhanh/i })).toBeNull();
    expect(screen.getByText(/Cam Kết Bảo Mật Thông Tin & Giao Dịch Điện Tử/i)).toBeInTheDocument();

    fireEvent.click(googleBtn);
    expect(screen.getByTestId('sso-placeholder-notice')).toHaveTextContent(/chưa được kích hoạt/i);
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('toggles password visibility, normalizes email or Vietnamese phone without trimming password, and redirects safely', async () => {
    currentSearchParams = new URLSearchParams('next=%2Fshowtimes%2Fst-7%3Ftab%3Dseats');
    const signInSpy = vi.spyOn(authClient, 'signInIdentifier').mockResolvedValueOnce(sampleSnapshot);

    render(<LoginView />);

    const identifierInput = screen.getByLabelText(/Email hoặc Số điện thoại/i);
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i) as HTMLInputElement;
    const toggleBtn = screen.getByRole('button', { name: /Hiển thị mật khẩu/i });

    fireEvent.click(toggleBtn);
    expect(passwordInput.type).toBe('text');
    expect(screen.getByRole('button', { name: /Ẩn mật khẩu/i })).toBeInTheDocument();

    // Pasted email has outer whitespace/uppercase; legacy 8-char password has trailing space that MUST NOT be trimmed
    fireEvent.change(identifierInput, { target: { value: '  Verified@Test.Cinora.Local  ' } });
    fireEvent.change(passwordInput, { target: { value: 'abc123! ' } });

    const submitBtn = screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i });
    expect(identifierInput).toHaveAttribute('data-sakuga-input');
    expect(passwordInput).toHaveAttribute('data-sakuga-input');
    expect(submitBtn).toHaveAttribute('data-sakuga-primary-button');
    expect(submitBtn).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: /Quên mật khẩu\?/i })).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: /Quên mật khẩu\?/i })).not.toHaveAttribute('data-sakuga-primary-button');
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(signInSpy).toHaveBeenCalledTimes(1);
    });
    expect(signInSpy).toHaveBeenCalledWith({
      identifier: 'verified@test.cinora.local',
      password: 'abc123! ',
      rememberMe: false,
    });
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/showtimes/st-7?tab=seats');
    });

    // Phone login normalizes domestic `0912 345 678` -> `+84912345678`
    signInSpy.mockResolvedValueOnce(sampleSnapshot);
    fireEvent.change(identifierInput, { target: { value: ' 0912 345 678 ' } });
    fireEvent.change(passwordInput, { target: { value: 'phone-pass-12345' } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(signInSpy).toHaveBeenCalledTimes(2);
    });
    expect(signInSpy).toHaveBeenLastCalledWith({
      identifier: '+84912345678',
      password: 'phone-pass-12345',
      rememberMe: false,
    });
  });

  it('falls back to Discovery (/) for unsafe external or loop next parameters and renders accessible inline error alerts', async () => {
    currentSearchParams = new URLSearchParams('next=https://evil.example/steal');
    let rejectFn: ((reason: unknown) => void) | undefined;
    const signInSpy = vi.spyOn(authClient, 'signInIdentifier').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFn = reject;
        })
    );

    render(<LoginView />);

    const identifierInput = screen.getByLabelText(/Email hoặc Số điện thoại/i);
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i);
    fireEvent.change(identifierInput, { target: { value: 'user@cinora.local' } });
    fireEvent.change(passwordInput, { target: { value: 'wrong-pass-123' } });

    const submitBtn = screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i });
    expect(identifierInput).toHaveAttribute('data-sakuga-input');
    expect(passwordInput).toHaveAttribute('data-sakuga-input');
    expect(submitBtn).toHaveAttribute('data-sakuga-primary-button');
    expect(submitBtn).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: /Quên mật khẩu\?/i })).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: /Quên mật khẩu\?/i })).not.toHaveAttribute('data-sakuga-primary-button');
    fireEvent.click(submitBtn);

    // Loading state disabled immediately
    expect(submitBtn).toBeDisabled();

    rejectFn?.(
      new AuthClientError(AuthErrorCode.INVALID_CREDENTIALS, 'Email, số điện thoại hoặc mật khẩu không đúng.', 401)
    );

    const alertEl = await screen.findByRole('alert');
    expect(alertEl).toHaveTextContent('Email, số điện thoại hoặc mật khẩu không đúng.');
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();

    // Second attempt succeeds -> unsafe external `next` MUST redirect to `/`
    signInSpy.mockResolvedValueOnce(sampleSnapshot);
    fireEvent.click(screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }));
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/');
    });
  });

  it('rejects open-redirect and auth-loop targets cleanly and translates rate-limit/outage errors honestly', () => {
    expect(resolveSafePostLoginPath('/profile?tab=info')).toBe('/profile?tab=info');
    expect(resolveSafePostLoginPath('/showtimes/st-1/seats?cinema=CGV')).toBe('/showtimes/st-1/seats?cinema=CGV');
    expect(resolveSafePostLoginPath('https://evil.example/phish')).toBe('/');
    expect(resolveSafePostLoginPath('//evil.example/phish')).toBe('/');
    expect(resolveSafePostLoginPath('/%2f/evil.example')).toBe('/');
    expect(resolveSafePostLoginPath('javascript:alert(1)')).toBe('/');
    expect(resolveSafePostLoginPath('/auth/login?next=/profile')).toBe('/');
    expect(resolveSafePostLoginPath('/auth/register')).toBe('/');

    expect(
      mapLoginErrorToVietnamese(new AuthClientError(AuthErrorCode.AUTH_RATE_LIMITED, 'Limited', 429, 900))
    ).toContain('15 phút');
    expect(
      mapLoginErrorToVietnamese(new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Down', 503))
    ).toContain('gián đoạn');
    expect(
      mapLoginErrorToVietnamese(new AuthClientError(AuthErrorCode.AUTH_BUSY, 'Busy', 429, 1))
    ).toContain('giây lát');
  });

  it('applies Sakuga attributes across secondary buttons, inputs, and primary CTA while keeping exit links plain and toggling rememberMe safely in JSDOM', async () => {
    const signInSpy = vi.spyOn(authClient, 'signInIdentifier').mockResolvedValueOnce(sampleSnapshot);

    render(<AuthMotionScope><LoginView /></AuthMotionScope>);

    const googleBtn = screen.getByRole('button', { name: /Tiếp tục với Google/i });
    const appleBtn = screen.getByRole('button', { name: /Tiếp tục với Apple/i });
    const eyeBtn = screen.getByRole('button', { name: /Hiển thị mật khẩu/i });
    const submitBtn = screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i });
    const identifierInput = screen.getByLabelText(/Email hoặc Số điện thoại/i);
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i);
    const backLink = screen.getByTestId('subnav-back-btn');
    const forgotLink = screen.getByRole('link', { name: /Quên mật khẩu/i });
    const exploreLink = screen.getByRole('link', { name: /Khám phá phim & lịch chiếu/i });

    expect(googleBtn).toHaveAttribute('data-sakuga-button');
    expect(appleBtn).toHaveAttribute('data-sakuga-button');
    expect(eyeBtn).toHaveAttribute('data-sakuga-button');
    expect(identifierInput).toHaveAttribute('data-sakuga-input');
    expect(passwordInput).toHaveAttribute('data-sakuga-input');
    expect(submitBtn).toHaveAttribute('data-sakuga-primary-button');

    expect(submitBtn).not.toHaveAttribute('data-sakuga-button');
    expect(identifierInput).not.toHaveAttribute('data-sakuga-button');
    expect(passwordInput).not.toHaveAttribute('data-sakuga-button');
    expect(backLink).not.toHaveAttribute('data-sakuga-button');
    expect(backLink).not.toHaveAttribute('data-sakuga-primary-button');
    expect(forgotLink).not.toHaveAttribute('data-sakuga-button');
    expect(forgotLink).not.toHaveAttribute('data-sakuga-primary-button');
    expect(exploreLink).not.toHaveAttribute('data-sakuga-button');
    expect(exploreLink).not.toHaveAttribute('data-sakuga-primary-button');
    expect(document.querySelector('[data-sakuga-auth-canvas]')).not.toBeNull();

    const rememberCheckbox = screen.getByRole('checkbox', {
      name: /Ghi nhớ đăng nhập trên thiết bị này/i,
    }) as HTMLInputElement;
    expect(rememberCheckbox.checked).toBe(false);
    fireEvent.click(rememberCheckbox);
    expect(rememberCheckbox.checked).toBe(true);

    fireEvent.change(identifierInput, { target: { value: 'member@cinora.vn' } });
    fireEvent.change(passwordInput, { target: { value: 'secret-pass-99' } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(signInSpy).toHaveBeenCalledWith({
        identifier: 'member@cinora.vn',
        password: 'secret-pass-99',
        rememberMe: true,
      });
    });
  });

  it('PR-30-R06: shows confirmed notice only for one-time confirmed transition, shows uncertain notice for timeout, ignores forged ?notice query, and never replays after refresh/submit', async () => {
    // 1. Arbitrary ?notice=password-changed URL query MUST NOT show confirmed success banner
    currentSearchParams = new URLSearchParams('notice=password-changed');
    render(<LoginView />);
    expect(screen.queryByTestId('login-password-changed-notice')).toBeNull();
    expect(screen.queryByTestId('login-password-change-uncertain-notice')).toBeNull();
    cleanup();
    currentSearchParams = new URLSearchParams();

    // 2. Confirmed password change transition displays green confirmation once, clears on submit, and does NOT replay on refresh/remount
    publishAuthTransitionNotice('PASSWORD_CHANGED_CONFIRMED');
    vi.spyOn(authClient, 'signInIdentifier').mockRejectedValueOnce(
      new AuthClientError(AuthErrorCode.INVALID_CREDENTIALS, 'Sai thông tin', 401)
    );

    const firstRender = render(<LoginView />);
    const notice = await screen.findByTestId('login-password-changed-notice');
    expect(notice).toHaveTextContent(/Đã đổi mật khẩu thành công/i);
    expect(screen.queryByTestId('login-password-change-uncertain-notice')).toBeNull();

    // Simulated refresh / remount MUST NOT replay confirmed banner
    firstRender.unmount();
    render(<LoginView />);
    expect(screen.queryByTestId('login-password-changed-notice')).toBeNull();
    cleanup();

    // Subsequent login attempt also clears banner
    publishAuthTransitionNotice('PASSWORD_CHANGED_CONFIRMED');
    render(<LoginView />);
    expect(await screen.findByTestId('login-password-changed-notice')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Email hoặc Số điện thoại/i), { target: { value: 'member@cinora.vn' } });
    fireEvent.change(screen.getByLabelText(/^Mật khẩu$/i), { target: { value: 'wrong-pass-attempt' } });
    fireEvent.click(screen.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }));

    await screen.findByTestId('login-error-alert');
    expect(screen.queryByTestId('login-password-changed-notice')).toBeNull();
    cleanup();

    // 3. Uncertain timeout transition displays neutral/warning guidance and NEVER confirmed-success copy
    publishAuthTransitionNotice('PASSWORD_CHANGE_UNCERTAIN');
    render(<LoginView />);
    const uncertainNotice = await screen.findByTestId('login-password-change-uncertain-notice');
    expect(uncertainNotice).toHaveTextContent(/chưa thể xác nhận kết quả/i);
    expect(uncertainNotice).not.toHaveTextContent(/Đã đổi mật khẩu thành công/i);
    expect(screen.queryByTestId('login-password-changed-notice')).toBeNull();
  });
});
