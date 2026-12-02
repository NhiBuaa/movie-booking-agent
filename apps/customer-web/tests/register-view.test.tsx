import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  CustomerRegistrationErrorCode,
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
} from '@platform/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegistrationClientError, authClient } from '../src/lib/auth-client.ts';
import { AuthMotionScope } from '../src/features/auth/components/AuthMotionScope.tsx';
import { RegisterView } from '../src/features/auth/components/RegisterView.tsx';
import { RegistrationSuccessView } from '../src/features/auth/components/RegistrationSuccessView.tsx';

vi.mock('next/navigation', () => ({
  usePathname: () => '/auth/register',
}));

describe('A-01 (007) RegisterView, PasswordGuideIndicator, Sakuga gating & RegistrationSuccessView', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('starts empty, uses NFC password guide instead of 3-bar meter, and attaches Sakuga only to allowed buttons & checkbox', () => {
    const { container } = render(<AuthMotionScope><RegisterView /></AuthMotionScope>);

    const fullNameInput = screen.getByLabelText(/Họ và tên/i) as HTMLInputElement;
    const phoneInput = screen.getByLabelText(/Số điện thoại \(tùy chọn\)/i) as HTMLInputElement;
    const emailInput = screen.getByLabelText(/Địa chỉ Email/i) as HTMLInputElement;
    const passwordInput = screen.getByLabelText(/^Mật khẩu khởi tạo$/i) as HTMLInputElement;
    const confirmInput = screen.getByLabelText(/^Xác nhận mật khẩu$/i) as HTMLInputElement;
    const termsCheckbox = screen.getByRole('checkbox', {
      name: /Điều khoản dịch vụ.*Chính sách bảo mật/i,
    }) as HTMLInputElement;
    const submitBtn = screen.getByRole('button', { name: /TẠO TÀI KHOẢN CINEMEMBER NGAY/i });
    const googleBtn = screen.getByRole('button', { name: /Tiếp tục với Google/i });
    const appleBtn = screen.getByRole('button', { name: /Tiếp tục với Apple/i });
    const eyeBtn1 = screen.getByRole('button', { name: /Hiển thị mật khẩu khởi tạo/i });
    const eyeBtn2 = screen.getByRole('button', { name: /Hiển thị mật khẩu xác nhận/i });

    expect(fullNameInput.value).toBe('');
    expect(phoneInput.value).toBe('');
    expect(phoneInput.required).toBe(false);
    expect(emailInput.value).toBe('');
    expect(passwordInput.value).toBe('');
    expect(passwordInput.type).toBe('password');
    expect(confirmInput.value).toBe('');
    expect(confirmInput.type).toBe('password');
    expect(termsCheckbox.checked).toBe(false);

    // Non-nested links inside label for accessibility
    expect(document.querySelector('label[for="reg-terms"] a')).toBeNull();

    // Confirm and Input have their own motion bindings. SSO and eye toggles remain Secondary.
    expect(googleBtn).toHaveAttribute('data-sakuga-button');
    expect(appleBtn).toHaveAttribute('data-sakuga-button');
    expect(eyeBtn1).toHaveAttribute('data-sakuga-button');
    expect(eyeBtn2).toHaveAttribute('data-sakuga-button');
    expect(submitBtn).not.toHaveAttribute('data-sakuga-button');
    expect(submitBtn).toHaveAttribute('data-sakuga-confirm');
    for (const field of [fullNameInput, phoneInput, emailInput, passwordInput, confirmInput]) {
      expect(field).toHaveAttribute('data-sakuga-input');
    }
    expect(fullNameInput).not.toHaveAttribute('data-sakuga-button');
    expect(phoneInput).not.toHaveAttribute('data-sakuga-button');
    expect(emailInput).not.toHaveAttribute('data-sakuga-button');
    expect(passwordInput).not.toHaveAttribute('data-sakuga-button');
    expect(confirmInput).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: /Đăng nhập ngay/i })).not.toHaveAttribute(
      'data-sakuga-button'
    );
    expect(screen.getByRole('link', { name: /Đăng nhập ngay/i })).not.toHaveAttribute(
      'data-sakuga-primary-button'
    );
    expect(
      screen.getByRole('link', { name: /Tiếp tục với tư cách Khách/i })
    ).not.toHaveAttribute('data-sakuga-button');
    expect(
      screen.getByRole('link', { name: /Tiếp tục với tư cách Khách/i })
    ).not.toHaveAttribute('data-sakuga-primary-button');
    expect(container.querySelector('[data-sakuga-checkbox-canvas]')).not.toBeNull();
    expect(container.querySelector('[data-sakuga-auth-canvas]')).not.toBeNull();

    // Live NFC length indicator replaces legacy 3-bar strength meter
    const guide = screen.getByTestId('password-guide-indicator');
    expect(guide).toBeInTheDocument();
    expect(screen.getByTestId('password-nfc-counter')).toHaveTextContent('0 / 128 ký tự (NFC)');

    // Test decomposed Vietnamese NFD passphrase (17 NFC chars with spaces preserved)
    const decomposedPassphrase = 'Cà phê Sài Gòn 2026'.normalize('NFD');
    fireEvent.change(passwordInput, { target: { value: decomposedPassphrase } });
    expect(screen.getByTestId('password-nfc-counter')).toHaveTextContent('19 / 128 ký tự (NFC)');
    expect(guide).toHaveTextContent(/Độ dài mật khẩu đạt chuẩn/i);

    fireEvent.change(confirmInput, { target: { value: decomposedPassphrase.normalize('NFC') } });
    expect(screen.getByTestId('confirm-password-feedback')).toHaveTextContent(
      /Mật khẩu xác nhận đã khớp/i
    );

    // Honest SSO notice on click
    fireEvent.click(googleBtn);
    expect(screen.getByTestId('sso-placeholder-notice')).toHaveTextContent(/chưa được kích hoạt/i);

    // Toggle both password eye buttons
    fireEvent.click(eyeBtn1);
    expect(passwordInput.type).toBe('text');
    fireEvent.click(eyeBtn2);
    expect(confirmInput.type).toBe('text');
  });

  it('submits cleanly with blank optional phone without stripping password spaces and renders unified neutral success view', async () => {
    const registerSpy = vi.spyOn(authClient, 'registerCustomer').mockResolvedValueOnce({
      success: true,
      message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
    });

    render(<RegisterView />);

    fireEvent.change(screen.getByLabelText(/Họ và tên/i), { target: { value: '  Nguyễn Minh Anh  ' } });
    fireEvent.change(screen.getByLabelText(/Địa chỉ Email/i), { target: { value: 'MinhAnh@Example.com' } });
    // Password intentionally has trailing space to verify no client trimming
    fireEvent.change(screen.getByLabelText(/^Mật khẩu khởi tạo$/i), {
      target: { value: 'Cinora Passphrase  ' },
    });
    fireEvent.change(screen.getByLabelText(/^Xác nhận mật khẩu$/i), {
      target: { value: 'Cinora Passphrase  ' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: /Điều khoản dịch vụ.*Chính sách bảo mật/i })
    );
    fireEvent.click(screen.getByRole('button', { name: /TẠO TÀI KHOẢN CINEMEMBER NGAY/i }));

    await waitFor(() => {
      expect(screen.getByTestId('registration-success-view')).toBeInTheDocument();
    });

    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(registerSpy).toHaveBeenCalledWith({
      fullName: '  Nguyễn Minh Anh  ',
      email: 'MinhAnh@Example.com',
      password: 'Cinora Passphrase  ',
    });

    const successMsg = screen.getByTestId('registration-success-message');
    expect(successMsg).toHaveTextContent(UNIFIED_REGISTRATION_SUCCESS_MESSAGE);
    expect(successMsg.textContent).not.toContain('MinhAnh@Example.com');
    expect(screen.getByRole('link', { name: 'Quay về đăng nhập' })).toHaveAttribute(
      'href',
      '/auth/login'
    );
    expect(screen.getByRole('link', { name: 'Khôi phục mật khẩu' })).toHaveAttribute(
      'href',
      '/auth/forgot-password'
    );
    const resendBtn = screen.getByTestId('resend-verification-btn');
    expect(resendBtn).not.toBeDisabled();
    expect(resendBtn).toHaveAttribute('data-sakuga-button');
    expect(screen.getByTestId('go-verify-email-link')).toHaveAttribute('href', '/auth/verify-email');
    expect(screen.queryByTestId('resend-unavailable-notice')).toBeNull();
    expect(screen.getByTestId('registration-success-view')).not.toHaveAttribute('aria-live');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Yêu cầu đăng ký đã được tiếp nhận/i })).toHaveFocus();
    });
  });

  it('keeps form active and displays honest errors on 503 outage, 400 blocklist, or 429 rate-limit', async () => {
    const registerSpy = vi
      .spyOn(authClient, 'registerCustomer')
      .mockRejectedValueOnce(
        new RegistrationClientError(
          CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
          'Hệ thống bảo trì',
          503
        )
      )
      .mockRejectedValueOnce(
        new RegistrationClientError(
          CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST,
          'Mật khẩu này quá phổ biến hoặc đã từng bị lộ.',
          400,
          { password: 'Mật khẩu này quá phổ biến hoặc đã từng bị lộ.' }
        )
      )
      .mockRejectedValueOnce(
        new RegistrationClientError(
          CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
          'Quá nhiều yêu cầu',
          429,
          undefined,
          900
        )
      );

    render(<RegisterView />);

    fireEvent.change(screen.getByLabelText(/Họ và tên/i), { target: { value: 'Trần Bảo' } });
    fireEvent.change(screen.getByLabelText(/Số điện thoại \(tùy chọn\)/i), {
      target: { value: '0912 345 678' },
    });
    fireEvent.change(screen.getByLabelText(/Địa chỉ Email/i), { target: { value: 'bao@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Mật khẩu khởi tạo$/i), {
      target: { value: 'CinoraPassphrase2026!' },
    });
    fireEvent.change(screen.getByLabelText(/^Xác nhận mật khẩu$/i), {
      target: { value: 'CinoraPassphrase2026!' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: /Điều khoản dịch vụ.*Chính sách bảo mật/i })
    );

    const submitBtn = screen.getByRole('button', { name: /TẠO TÀI KHOẢN CINEMEMBER NGAY/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByTestId('register-error-alert')).toHaveTextContent(/tạm thời không khả dụng/i);
    });
    expect(screen.queryByTestId('registration-success-view')).toBeNull();
    expect(registerSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ phone: '0912345678' })
    );

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByTestId('register-error-alert')).toHaveTextContent(/quá phổ biến/i);
    });

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByTestId('register-error-alert')).toHaveTextContent(/15 phút/i);
    });
  });

  it('renders Case 1/2/3 resend button states consistently without revealing account existence', () => {
    const { rerender } = render(<RegistrationSuccessView resendCapability="available" />);
    const availableBtn = screen.getByTestId('resend-verification-btn');
    expect(availableBtn).toBeEnabled();
    expect(availableBtn).toHaveAttribute('data-sakuga-button');

    rerender(<RegistrationSuccessView resendCapability="cooldown" cooldownSeconds={45} />);
    const cooldownBtn = screen.getByTestId('resend-verification-btn');
    expect(cooldownBtn).toBeDisabled();
    expect(cooldownBtn).not.toHaveAttribute('data-sakuga-button');
    expect(cooldownBtn).toHaveTextContent(/chờ 45s/i);
  });

  it('assigns Primary to OTP entry and Secondary to the other receipt actions', () => {
    render(<RegistrationSuccessView resendCapability="available" />);

    const otp = screen.getByRole('link', { name: 'Nhập mã OTP xác minh email' });
    expect(otp).toHaveAttribute('data-sakuga-confirm');
    expect(otp).not.toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: 'Quay về đăng nhập' })).toHaveAttribute('data-sakuga-button');
    expect(screen.getByRole('link', { name: 'Khôi phục mật khẩu' })).toHaveAttribute('data-sakuga-button');
    expect(screen.getByTestId('resend-verification-btn')).toHaveAttribute('data-sakuga-button');
  });
});
