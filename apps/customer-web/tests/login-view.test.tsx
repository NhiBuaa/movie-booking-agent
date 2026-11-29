import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthErrorCode, SessionMode, AccountStatus, type AuthSnapshot } from '@platform/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthClientError, authClient } from '../src/lib/auth-client.ts';
import { LoginView } from '../src/features/auth/components/LoginView.tsx';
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
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('starts with empty email/password, unchecked rememberMe, and removes fake social/phone/guest booking buttons', () => {
    render(<LoginView />);

    const emailInput = screen.getByLabelText(/Địa chỉ email/i) as HTMLInputElement;
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i) as HTMLInputElement;
    const rememberCheckbox = screen.getByRole('checkbox', {
      name: /Ghi nhớ đăng nhập trên thiết bị này/i,
    }) as HTMLInputElement;

    expect(emailInput.value).toBe('');
    expect(emailInput.type).toBe('email');
    expect(emailInput.getAttribute('autocomplete')).toBe('username');

    expect(passwordInput.value).toBe('');
    expect(passwordInput.type).toBe('password');
    expect(passwordInput.hasAttribute('minlength')).toBe(false);

    expect(rememberCheckbox.checked).toBe(false);

    expect(screen.queryByRole('button', { name: /Google/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Apple/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Đặt vé nhanh/i })).toBeNull();
    expect(screen.queryByText(/Số điện thoại/i)).toBeNull();
  });

  it('toggles password visibility, supports paste/autofill whitespace on email without trimming password, and redirects only to validated safe in-app destinations', async () => {
    currentSearchParams = new URLSearchParams('next=%2Fshowtimes%2Fst-7%3Ftab%3Dseats');
    const signInSpy = vi.spyOn(authClient, 'signInEmail').mockResolvedValueOnce(sampleSnapshot);

    render(<LoginView />);

    const emailInput = screen.getByLabelText(/Địa chỉ email/i);
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i) as HTMLInputElement;
    const toggleBtn = screen.getByRole('button', { name: /Hiển thị mật khẩu/i });

    fireEvent.click(toggleBtn);
    expect(passwordInput.type).toBe('text');
    expect(screen.getByRole('button', { name: /Ẩn mật khẩu/i })).toBeInTheDocument();

    // Pasted email has outer whitespace/uppercase; legacy 8-char password has trailing space that MUST NOT be trimmed
    fireEvent.change(emailInput, { target: { value: '  Verified@Test.Cinora.Local  ' } });
    fireEvent.change(passwordInput, { target: { value: 'abc123! ' } });

    const submitBtn = screen.getByRole('button', { name: /Đăng nhập/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(signInSpy).toHaveBeenCalledTimes(1);
    });
    expect(signInSpy).toHaveBeenCalledWith({
      email: 'verified@test.cinora.local',
      password: 'abc123! ',
      rememberMe: false,
    });
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/showtimes/st-7?tab=seats');
    });
  });

  it('falls back to Discovery (/) for unsafe external or loop next parameters and renders accessible inline error alerts', async () => {
    currentSearchParams = new URLSearchParams('next=https://evil.example/steal');
    let rejectFn: ((reason: unknown) => void) | undefined;
    const signInSpy = vi.spyOn(authClient, 'signInEmail').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFn = reject;
        })
    );

    render(<LoginView />);

    const emailInput = screen.getByLabelText(/Địa chỉ email/i);
    const passwordInput = screen.getByLabelText(/^Mật khẩu$/i);
    fireEvent.change(emailInput, { target: { value: 'user@cinora.local' } });
    fireEvent.change(passwordInput, { target: { value: 'wrong-pass-123' } });

    const submitBtn = screen.getByRole('button', { name: /Đăng nhập/i });
    fireEvent.click(submitBtn);

    // Loading state disabled immediately
    expect(submitBtn).toBeDisabled();

    rejectFn?.(new AuthClientError(AuthErrorCode.INVALID_CREDENTIALS, 'Email hoặc mật khẩu không đúng.', 401));

    const alertEl = await screen.findByRole('alert');
    expect(alertEl).toHaveTextContent('Email hoặc mật khẩu không đúng.');
    expect(pushMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();

    // Second attempt succeeds -> unsafe external `next` MUST redirect to `/`
    signInSpy.mockResolvedValueOnce(sampleSnapshot);
    fireEvent.click(screen.getByRole('button', { name: /Đăng nhập/i }));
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
});
