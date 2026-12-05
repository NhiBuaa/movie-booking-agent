'use client';

import React, { Suspense, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertCircle, AlertTriangle, CheckCircle2, Eye, Info, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  parseLoginIdentifier,
  type IdentitySignInResponse,
  type WebPendingMfaState,
} from '@platform/contracts';
import { authClient } from '../../../lib/auth-client.ts';
import {
  createSakugaCheckboxController,
  type SakugaCheckboxController,
} from '../../../components/motion/sakuga-checkbox.ts';
import {
  clearAuthTransitionNotice,
  consumeAuthTransitionNotice,
  type AuthTransitionNoticeKind,
} from '../model/auth-transition-notice.ts';
import { clearAuthReauthLock } from '../model/session-state.ts';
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
  const [transitionNotice, setTransitionNotice] = useState<AuthTransitionNoticeKind | null>(null);
  const [safeRedirectPath, setSafeRedirectPath] = useState('/');

  // R1 MFA step states
  const [localMfaChallenge, setLocalMfaChallenge] = useState<WebPendingMfaState | null>(null);
  const [localRecoveryEligible, setLocalRecoveryEligible] = useState(false);
  const [mfaMethod, setMfaMethod] = useState<'TOTP' | 'BACKUP_CODE'>('TOTP');
  const [mfaCode, setMfaCode] = useState('');

  const activeMfaChallenge = authSession?.pendingMfa ?? localMfaChallenge;
  const recoveryEligible = Boolean(authSession ? authSession.mfaRecoveryEligible : localRecoveryEligible);

  useEffect(() => {
    const consumed = consumeAuthTransitionNotice();
    if (consumed) {
      setTransitionNotice(consumed);
    }
  }, []);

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
    setTransitionNotice(null);
    clearAuthTransitionNotice();
    setIsLoading(true);
    try {
      const credentials = {
        identifier: parsedIdentifier.canonical,
        password: rawPassword,
        rememberMe,
      };
      if (authSession) {
        const res = await authSession.signInStep(credentials);
        if (res.kind === 'MFA_REQUIRED') {
          setLocalMfaChallenge(res.challenge);
          setLocalRecoveryEligible(false);
          setMfaCode('');
          return;
        }
        if (res.shouldRedirect) {
          router.replace(safeRedirectPath);
        }
        return;
      } else {
        const stepRes = (await authClient.signInIdentifier(credentials)) as IdentitySignInResponse;
        if ('status' in stepRes && stepRes.status === 'MFA_REQUIRED') {
          setLocalMfaChallenge({
            challengeId: stepRes.challengeId,
            challengeExpiresAt: stepRes.challengeExpiresAt,
            recoveryTtlSeconds: stepRes.recoveryTtlSeconds,
            allowedMethods: stepRes.allowedMethods,
            capturedGeneration: 0,
            capturedSharedAuthEpoch: 0,
          });
          setLocalRecoveryEligible(false);
          setMfaCode('');
          return;
        }
        clearAuthReauthLock();
        router.replace(safeRedirectPath);
      }
    } catch (err) {
      setErrorMessage(mapLoginErrorToVietnamese(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleMfaSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading || !activeMfaChallenge) return;

    const trimmed = mfaCode.trim();
    if (trimmed.length < 6) {
      setErrorMessage('Vui lòng nhập mã xác thực 6 chữ số hoặc mã dự phòng hợp lệ.');
      return;
    }

    setErrorMessage(null);
    setIsLoading(true);
    try {
      if (authSession) {
        const res = await authSession.verifyMfa({
          action: 'VERIFY',
          challengeId: activeMfaChallenge.challengeId,
          method: mfaMethod,
          code: trimmed,
        });
        if (res.status === 'RECOVERY_ELIGIBLE') {
          setLocalRecoveryEligible(true);
          setErrorMessage(
            'Mất kết nối trong lúc xác nhận MFA. Nếu mã đã được xử lý, bạn có thể bấm Khôi phục phiên trong vòng 90 giây.'
          );
          return;
        }
        setLocalMfaChallenge(null);
        setLocalRecoveryEligible(false);
        if (res.shouldRedirect) {
          router.replace(safeRedirectPath);
        }
      } else {
        await authClient.verifyMfa({
          action: 'VERIFY',
          challengeId: activeMfaChallenge.challengeId,
          method: mfaMethod,
          code: trimmed,
        });
        clearAuthReauthLock();
        setLocalMfaChallenge(null);
        router.replace(safeRedirectPath);
      }
    } catch (err) {
      setErrorMessage(mapLoginErrorToVietnamese(err, { isMfaStep: true }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleRecoverMfaSession = async () => {
    if (isLoading || !activeMfaChallenge) return;
    setErrorMessage(null);
    setIsLoading(true);
    try {
      if (authSession) {
        const res = await authSession.verifyMfa({
          action: 'RECOVER_SESSION',
          challengeId: activeMfaChallenge.challengeId,
        });
        if (res.status === 'AUTHENTICATED') {
          setLocalMfaChallenge(null);
          setLocalRecoveryEligible(false);
          if (res.shouldRedirect) {
            router.replace(safeRedirectPath);
          }
          return;
        }
        setErrorMessage('Vui lòng thử khôi phục lại hoặc đăng nhập lại từ đầu.');
      } else {
        await authClient.verifyMfa({
          action: 'RECOVER_SESSION',
          challengeId: activeMfaChallenge.challengeId,
        });
        clearAuthReauthLock();
        setLocalMfaChallenge(null);
        router.replace(safeRedirectPath);
      }
    } catch (err) {
      setErrorMessage(mapLoginErrorToVietnamese(err, { isMfaStep: true }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleCancelMfa = () => {
    setLocalMfaChallenge(null);
    setLocalRecoveryEligible(false);
    setMfaCode('');
    setErrorMessage(null);
    authSession?.clearMfaChallenge();
  };

  const handleSsoPlaceholderClick = (provider: 'Google' | 'Apple') => {
    setSsoNotice(
      `Đăng nhập qua ${provider} hiện chưa được kích hoạt ở phiên bản này. Vui lòng sử dụng Email hoặc Số điện thoại và mật khẩu bên dưới.`
    );
  };

  const content = activeMfaChallenge ? (
    <>
      <Suspense fallback={null}>
        <NextPathResolver onResolved={setSafeRedirectPath} />
      </Suspense>

      <div data-testid="login-mfa-step">
        <h1 className={styles.srOnly}>Xác thực hai lớp (MFA)</h1>
        <div className={styles.infoNotice} role="status" aria-live="polite">
          <ShieldCheck size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            Tài khoản của bạn đã bật bảo mật hai lớp (MFA). Vui lòng nhập mã xác thực để hoàn tất đăng nhập.
          </span>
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

        <form onSubmit={handleMfaSubmit} className={styles.form} noValidate>
          <div className={styles.socialButtonsRow}>
            <button
              type="button"
              className={styles.socialBtn}
              aria-pressed={mfaMethod === 'TOTP'}
              onClick={() => {
                setMfaMethod('TOTP');
                setMfaCode('');
                setErrorMessage(null);
              }}
            >
              Mã ứng dụng (6 số)
            </button>
            <button
              type="button"
              className={styles.socialBtn}
              aria-pressed={mfaMethod === 'BACKUP_CODE'}
              onClick={() => {
                setMfaMethod('BACKUP_CODE');
                setMfaCode('');
                setErrorMessage(null);
              }}
            >
              Mã dự phòng
            </button>
          </div>

          <div className={styles.inputGroup}>
            <label htmlFor="login-mfa-code" className={styles.label}>
              {mfaMethod === 'TOTP' ? 'Mã xác thực 6 số (TOTP)' : 'Mã dự phòng tài khoản'}
            </label>
            <div className={styles.inputWrapper}>
              <input
                id="login-mfa-code"
                name="mfaCode"
                type="text"
                inputMode={mfaMethod === 'TOTP' ? 'numeric' : 'text'}
                autoComplete="one-time-code"
                className={styles.inputField}
                value={mfaCode}
                onChange={(e) => {
                  setMfaCode(e.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                placeholder={mfaMethod === 'TOTP' ? 'Nhập 6 chữ số' : 'Nhập mã dự phòng'}
                required
              />
            </div>
          </div>

          <button type="submit" className={styles.submitBtn} disabled={isLoading} data-testid="mfa-verify-submit-btn">
            <span>{isLoading ? 'Đang xác minh MFA...' : 'Xác Nhận Mã MFA'}</span>
          </button>

          {recoveryEligible && (
            <button
              type="button"
              className={styles.guestBtn}
              data-testid="mfa-recover-session-btn"
              onClick={handleRecoverMfaSession}
              disabled={isLoading}
            >
              <RefreshCw size={14} style={{ marginRight: 6, verticalAlign: 'middle' }} aria-hidden="true" />
              Khôi phục phiên MFA (trong {activeMfaChallenge.recoveryTtlSeconds} giây)
            </button>
          )}

          <button type="button" className={styles.guestBtn} onClick={handleCancelMfa} disabled={isLoading}>
            Quay lại bước mật khẩu
          </button>
        </form>
      </div>
    </>
  ) : (
    <>
      <Suspense fallback={null}>
        <NextPathResolver onResolved={setSafeRedirectPath} />
      </Suspense>

      <h1 className={styles.srOnly}>Đăng nhập tài khoản</h1>

      {transitionNotice === 'PASSWORD_CHANGED_CONFIRMED' && !errorMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="login-password-changed-notice"
          className={styles.successNotice}
        >
          <CheckCircle2 size={16} color="#86efac" aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>Đã đổi mật khẩu thành công. Toàn bộ phiên cũ đã được thu hồi, vui lòng đăng nhập lại.</span>
        </div>
      )}

      {transitionNotice === 'PASSWORD_CHANGE_UNCERTAIN' && !errorMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="login-password-change-uncertain-notice"
          className={styles.warningNotice}
        >
          <AlertTriangle size={16} color="#fbbf24" aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Yêu cầu đổi mật khẩu bị gián đoạn hoặc hết thời gian chờ nên chưa thể xác nhận kết quả. Dữ liệu phiên cục
            bộ đã được khóa; vui lòng đăng nhập lại bằng mật khẩu mới hoặc mật khẩu hiện tại để kiểm tra.
          </span>
        </div>
      )}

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
