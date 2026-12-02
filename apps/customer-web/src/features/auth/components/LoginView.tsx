'use client';

import React, { Suspense, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertCircle, Eye, Info } from 'lucide-react';
import { parseLoginIdentifier } from '@platform/contracts';
import { authClient } from '../../../lib/auth-client.ts';
import {
  createSakugaCheckboxController,
  type SakugaCheckboxController,
} from '../../../components/motion/sakuga-checkbox.ts';
import { mapLoginErrorToVietnamese, resolveSafePostLoginPath } from '../model/login-utils.ts';
import { useOptionalAuthSession } from '../model/session-context.ts';
import { AuthStageFrame, useInAuthTabsShell } from './AuthTabsShell.tsx';
import styles from '../styles/auth.module.css';

function NextPathResolver({ onResolved }: { onResolved: (path: string) => void }) {
  const searchParams = useSearchParams();
  const nextParam = searchParams.get('next');
  React.useEffect(() => {
    onResolved(resolveSafePostLoginPath(nextParam, '/'));
  }, [nextParam, onResolved]);
  return null;
}

export const LoginView: React.FC = () => {
  const router = useRouter();
  const authSession = useOptionalAuthSession();
  const inShell = useInAuthTabsShell();
  const errorId = useId();
  const statusId = useId();
  const identifierInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const checkboxBoxRef = useRef<HTMLSpanElement | null>(null);
  const checkboxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const checkboxControllerRef = useRef<SakugaCheckboxController | null>(null);
  const pointerToggleRef = useRef(false);

  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [ssoNotice, setSsoNotice] = useState<string | null>(null);
  const [safeRedirectPath, setSafeRedirectPath] = useState('/');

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
  }, []);

  const handleRememberChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const nextChecked = event.target.checked;
    const triggeredByPointer = pointerToggleRef.current;
    pointerToggleRef.current = false;
    setRememberMe(nextChecked);
    if (triggeredByPointer) {
      checkboxControllerRef.current?.trigger(nextChecked);
    }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    // Read current DOM value as fallback when browser password managers autofill without synthetic events
    const rawIdentifier = identifierInputRef.current?.value ?? identifier;
    const rawPassword = passwordInputRef.current?.value ?? password;

    if (!rawIdentifier.trim() || !rawPassword) {
      setErrorMessage('Vui lòng nhập email hoặc số điện thoại và mật khẩu để đăng nhập.');
      return;
    }

    const parsedIdentifier = parseLoginIdentifier(rawIdentifier);
    if (!parsedIdentifier) {
      setErrorMessage('Vui lòng nhập email hoặc số điện thoại Việt Nam hợp lệ (0... hoặc +84...).');
      return;
    }

    setErrorMessage(null);
    setSsoNotice(null);
    setIsLoading(true);
    try {
      const credentials = {
        identifier: parsedIdentifier.canonical,
        password: rawPassword,
        rememberMe,
      };
      if (authSession) {
        await authSession.signIn(credentials);
      } else {
        await authClient.signInIdentifier(credentials);
      }
      router.replace(safeRedirectPath);
    } catch (err) {
      setErrorMessage(mapLoginErrorToVietnamese(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleSsoPlaceholderClick = (provider: 'Google' | 'Apple') => {
    setSsoNotice(
      `Đăng nhập qua ${provider} hiện chưa được kích hoạt ở phiên bản này. Vui lòng sử dụng Email hoặc Số điện thoại và mật khẩu bên dưới.`
    );
  };

  const content = (
    <>
      <Suspense fallback={null}>
        <NextPathResolver onResolved={setSafeRedirectPath} />
      </Suspense>

      <h1 className={styles.srOnly}>Đăng nhập tài khoản</h1>

      {/* Social SSO Buttons (Visual placeholder preserved per scope without fake sign-in) */}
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

              {/* Divider */}
              <div className={styles.dividerRow}>
                <span className={styles.dividerLine} aria-hidden="true" />
                <span>Hoặc tiếp tục với Email / Số điện thoại</span>
                <span className={styles.dividerLine} aria-hidden="true" />
              </div>

              {errorMessage && (
                <div
                  id={errorId}
                  data-testid="login-error-alert"
                  role="alert"
                  aria-live="assertive"
                  className={styles.errorAlert}
                >
                  <AlertCircle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{errorMessage}</span>
                </div>
              )}

              <form onSubmit={handleSubmit} className={styles.form} noValidate>
                <div className={styles.inputGroup}>
                  <label htmlFor="login-identifier" className={styles.label}>
                    Email hoặc Số điện thoại
                  </label>
                  <div className={styles.inputWrapper}>
                    <input
                      ref={identifierInputRef}
                      id="login-identifier"
                      name="identifier"
                      type="text"
                      inputMode="email"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className={styles.inputField}
                      data-sakuga-input=""
                      value={identifier}
                      onChange={(e) => {
                        setIdentifier(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="Nhập email hoặc số điện thoại"
                      aria-invalid={Boolean(errorMessage)}
                      aria-describedby={errorMessage ? errorId : undefined}
                      required
                    />
                  </div>
                </div>

                <div className={styles.inputGroup}>
                  <label htmlFor="login-password" className={styles.label}>
                    Mật khẩu
                  </label>
                  <div className={styles.inputWrapper}>
                    <input
                      ref={passwordInputRef}
                      id="login-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      className={`${styles.inputField} ${styles.inputFieldWithToggle}`}
                      data-sakuga-input=""
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="Nhập mật khẩu của bạn"
                      aria-invalid={Boolean(errorMessage)}
                      aria-describedby={errorMessage ? errorId : undefined}
                      required
                    />
                    <span className={styles.eyeBtnSlot}>
                      <button
                        type="button"
                        data-sakuga-button
                        className={styles.eyeBtn}
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiển thị mật khẩu'}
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
                </div>

                <div className={styles.helperRow}>
                  <label
                    htmlFor="login-remember"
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
                        id="login-remember"
                        name="rememberMe"
                        type="checkbox"
                        className={styles.sakugaCheckboxInput}
                        checked={rememberMe}
                        onChange={handleRememberChange}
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
                    <span>Ghi nhớ đăng nhập trên thiết bị này</span>
                  </label>
                  <Link href="/auth/forgot-password" className={styles.forgotLink}>
                    Quên mật khẩu?
                  </Link>
                </div>

                <button
                  type="submit"
                  className={styles.submitBtn}
                  data-sakuga-primary-button=""
                  disabled={isLoading}
                  aria-describedby={isLoading ? statusId : undefined}
                >
                  <span>{isLoading ? 'Đang xác thực...' : 'Đăng Nhập Vào Cinoragent'}</span>
                </button>

                {isLoading && (
                  <p id={statusId} role="status" aria-live="polite" className={styles.strengthText}>
                    Đang xác thực thông tin đăng nhập với hệ thống...
                  </p>
                )}
              </form>

              <div className={styles.guestRecoveryBox}>
                <span className={styles.guestRecoveryTitle}>
                  Bạn chỉ muốn xem lịch chiếu phim trước khi đăng nhập?
                </span>
                <Link href="/" className={styles.guestBtn}>
                  Khám phá phim &amp; lịch chiếu
                </Link>
              </div>

              <p className={styles.termsText}>
                Bằng việc tiếp tục đăng nhập, bạn đồng ý với{' '}
                <Link href="/help">Điều khoản dịch vụ</Link> và{' '}
                <Link href="/help">Chính sách bảo mật dữ liệu</Link> của Cinoragent.
              </p>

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
      activeTab="login"
      backHref="/"
      backLabel="Quay lại Khám phá"
      breadcrumbCurrent="Xác thực & Tài khoản người dùng"
    >
      {content}
    </AuthStageFrame>
  );
};
