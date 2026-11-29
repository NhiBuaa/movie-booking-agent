'use client';

import React, { Suspense, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertCircle, ArrowRight, Eye, EyeOff, Lock, LogIn, Mail } from 'lucide-react';
import { normalizeEmail } from '@platform/contracts';
import { authClient } from '../../../lib/auth-client.ts';
import { mapLoginErrorToVietnamese, resolveSafePostLoginPath } from '../model/login-utils.ts';
import { useOptionalAuthSession } from '../model/session-context.ts';
import { SubNavHeader } from './SubNavHeader.tsx';
import { AuthStageLeft } from './AuthStageLeft.tsx';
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
  const errorId = useId();
  const statusId = useId();
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [safeRedirectPath, setSafeRedirectPath] = useState('/');

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;

    // Read current DOM value as fallback when browser password managers autofill without synthetic events
    const rawEmail = emailInputRef.current?.value ?? email;
    const rawPassword = passwordInputRef.current?.value ?? password;
    const normalized = normalizeEmail(rawEmail);

    if (!normalized || !rawPassword) {
      setErrorMessage('Vui lòng nhập địa chỉ email và mật khẩu để đăng nhập.');
      return;
    }

    setErrorMessage(null);
    setIsLoading(true);
    try {
      const credentials = {
        email: normalized,
        password: rawPassword,
        rememberMe,
      };
      if (authSession) {
        await authSession.signIn(credentials);
      } else {
        await authClient.signInEmail(credentials);
      }
      router.replace(safeRedirectPath);
    } catch (err) {
      setErrorMessage(mapLoginErrorToVietnamese(err));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className={styles.pageWrapper}>
      <Suspense fallback={null}>
        <NextPathResolver onResolved={setSafeRedirectPath} />
      </Suspense>

      {/* 01 / Subnav Bar */}
      <SubNavHeader
        backHref="/"
        backLabel="Quay lại Khám phá"
        breadcrumbCurrent="Đăng nhập tài khoản"
      />

      {/* 02 / Double-Stage */}
      <div className={styles.mainContainer}>
        <div className={styles.doubleStageLayout}>
          <AuthStageLeft />

          <div className={styles.stageRight}>
            <div className={styles.authCard}>
              <div className={styles.authCardHeader}>
                <h1 className={styles.authHeading}>Đăng nhập tài khoản</h1>
                <p className={styles.authSubheading}>
                  Sử dụng email và mật khẩu đã đăng ký với CinoraAgent.
                </p>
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
                  <label htmlFor="login-email" className={styles.label}>
                    Địa chỉ email
                  </label>
                  <div className={styles.inputWrapper}>
                    <Mail size={16} className={styles.inputIcon} aria-hidden="true" />
                    <input
                      ref={emailInputRef}
                      id="login-email"
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className={styles.inputField}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="ten@example.com"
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
                    <Lock size={16} className={styles.inputIcon} aria-hidden="true" />
                    <input
                      ref={passwordInputRef}
                      id="login-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      className={styles.inputField}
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
                    <button
                      type="button"
                      className={styles.eyeBtn}
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiển thị mật khẩu'}
                      aria-pressed={showPassword}
                    >
                      {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                    </button>
                  </div>
                </div>

                <div className={styles.helperRow}>
                  <label htmlFor="login-remember" className={styles.checkboxLabel}>
                    <input
                      id="login-remember"
                      name="rememberMe"
                      type="checkbox"
                      className={styles.checkbox}
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                    />
                    <span>Ghi nhớ đăng nhập trên thiết bị này</span>
                  </label>
                </div>

                <button
                  type="submit"
                  className={styles.submitBtn}
                  disabled={isLoading}
                  aria-describedby={isLoading ? statusId : undefined}
                >
                  <LogIn size={16} aria-hidden="true" />
                  <span>{isLoading ? 'ĐANG XÁC THỰC...' : 'ĐĂNG NHẬP'}</span>
                </button>

                {isLoading && (
                  <p id={statusId} role="status" aria-live="polite" className={styles.strengthText}>
                    Đang xác thực thông tin đăng nhập với hệ thống...
                  </p>
                )}
              </form>

              <p className={styles.termsText}>
                Bằng việc đăng nhập, bạn đồng ý với{' '}
                <Link href="/help">Điều khoản dịch vụ</Link> và{' '}
                <Link href="/help">Chính sách bảo mật dữ liệu</Link> của CinoraAgent.
              </p>

              {/* Honest availability disclosure per FR-016 */}
              <div className={styles.honestAvailabilityBox} aria-label="Trạng thái tính năng tài khoản">
                <span className={styles.unavailableTag}>Đăng ký &amp; Quên mật khẩu</span>
                <span>
                  Tự đăng ký tài khoản mới và đặt lại mật khẩu trực tuyến chưa mở trong phiên bản
                  này. Vui lòng{' '}
                  <Link href="/help" className={styles.forgotLink}>
                    xem Trung tâm trợ giúp
                  </Link>{' '}
                  khi cần hỗ trợ tài khoản.
                </span>
              </div>

              <div className={styles.guestRecoveryBox}>
                <span className={styles.guestRecoveryTitle}>
                  Bạn chỉ muốn xem lịch chiếu phim trước khi đăng nhập?
                </span>
                <Link href="/" className={styles.guestBtn}>
                  <span>Khám phá phim &amp; lịch chiếu</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
