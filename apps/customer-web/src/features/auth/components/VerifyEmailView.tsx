'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  MailCheck,
  RefreshCw,
} from 'lucide-react';
import {
  EMAIL_VERIFICATION_OTP_LENGTH,
  EMAIL_VERIFICATION_OTP_REGEX,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  isValidVerificationEmail,
  normalizeVerificationEmailInput,
  normalizeVerificationOtpInput,
  sanitizeInternalReturnPath,
  UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
  type VerifyEmailOtpSuccessResponse,
} from '@platform/contracts';
import { authClient } from '../../../lib/auth-client.ts';
import { useSessionSnapshot, type AuthSessionState } from '../model/session-context.ts';
import { useVerificationEmailHandoff } from '../model/verification-email-handoff.tsx';
import { AuthSecurityPledge } from './AuthSecurityPledge.tsx';
import { AuthStageLeft } from './AuthStageLeft.tsx';
import { SubNavHeader } from './SubNavHeader.tsx';
import styles from '../styles/auth.module.css';

export interface VerifyEmailViewProps {
  initialReturnTo?: string | null;
}

const EMPTY_DIGITS: string[] = Array.from({ length: EMAIL_VERIFICATION_OTP_LENGTH }, () => '');

export const VerifyEmailView: React.FC<VerifyEmailViewProps> = ({ initialReturnTo }) => {
  const session = useSessionSnapshot();
  const { status, snapshot } = session;
  const identity = snapshot
    ? JSON.stringify([snapshot.user.id, snapshot.user.email, snapshot.session.id])
    : status === 'pending_logout' ? 'pending_logout' : 'guest';
  return <VerifyEmailDraft key={identity} initialReturnTo={initialReturnTo} session={session} />;
};

function VerifyEmailDraft(props: VerifyEmailViewProps & { session: AuthSessionState }) {
  const [emailInput, setEmailInput] = useState('');
  const handoff = useVerificationEmailHandoff();
  const canUseGuestDraft = !props.session.snapshot && props.session.status !== 'pending_logout';

  useEffect(() => {
    if (!handoff?.current) return;
    const email = handoff.current;
    handoff.current = '';
    if (canUseGuestDraft) setEmailInput((current) => current || email);
  }, [handoff, canUseGuestDraft]);

  // Keep only the email draft when a guest session check is temporarily unavailable.
  return (
    <VerifyEmailForm
      key={props.session.snapshot ? undefined : props.session.status}
      {...props}
      emailInput={emailInput}
      setEmailInput={setEmailInput}
    />
  );
}

