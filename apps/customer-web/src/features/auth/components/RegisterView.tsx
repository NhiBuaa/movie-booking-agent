'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, CheckCircle2, Eye, Info } from 'lucide-react';
import { authClient } from '../../../lib/auth-client.ts';
import {
  createSakugaCheckboxController,
  type SakugaCheckboxController,
} from '../../../components/motion/sakuga-checkbox.ts';
import {
  mapRegistrationErrorToUi,
  type RegistrationFieldErrors,
  type RegistrationFieldKey,
  validateRegistrationFormClient,
} from '../model/register-utils.ts';
import { useVerificationEmailHandoff } from '../model/verification-email-handoff.tsx';
import { AuthStageFrame, useInAuthTabsShell } from './AuthTabsShell.tsx';
import { PasswordGuideIndicator } from './PasswordGuideIndicator.tsx';
import { RegistrationSuccessView } from './RegistrationSuccessView.tsx';
import styles from '../styles/auth.module.css';

export const RegisterView: React.FC = () => {
  const inShell = useInAuthTabsShell();
  const verificationEmailHandoff = useVerificationEmailHandoff();
  const errorAlertId = useId();
  const statusId = useId();
  const checkboxBoxRef = useRef<HTMLSpanElement | null>(null);
  const checkboxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const checkboxControllerRef = useRef<SakugaCheckboxController | null>(null);
  const pointerToggleRef = useRef(false);

  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [isLoading, setIsLoading] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<RegistrationFieldErrors>({});
  const [ssoNotice, setSsoNotice] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [submittedEmail, setSubmittedEmail] = useState<string>('');
  const [resendCooldown, setResendCooldown] = useState<number>(0);
  const [isResendingVerification, setIsResendingVerification] = useState<boolean>(false);
  const [resendStatusMessage, setResendStatusMessage] = useState<string | null>(null);
  const [resendErrorMessage, setResendErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    const canvas = checkboxCanvasRef.current;
    const box = checkboxBoxRef.current;
    if (!canvas || !box) return;

    const controller = createSakugaCheckboxController(canvas, box);
    checkboxControllerRef.current = controller;
    return () => {
      checkboxControllerRef.current = null;
      controller.dispose();
    };
  }, [successMessage]);

  const clearFieldError = (field: RegistrationFieldKey) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[field];
        return next;
      });
    }
    if (globalError) {
      setGlobalError(null);
    }
  };

  const handleTermsChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const nextChecked = event.target.checked;
    const triggeredByPointer = pointerToggleRef.current;
    pointerToggleRef.current = false;
    setAcceptedTerms(nextChecked);
    clearFieldError('terms');
    if (triggeredByPointer) {
      checkboxControllerRef.current?.trigger(nextChecked);
    }
  };

  const handleSsoPlaceholderClick = (provider: 'Google' | 'Apple') => {
    setSsoNotice(
      `Đăng ký nhanh qua ${provider} hiện chưa được kích hoạt ở phiên bản này. Vui lòng tạo tài khoản bằng Email và mật khẩu bên dưới.`
    );
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isLoading) return;

    const clientCheck = validateRegistrationFormClient({
      fullName,
      phone,
      email,
      password,
      confirmPassword,
      acceptedTerms,
    });

    if (!clientCheck.valid) {
      setFieldErrors(clientCheck.fieldErrors);
      setGlobalError(clientCheck.summaryMessage ?? 'Vui lòng kiểm tra lại thông tin đăng ký.');
      return;
    }

    setGlobalError(null);
    setFieldErrors({});
    setSsoNotice(null);
    setIsLoading(true);

    try {
      const response = await authClient.registerCustomer({
        fullName,
        email,
        password,
        ...(clientCheck.compactedPhone !== undefined ? { phone: clientCheck.compactedPhone } : {}),
      });
      setPassword('');
      setConfirmPassword('');
      setSubmittedEmail(email.trim().toLowerCase());
      setResendStatusMessage(null);
      setResendErrorMessage(null);
      setResendCooldown(0);
      setSuccessMessage(response.message);
    } catch (error) {
      const mapped = mapRegistrationErrorToUi(error);
      setFieldErrors(mapped.fieldErrors);
      setGlobalError(mapped.summaryMessage);
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (!submittedEmail || isResendingVerification || resendCooldown > 0) return;
    setIsResendingVerification(true);
    setResendStatusMessage(null);
    setResendErrorMessage(null);
    try {
      const res = await authClient.requestVerificationEmail({ email: submittedEmail });
      if (!res.ok) {
        setResendErrorMessage(res.message);
        if (res.retryAfterSeconds) {
          setResendCooldown(res.retryAfterSeconds);
        }
        return;
      }
      setResendStatusMessage(res.data.message);
      setResendCooldown(res.data.cooldownSeconds);
    } finally {
      setIsResendingVerification(false);
    }
  };

  const hasConfirmTyped = confirmPassword.length > 0;
  const passwordsMatch =
    hasConfirmTyped && confirmPassword.normalize('NFC') === password.normalize('NFC');

  const content = successMessage !== null ? (
    <RegistrationSuccessView
      message={successMessage}
      resendCapability={resendCooldown > 0 ? 'cooldown' : 'available'}
      cooldownSeconds={resendCooldown}
      isResending={isResendingVerification}
      resendStatusMessage={resendStatusMessage}
      resendErrorMessage={resendErrorMessage}
      onResendClick={handleResendVerification}
      onVerifyNavigate={() => {
        if (verificationEmailHandoff) verificationEmailHandoff.current = submittedEmail;
      }}
    />
  ) : (
    <>
      <h1 className={styles.srOnly}>Đăng ký tài khoản CineMember</h1>

      {/* Social SSO Buttons (Sakuga Button – Secondary; honest placeholder notice without forged OAuth) */}
      <div className={styles.socialButtonsRow}>
        <button
          type="button"
          data-sakuga-button
          className={styles.socialBtn}
          onClick={() => handleSsoPlaceholderClick('Google')}
        >
          <img src="/icons/google.svg" alt="" width={16} height={16} aria-hidden="true" />
          <span>Tiếp tục với Google</span>
        </button>
        <button
          type="button"
          data-sakuga-button
          className={styles.socialBtn}
          onClick={() => handleSsoPlaceholderClick('Apple')}
        >
          <img src="/icons/apple.svg" alt="" width={16} height={16} aria-hidden="true" />
          <span>Tiếp tục với Apple</span>
        </button>
      </div>

      {ssoNotice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="sso-placeholder-notice"
          className={styles.infoNotice}
        >
          <Info size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{ssoNotice}</span>
        </div>
      )}

      <div className={styles.dividerRow}>
        <span className={styles.dividerLine} aria-hidden="true" />
        <span>Hoặc đăng ký bằng Email</span>
        <span className={styles.dividerLine} aria-hidden="true" />
      </div>

      {globalError && (
        <div
          id={errorAlertId}
          data-testid="register-error-alert"
          role="alert"
          aria-live="assertive"
          className={styles.errorAlert}
        >
          <AlertCircle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{globalError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className={styles.form} noValidate>
        <div className={styles.inputGroup}>
          <label htmlFor="reg-full-name" className={styles.label}>
            Họ và tên
          </label>
          <div className={styles.inputWrapper}>
            <input
              id="reg-full-name"
              name="fullName"
              type="text"
              autoComplete="name"
              maxLength={100}
              className={`${styles.inputField} ${fieldErrors.fullName ? styles.inputFieldError : ''}`}
              data-sakuga-input=""
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value);
                clearFieldError('fullName');
              }}
              placeholder="Ví dụ: Nguyễn Minh Anh"
              aria-invalid={Boolean(fieldErrors.fullName)}
              aria-describedby={fieldErrors.fullName ? 'reg-full-name-error' : undefined}
              required
            />
          </div>
          {fieldErrors.fullName && (
            <p id="reg-full-name-error" className={styles.fieldErrorText}>
              {fieldErrors.fullName}
            </p>
          )}
        </div>

        <div className={styles.inputRowTwoCol}>
          <div className={styles.inputGroup}>
            <label htmlFor="reg-phone" className={styles.label}>
              Số điện thoại (tùy chọn)
            </label>
            <div className={styles.inputWrapper}>
              <input
                id="reg-phone"
                name="phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                className={`${styles.inputField} ${fieldErrors.phone ? styles.inputFieldError : ''}`}
                data-sakuga-input=""
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  clearFieldError('phone');
                }}
                placeholder="0912 345 678"
                aria-invalid={Boolean(fieldErrors.phone)}
                aria-describedby={fieldErrors.phone ? 'reg-phone-error' : undefined}
              />
            </div>
            {fieldErrors.phone && (
              <p id="reg-phone-error" className={styles.fieldErrorText}>
                {fieldErrors.phone}
              </p>
            )}
          </div>

          <div className={styles.inputGroup}>
            <label htmlFor="reg-email" className={styles.label}>
              Địa chỉ Email
            </label>
            <div className={styles.inputWrapper}>
              <input
                id="reg-email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className={`${styles.inputField} ${fieldErrors.email ? styles.inputFieldError : ''}`}
                data-sakuga-input=""
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearFieldError('email');
                }}
                placeholder="ban@example.com"
                aria-invalid={Boolean(fieldErrors.email)}
                aria-describedby={fieldErrors.email ? 'reg-email-error' : undefined}
                required
              />
            </div>
            {fieldErrors.email && (
              <p id="reg-email-error" className={styles.fieldErrorText}>
                {fieldErrors.email}
              </p>
            )}
          </div>
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="reg-password" className={styles.label}>
            Mật khẩu khởi tạo
          </label>
          <div className={styles.inputWrapper}>
            <input
              id="reg-password"
              data-sakuga-mask
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              className={`${styles.inputField} ${styles.inputFieldWithToggle} ${
                fieldErrors.password ? styles.inputFieldError : ''
              }`}
              data-sakuga-input=""
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                clearFieldError('password');
              }}
              placeholder="Tối thiểu 15 ký tự hoặc cụm từ bảo mật"
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={fieldErrors.password ? 'reg-password-error' : undefined}
              required
            />
            <span className={styles.eyeBtnSlot}>
              <button
                type="button"
                data-sakuga-button
                className={styles.eyeBtn}
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Ẩn mật khẩu khởi tạo' : 'Hiển thị mật khẩu khởi tạo'}
                aria-pressed={showPassword}
              >
                {showPassword ? (
                  <Eye size={20} color="#8f8f8f" aria-hidden="true" />
                ) : (
                  <img
                    src="/icons/auth-eye-slash.svg"
                    alt=""
                    width={24}
                    height={24}
                    aria-hidden="true"
                  />
                )}
              </button>
            </span>
          </div>
          {fieldErrors.password && (
            <p id="reg-password-error" className={styles.fieldErrorText}>
              {fieldErrors.password}
            </p>
          )}
          <PasswordGuideIndicator password={password} />
        </div>

        <div className={styles.inputGroup}>
          <label htmlFor="reg-confirm-password" className={styles.label}>
            Xác nhận mật khẩu
          </label>
          <div className={styles.inputWrapper}>
            <input
              id="reg-confirm-password"
              data-sakuga-mask
              name="confirmPassword"
              type={showConfirmPassword ? 'text' : 'password'}
              autoComplete="new-password"
              className={`${styles.inputField} ${styles.inputFieldWithToggle} ${
                fieldErrors.confirmPassword ? styles.inputFieldError : ''
              }`}
              data-sakuga-input=""
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                clearFieldError('confirmPassword');
              }}
              placeholder="Nhập lại mật khẩu vừa tạo"
              aria-invalid={Boolean(fieldErrors.confirmPassword)}
              aria-describedby={
                fieldErrors.confirmPassword ? 'reg-confirm-password-error' : undefined
              }
              required
            />
            <span className={styles.eyeBtnSlot}>
              <button
                type="button"
                data-sakuga-button
                className={styles.eyeBtn}
                onClick={() => setShowConfirmPassword((prev) => !prev)}
                aria-label={
                  showConfirmPassword ? 'Ẩn mật khẩu xác nhận' : 'Hiển thị mật khẩu xác nhận'
                }
                aria-pressed={showConfirmPassword}
              >
                {showConfirmPassword ? (
                  <Eye size={20} color="#8f8f8f" aria-hidden="true" />
                ) : (
                  <img
                    src="/icons/auth-eye-slash.svg"
                    alt=""
                    width={24}
                    height={24}
                    aria-hidden="true"
                  />
                )}
              </button>
            </span>
          </div>

          {hasConfirmTyped && (
            <p
              data-testid="confirm-password-feedback"
              className={`${styles.matchFeedback} ${
                passwordsMatch ? styles.matchSuccess : styles.matchError
              }`}
            >
              {passwordsMatch ? (
                <>
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>Mật khẩu xác nhận đã khớp</span>
                </>
              ) : (
                <>
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>Mật khẩu xác nhận chưa khớp</span>
                </>
              )}
            </p>
          )}
          {fieldErrors.confirmPassword && (
            <p id="reg-confirm-password-error" className={styles.fieldErrorText}>
              {fieldErrors.confirmPassword}
            </p>
          )}
        </div>

        <div className={styles.inputGroup}>
          <div className={styles.termsCheckboxRow}>
            <label
              htmlFor="reg-terms"
              className={styles.checkboxLabel}
              onPointerDown={(e) => {
                if (e.isPrimary && (e.pointerType !== 'mouse' || e.button === 0)) {
                  pointerToggleRef.current = true;
                }
              }}
              onPointerCancel={() => {
                pointerToggleRef.current = false;
              }}
            >
              <span className={styles.checkboxControlWrap}>
                <input
                  id="reg-terms"
                  name="acceptedTerms"
                  type="checkbox"
                  className={styles.sakugaCheckboxInput}
                  checked={acceptedTerms}
                  aria-labelledby="reg-terms-prefix reg-terms-links"
                  aria-invalid={Boolean(fieldErrors.terms)}
                  aria-describedby={fieldErrors.terms ? 'reg-terms-error' : undefined}
                  onChange={handleTermsChange}
                  onKeyDown={() => {
                    pointerToggleRef.current = false;
                  }}
                  onBlur={() => {
                    pointerToggleRef.current = false;
                  }}
                />
                <span ref={checkboxBoxRef} className={styles.sakugaCheckboxBox} aria-hidden="true">
                  <svg viewBox="0 0 20 20" aria-hidden="true">
                    <path d="M3.5 10.5l4.5 4.5 8.5-10" />
                  </svg>
                </span>
              </span>
              <span id="reg-terms-prefix" className={styles.termsConsentText}>
                Tôi đồng ý với
              </span>
            </label>
            <span id="reg-terms-links" className={styles.termsConsentLinks}>
              <Link href="/help" className={styles.termsInlineLink}>
                Điều khoản dịch vụ
              </Link>{' '}
              và{' '}
              <Link href="/help" className={styles.termsInlineLink}>
                Chính sách bảo mật
              </Link>{' '}
              của Cinoragent.
            </span>
          </div>
          {fieldErrors.terms && (
            <p id="reg-terms-error" className={styles.fieldErrorText}>
              {fieldErrors.terms}
            </p>
          )}
        </div>

        <button
          type="submit"
          className={styles.submitBtn}
          data-sakuga-confirm=""
          disabled={isLoading}
          aria-describedby={isLoading ? statusId : undefined}
        >
          <span>{isLoading ? 'Đang xử lý đăng ký...' : 'TẠO TÀI KHOẢN CINEMEMBER NGAY'}</span>
        </button>

        {isLoading && (
          <p id={statusId} role="status" aria-live="polite" className={styles.strengthText}>
            Đang gửi yêu cầu tạo tài khoản và kiểm tra an toàn mật khẩu...
          </p>
        )}
      </form>

      <div className={styles.switchAuthRow}>
        <span>Đã có tài khoản?</span>
        <Link href="/auth/login" className={styles.switchAuthLink}>
          Đăng nhập ngay
        </Link>
      </div>

      <div className={styles.guestRecoveryBox}>
        <span className={styles.guestRecoveryTitle}>
          Bạn muốn trải nghiệm đặt vé nhanh trước khi tạo tài khoản?
        </span>
        <Link href="/" className={styles.guestBtn}>
          Tiếp tục với tư cách Khách (Đặt vé nhanh)
        </Link>
      </div>

      <canvas
        ref={checkboxCanvasRef}
        className={styles.sakugaCheckboxCanvas}
        width={0}
        height={0}
        data-sakuga-checkbox-canvas
        aria-hidden="true"
      />
    </>
  );

  if (inShell) return content;

  return (
    <AuthStageFrame
      activeTab="register"
      backHref="/auth/login"
      backLabel="Quay lại Đăng nhập"
      breadcrumbCurrent="Xác thực & Tài khoản người dùng"
    >
      {content}
    </AuthStageFrame>
  );
};