function VerifyEmailForm({
  initialReturnTo,
  session: { status, snapshot, refresh, lastErrorMessage },
  emailInput,
  setEmailInput,
}: VerifyEmailViewProps & {
  session: AuthSessionState;
  emailInput: string;
  setEmailInput: (email: string) => void;
}) {
  const isAuthenticated = status === 'authenticated' && Boolean(snapshot?.user);
  const sessionReady = isAuthenticated || status === 'unauthenticated';
  const authenticatedEmail = snapshot?.user?.email ?? '';
  const alreadyVerifiedInSession = Boolean(isAuthenticated && snapshot?.user?.emailVerified);

  const safeReturnTo = sanitizeInternalReturnPath(initialReturnTo);

  const emailInputId = useId();
  const otpLegendId = useId();
  const otpHintId = useId();

  const [otpDigits, setOtpDigits] = useState<string[]>(EMPTY_DIGITS);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const isBusy = isSubmitting || isResending;
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState<string | null>(null);
  const [resendInfoMessage, setResendInfoMessage] = useState<string | null>(null);
  const [verifiedOutcome, setVerifiedOutcome] = useState<VerifyEmailOtpSuccessResponse | null>(null);

  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const successHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const prevCooldownRef = useRef(0);
  const requestScopeRef = useRef<AbortController | null>(null);
  const requestInFlight = useRef(false);

  useEffect(() => {
    const scope = new AbortController();
    requestScopeRef.current = scope;
    return () => scope.abort();
  }, []);

  useEffect(() => {
    if (verifiedOutcome || alreadyVerifiedInSession) {
      successHeadingRef.current?.focus();
    }
  }, [verifiedOutcome, alreadyVerifiedInSession]);

  useEffect(() => {
    if (cooldownSeconds <= 0) {
      if (prevCooldownRef.current > 0) {
        setStatusAnnouncement('Bạn đã có thể yêu cầu gửi lại mã xác minh mới.');
      }
      prevCooldownRef.current = 0;
      return;
    }
    prevCooldownRef.current = cooldownSeconds;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const effectiveEmail = isAuthenticated
    ? authenticatedEmail
    : normalizeVerificationEmailInput(emailInput);

  const combinedOtp = otpDigits.join('');

  function updateOtp(nextDigits: string[]) {
    const nextOtp = nextDigits.join('');
    if (nextOtp === combinedOtp) return;
    setErrorMessage(null);
    setOtpDigits(nextDigits);
    if (EMAIL_VERIFICATION_OTP_REGEX.test(nextOtp)) void submitOtp(nextOtp);
  }

  const handleDigitChange = (index: number, rawValue: string) => {
    if (requestInFlight.current) return;
    const normalized = normalizeVerificationOtpInput(rawValue);
    if (normalized.length === 0) {
      setErrorMessage(null);
      setOtpDigits((prev) => {
        const next = [...prev];
        next[index] = '';
        return next;
      });
      return;
    }

    if (normalized.length > 1) {
      if (!EMAIL_VERIFICATION_OTP_REGEX.test(normalized)) {
        setErrorMessage('Mã OTP không hợp lệ: mã phải gồm đúng 6 chữ số (0–9).');
        return;
      }
      inputRefs.current[EMAIL_VERIFICATION_OTP_LENGTH - 1]?.focus();
      updateOtp(normalized.split(''));
      return;
    }

    if (!/^\d$/.test(normalized)) {
      setErrorMessage('Mã OTP chỉ cho phép nhập các chữ số 0–9.');
      return;
    }

    const next = [...otpDigits];
    next[index] = normalized;
    if (index < EMAIL_VERIFICATION_OTP_LENGTH - 1) {
      inputRefs.current[index + 1]?.focus();
    }
    updateOtp(next);
  };

  const handleDigitKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (requestInFlight.current) return;
    if (e.key === 'Backspace') {
      if (otpDigits[index]) {
        setOtpDigits((prev) => {
          const next = [...prev];
          next[index] = '';
          return next;
        });
        e.preventDefault();
        return;
      }
      if (index > 0) {
        setOtpDigits((prev) => {
          const next = [...prev];
          next[index - 1] = '';
          return next;
        });
        inputRefs.current[index - 1]?.focus();
        e.preventDefault();
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      inputRefs.current[index - 1]?.focus();
      e.preventDefault();
    } else if (e.key === 'ArrowRight' && index < EMAIL_VERIFICATION_OTP_LENGTH - 1) {
      inputRefs.current[index + 1]?.focus();
      e.preventDefault();
    }
  };

  const handleOtpPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    if (requestInFlight.current) return;
    const text = e.clipboardData?.getData('text') ?? '';
    const normalized = normalizeVerificationOtpInput(text);
    if (!EMAIL_VERIFICATION_OTP_REGEX.test(normalized)) {
      setErrorMessage('Mã OTP dán vào không hợp lệ: mã phải gồm đúng 6 chữ số (0–9).');
      return;
    }
    inputRefs.current[EMAIL_VERIFICATION_OTP_LENGTH - 1]?.focus();
    updateOtp(normalized.split(''));
  };

  const handleResendCode = async () => {
    const signal = requestScopeRef.current?.signal;
    if (!sessionReady || !signal || signal.aborted || requestInFlight.current || cooldownSeconds > 0) return;
    setErrorMessage(null);
    setResendInfoMessage(null);
    setStatusAnnouncement(null);

    if (!isAuthenticated && !isValidVerificationEmail(effectiveEmail)) {
      setErrorMessage('Vui lòng nhập địa chỉ email hợp lệ trước khi yêu cầu mã mới.');
      return;
    }

    requestInFlight.current = true;
    setIsResending(true);
    try {
      if (isAuthenticated) {
        const res = await authClient.sendAuthenticatedVerification({ email: effectiveEmail }, signal);
        if (signal.aborted) return;
        if (!res.ok) {
          setErrorMessage(res.message);
          if (res.code === 'AUTH_REQUIRED' || res.code === 'USER_MISMATCH') {
            setOtpDigits(EMPTY_DIGITS);
            await refresh();
            return;
          }
          if (res.retryAfterSeconds) {
            setCooldownSeconds(res.retryAfterSeconds);
          }
          return;
        }
        if (res.data.alreadyVerified) {
          setResendInfoMessage(res.data.message);
          setStatusAnnouncement(res.data.message);
          await refresh();
          return;
        }
        setResendInfoMessage(res.data.message);
        setStatusAnnouncement(res.data.message);
        setCooldownSeconds(res.data.cooldownSeconds || EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS);
      } else {
        const res = await authClient.requestVerificationEmail({ email: effectiveEmail }, signal);
        if (signal.aborted) return;
        if (!res.ok) {
          setErrorMessage(res.message);
          if (res.retryAfterSeconds) {
            setCooldownSeconds(res.retryAfterSeconds);
          }
          return;
        }
        setResendInfoMessage(res.data.message);
        setStatusAnnouncement(res.data.message);
        setCooldownSeconds(res.data.cooldownSeconds);
      }
    } finally {
      requestInFlight.current = false;
      if (!signal.aborted) setIsResending(false);
    }
  };

  async function submitOtp(otp: string) {
    const signal = requestScopeRef.current?.signal;
    if (!sessionReady || !signal || signal.aborted || requestInFlight.current) return;
    setErrorMessage(null);

    if (!isAuthenticated && !isValidVerificationEmail(effectiveEmail)) {
      setErrorMessage('Vui lòng nhập đúng định dạng địa chỉ email.');
      return;
    }

    if (!EMAIL_VERIFICATION_OTP_REGEX.test(otp)) {
      setErrorMessage('Vui lòng nhập đủ 6 chữ số mã OTP xác minh.');
      return;
    }

    requestInFlight.current = true;
    setIsSubmitting(true);
    try {
      const res = await authClient.verifyEmailOtp(
        {
          email: effectiveEmail,
          otp,
          ...(isAuthenticated ? { sessionMode: 'authenticated' } : {}),
        },
        { signal, credentials: isAuthenticated ? 'include' : 'omit' }
      );
      if (signal.aborted) return;

      if (!res.ok) {
        setErrorMessage(res.message);
        if (isAuthenticated && (res.code === 'AUTH_REQUIRED' || res.code === 'USER_MISMATCH')) {
          setOtpDigits(EMPTY_DIGITS);
          await refresh();
          return;
        }
        if (res.retryAfterSeconds) {
          setCooldownSeconds((prev) => Math.max(prev, res.retryAfterSeconds ?? 0));
        }
        return;
      }

      if (isAuthenticated) {
        if (res.data.sessionMode !== 'authenticated' || res.data.user?.id !== snapshot?.user.id) {
          setOtpDigits(EMPTY_DIGITS);
          setErrorMessage(UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE);
          await refresh();
          return;
        }
        await refresh();
      }
      if (!signal.aborted) setVerifiedOutcome(res.data);
    } finally {
      requestInFlight.current = false;
      if (!signal.aborted) setIsSubmitting(false);
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitOtp(combinedOtp);
  };

  const loginTargetUrl = safeReturnTo
    ? `/auth/login?next=${encodeURIComponent(safeReturnTo)}`
    : '/auth/login';

  return (
    <div className={styles.pageWrapper}>
      <SubNavHeader
        backHref={safeReturnTo ?? (isAuthenticated ? '/profile' : '/auth/login')}
        backLabel={safeReturnTo ? 'Quay lại đặt vé' : isAuthenticated ? 'Về hồ sơ' : 'Quay về đăng nhập'}
        breadcrumbCurrent="Xác minh email"
        sakuga
      />

      <div className={styles.mainContainer}>
        <div className={styles.doubleStageLayout}>
          <AuthStageLeft customSubtitle="Xác minh địa chỉ email qua mã OTP 6 chữ số bảo mật để mở khóa quyền giữ ghế, mua vé và tích điểm Cinora Points." />

          <div className={styles.stageRight}>
            <div className={styles.authCard}>
              {!sessionReady ? (
                <header className={styles.authCardHeader}>
                  <h1 className={styles.authHeading}>XÁC MINH ĐỊA CHỈ EMAIL</h1>
                  {status === 'loading' ? (
                    <p className={styles.authSubheading} role="status">Đang kiểm tra phiên đăng nhập…</p>
                  ) : (
                    <>
                      <p className={styles.authSubheading} role="alert">
                        {lastErrorMessage ?? 'Chưa thể xác nhận phiên đăng nhập.'}
                      </p>
                      <button
                        type="button"
                        className={styles.resendBtn}
                        data-sakuga-button
                        onClick={() => void refresh()}
                      >
                        Kiểm tra lại phiên đăng nhập
                      </button>
                    </>
                  )}
                </header>
              ) : verifiedOutcome || alreadyVerifiedInSession ? (
                <section
                  className={styles.successPanel}
                  aria-label="Kết quả xác minh email"
                  data-testid="verify-email-success"
                >
                  <div className={styles.successIconWrap} aria-hidden="true">
                    <CheckCircle2 size={28} color="#22C55E" />
                  </div>
                  <h1 ref={successHeadingRef} tabIndex={-1} className={styles.successTitle}>
                    Email đã được xác minh
                  </h1>
                  <p className={styles.successBody}>
                    {verifiedOutcome?.message ??
                      'Tài khoản của bạn đã xác minh địa chỉ email thành công và sẵn sàng giữ ghế, thanh toán vé.'}
                  </p>

                  <div className={styles.successActions}>
                    {verifiedOutcome?.sessionMode === 'unauthenticated' ? (
                      <Link
                        href={loginTargetUrl}
                        className={styles.submitBtn}
                        data-sakuga-confirm
                        data-testid="verify-success-login-link"
                      >
                        Đăng nhập ngay
                      </Link>
                    ) : (
                      <Link
                        href={safeReturnTo ?? '/profile'}
                        className={styles.submitBtn}
                        data-sakuga-confirm
                        data-testid="verify-success-continue-link"
                      >
                        {safeReturnTo ? 'Quay lại tiếp tục đặt vé' : 'Về hồ sơ cá nhân'}
                      </Link>
                    )}

                    <Link href="/" className={styles.secondaryActionLink} data-sakuga-button>
                      Khám phá lịch chiếu phim
                    </Link>
                  </div>
                </section>
              ) : (
                <>
                  <header className={styles.authCardHeader}>
                    <h1 className={styles.authHeading}>XÁC MINH ĐỊA CHỈ EMAIL</h1>
                    <p className={styles.authSubheading}>
                      {isAuthenticated
                        ? `Đang xác minh cho tài khoản phiên hiện tại: ${authenticatedEmail}`
                        : 'Nhập địa chỉ email đã đăng ký và mã OTP 6 chữ số vừa gửi tới hộp thư của bạn.'}
                    </p>
                  </header>

                  <div role="status" aria-live="polite" className={styles.srOnly}>
                    {isSubmitting ? 'Đang xác minh mã OTP…' : statusAnnouncement ?? ''}
                  </div>

                  {errorMessage && (
                    <div className={styles.errorAlert} role="alert" data-testid="verify-error-alert">
                      <AlertCircle
                        size={18}
                        color="#DA291C"
                        style={{ flexShrink: 0, marginTop: 1 }}
                        aria-hidden="true"
                      />
                      <span>{errorMessage}</span>
                    </div>
                  )}

                  {resendInfoMessage && (
                    <div
                      className={styles.infoNotice}
                      data-testid="verify-resend-info"
                    >
                      <MailCheck size={18} style={{ flexShrink: 0 }} aria-hidden="true" />
                      <span>{resendInfoMessage}</span>
                    </div>
                  )}

                  <form onSubmit={handleSubmit} noValidate>
                    <div className={styles.formFieldGroup}>
                      <label htmlFor={emailInputId} className={styles.fieldLabel}>
                        Địa chỉ Email
                      </label>
                      {isAuthenticated ? (
                        <input
                          id={emailInputId}
                          type="email"
                          value={authenticatedEmail}
                          readOnly
                          aria-readonly="true"
                          className={styles.inputField}
                          data-testid="verify-email-locked-input"
                        />
                      ) : (
                        <input
                          id={emailInputId}
                          type="email"
                          inputMode="email"
                          data-sakuga-input
                          autoComplete="email"
                          placeholder="name@example.com"
                          value={emailInput}
                          readOnly={isBusy}
                          onChange={(e) => {
                            if (requestInFlight.current) return;
                            if (isValidVerificationEmail(effectiveEmail) &&
                                normalizeVerificationEmailInput(e.target.value) !== effectiveEmail) {
                              setOtpDigits(EMPTY_DIGITS);
                            }
                            setEmailInput(e.target.value);
                            setErrorMessage(null);
                            setResendInfoMessage(null);
                            setStatusAnnouncement(null);
                          }}
                          className={styles.inputField}
                          data-testid="verify-email-input"
                          required
                        />
                      )}
                    </div>

                    <fieldset
                      className={styles.formFieldGroup}
                      style={{ border: 'none', padding: 0, margin: '0 0 18px 0' }}
                    >
                      <legend id={otpLegendId} className={styles.fieldLabel} style={{ marginBottom: 10 }}>
                        Mã OTP xác minh (6 chữ số)
                      </legend>
                      <p id={otpHintId} className={styles.authSubheading}>
                        Mã sẽ được xác minh tự động khi bạn nhập đủ 6 số.
                      </p>

                      <div
                        className={styles.otpGrid}
                        role="group"
                        aria-labelledby={otpLegendId}
                        aria-describedby={otpHintId}
                        data-testid="verify-otp-grid"
                      >
                        {otpDigits.map((digit, index) => (
                          <input
                            key={index}
                            ref={(el) => {
                              inputRefs.current[index] = el;
                            }}
                            type="text"
                            inputMode="numeric"
                            data-sakuga-input
                            pattern="[0-9]*"
                            autoComplete={index === 0 ? 'one-time-code' : 'off'}
                            maxLength={index === 0 ? EMAIL_VERIFICATION_OTP_LENGTH : 1}
                            value={digit}
                            readOnly={isBusy}
                            onChange={(e) => handleDigitChange(index, e.target.value)}
                            onKeyDown={(e) => handleDigitKeyDown(index, e)}
                            onPaste={handleOtpPaste}
                            aria-label={`Chữ số OTP thứ ${index + 1} trên ${EMAIL_VERIFICATION_OTP_LENGTH}`}
                            className={styles.otpBox}
                            data-testid={`otp-box-${index}`}
                          />
                        ))}
                      </div>
                    </fieldset>

                    <div className={styles.timerRow}>
                      <span className={styles.timerBadge}>
                        <Clock size={14} aria-hidden="true" />
                        <span>Hiệu lực OTP: 15 phút</span>
                      </span>

                      <button
                        type="button"
                        onClick={handleResendCode}
                        disabled={isBusy || cooldownSeconds > 0}
                        className={`${styles.resendBtn} ${
                          isBusy || cooldownSeconds > 0 ? styles.resendBtnDisabled : ''
                        }`}
                        data-testid="verify-resend-btn"
                        data-sakuga-button={
                          !isBusy && cooldownSeconds <= 0 ? 'verify-resend' : undefined
                        }
                      >
                        <RefreshCw
                          size={12}
                          style={{ display: 'inline', marginRight: 4, verticalAlign: 'middle' }}
                          aria-hidden="true"
                        />
                        {isResending
                          ? 'Đang gửi yêu cầu...'
                          : cooldownSeconds > 0
                            ? `Gửi lại sau ${cooldownSeconds}s`
                            : 'Gửi lại mã xác minh'}
                      </button>
                    </div>

                    <button
                      type="submit"
                      disabled={isBusy}
                      className={styles.submitBtn}
                      data-testid="verify-submit-btn"
                      data-sakuga-confirm
                    >
                      {isSubmitting ? 'ĐANG XÁC THỰC...' : 'XÁC NHẬN MÃ OTP'}
                    </button>
                  </form>

                  <div className={styles.supportHotlineBox}>
                    <strong>Lưu ý bảo mật (1900-CINORA):</strong> Mã OTP chỉ gửi qua email cá nhân và
                    không sử dụng liên kết tự xác minh qua URL. Nhân viên tổng đài không bao giờ yêu cầu
                    cung cấp mã OTP và không hỗ trợ xác minh thay qua SĐT hay SMS.
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        <AuthSecurityPledge />
      </div>
    </div>
  );
}
