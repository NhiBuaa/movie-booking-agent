'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2 } from 'lucide-react';
import {
  normalizeAndValidateRecoveryEmail,
  OTP_CODE_REGEX,
  PasswordRecoveryConfirmResponseSchema,
  PasswordRecoveryVerifyOtpResponseSchema,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  RESEND_COOLDOWN_SECONDS,
} from '@platform/contracts';
import { authClient } from '../../../lib/auth-client';
import { useOptionalAuthSession } from '../model/session-context';
import { captureConfirmSendAnchor, executeWebConfirmCacheFence } from '../utils/session-cache-fence';
import { AuthStageLeft } from './AuthStageLeft';
import { AuthSecurityPledge } from './AuthSecurityPledge';
import { ForgotPasswordStepEmail } from './ForgotPasswordStepEmail';
import { ForgotPasswordStepNewPassword } from './ForgotPasswordStepNewPassword';
import { ForgotPasswordStepOtp } from './ForgotPasswordStepOtp';
import { SubNavHeader } from './SubNavHeader';
import { SakugaFxCanvas } from '@/components/motion/SakugaFxCanvas';
import sakugaStyles from '@/components/motion/sakuga-button.module.css';
import { startSakugaAuthSurface } from '@/components/motion/sakuga-surface';
import { SakugaWedges } from '@/components/motion/SakugaWedges';
import styles from '../styles/auth.module.css';

export type RecoveryWizardStep = 'EMAIL' | 'OTP' | 'NEW_PASSWORD' | 'DONE';

export interface ForgotPasswordWizardViewProps {
  onSessionCacheFence?: (confirmResult: {
    currentClientSessionInvalidated: boolean;
  }) => Promise<void>;
}

const REQUEST_TIMEOUT_MS = 12_000;

async function postBffJson(url: string, body: unknown, signal?: AbortSignal): Promise<{
  ok: boolean;
  status: number;
  retryAfterSec?: number;
  json: unknown;
}> {
  const res = await fetch(url, {
    method: 'POST',
    signal,
    credentials: 'same-origin',
    referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const retryHdr = res.headers.get('retry-after');
  const retryNum = retryHdr ? Number.parseInt(retryHdr, 10) : NaN;
  const json = await res.json().catch(() => null);
  return {
    ok: res.ok,
    status: res.status,
    retryAfterSec: Number.isFinite(retryNum) && retryNum > 0 ? retryNum : undefined,
    json,
  };
}

export const ForgotPasswordWizardView: React.FC<ForgotPasswordWizardViewProps> = ({
  onSessionCacheFence,
}) => {
  const authSession = useOptionalAuthSession();
  const [step, setStep] = useState<RecoveryWizardStep>('EMAIL');
  const [emailInput, setEmailInput] = useState('');
  const [enteredEmail, setEnteredEmail] = useState('');
  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', '']);

  // RAM-only Step 2 -> Step 3 proof (NEVER persisted to URL, localStorage, sessionStorage, or cookies)
  const [resetGrantToken, setResetGrantToken] = useState<string | null>(null);

  // Stale-response sequence guard & abort controller when changing email or resending OTP
  const recoveryFlowSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const sakugaScopeRef = useRef<HTMLDivElement>(null);
  const fxCanvasRef = useRef<HTMLCanvasElement>(null);

  const abortInFlightRequest = () => {
    if (activeControllerRef.current) {
      activeControllerRef.current.abort();
      activeControllerRef.current = null;
    }
  };

  useEffect(() => {
    const scope = sakugaScopeRef.current;
    const fxCanvas = fxCanvasRef.current;
    const cleanupSakuga = scope && fxCanvas ? startSakugaAuthSurface(scope, fxCanvas) : undefined;
    return () => {
      cleanupSakuga?.();
      abortInFlightRequest();
    };
  }, []);

  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [confirmAckLost, setConfirmAckLost] = useState(false);
  const [cacheCleanupWarning, setCacheCleanupWarning] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState('');
  const [cooldownEndMs, setCooldownEndMs] = useState<number>(0);
  const [cooldownRemaining, setCooldownRemaining] = useState<number>(0);
  const [estimatedWindowEndMs, setEstimatedWindowEndMs] = useState<number>(0);
  const [estimatedExpired, setEstimatedExpired] = useState<boolean>(false);

  // Cooldown & advisory 15m timer (purely client display; zero auto-resend!)
  useEffect(() => {
    if (step !== 'OTP') return;

    let prevCooldown = cooldownRemaining;
    const tick = () => {
      const nowMs = Date.now();
      const rem = cooldownEndMs > nowMs ? Math.ceil((cooldownEndMs - nowMs) / 1000) : 0;
      setCooldownRemaining(rem);
      if (prevCooldown > 0 && rem === 0) {
        setStatusAnnouncement('Bạn đã có thể yêu cầu gửi lại mã OTP mới.');
      }
      prevCooldown = rem;

      if (estimatedWindowEndMs > 0 && nowMs >= estimatedWindowEndMs) {
        setEstimatedExpired(true);
      }
    };

    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [step, cooldownEndMs, estimatedWindowEndMs]);

  const handleRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMessage(null);

    let canonical: string;
    try {
      canonical = normalizeAndValidateRecoveryEmail({ email: emailInput }).email;
    } catch {
      const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_EMAIL_FORMAT;
      setErrorMessage(msg);
      return;
    }

    abortInFlightRequest();
    const seqAtSend = ++recoveryFlowSeqRef.current;
    setConfirmAckLost(false);
    setCacheCleanupWarning(null);
    setSubmitting(true);
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await postBffJson('/api/auth/forgot-password/request', { email: canonical }, controller.signal);
      if (seqAtSend !== recoveryFlowSeqRef.current) return;

      if (res.ok) {
        const nowMs = Date.now();
        setEnteredEmail(canonical);
        setDigits(['', '', '', '', '', '']);
        setResetGrantToken(null);
        setCooldownEndMs(nowMs + RESEND_COOLDOWN_SECONDS * 1000);
        setCooldownRemaining(RESEND_COOLDOWN_SECONDS);
        setEstimatedWindowEndMs(nowMs + 15 * 60 * 1000);
        setEstimatedExpired(false);
        setErrorMessage(null);
        setStatusAnnouncement('Yêu cầu đã được tiếp nhận. Vui lòng kiểm tra hộp thư email để nhập 6 chữ số OTP.');
        setStep('OTP');
        return;
      }

      if (res.status === 429) {
        const waitSec = res.retryAfterSec ?? RESEND_COOLDOWN_SECONDS;
        setErrorMessage(`Bạn thao tác quá nhanh. Vui lòng thử lại sau ${waitSec} giây.`);
        return;
      }

      const apiErr = (res.json as { message?: string } | null)?.message;
      setErrorMessage(apiErr || PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE);
    } catch {
      if (seqAtSend !== recoveryFlowSeqRef.current) return;
      // F4: Honest network timeout error, NO silent background retry/resend
      setErrorMessage(PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE);
    } finally {
      window.clearTimeout(timeoutId);
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (seqAtSend === recoveryFlowSeqRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleResendOtp = async () => {
    if (resending || cooldownRemaining > 0) return;
    // Increment flow sequence BEFORE any async work to invalidate any older in-flight verify cycle
    abortInFlightRequest();
    const seqAtSend = ++recoveryFlowSeqRef.current;
    setSubmitting(false);
    setConfirmAckLost(false);
    setCacheCleanupWarning(null);
    setErrorMessage(null);
    setDigits(['', '', '', '', '', '']);
    setResending(true);

    const controller = new AbortController();
    activeControllerRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await postBffJson('/api/auth/forgot-password/resend', { email: enteredEmail }, controller.signal);
      if (seqAtSend !== recoveryFlowSeqRef.current) return;

      const nowMs = Date.now();
      if (res.ok) {
        setDigits(['', '', '', '', '', '']);
        setCooldownEndMs(nowMs + RESEND_COOLDOWN_SECONDS * 1000);
        setCooldownRemaining(RESEND_COOLDOWN_SECONDS);
        setEstimatedWindowEndMs(nowMs + 15 * 60 * 1000);
        setEstimatedExpired(false);
        setStatusAnnouncement('Yêu cầu gửi lại mã OTP đã được tiếp nhận.');
        return;
      }

      if (res.status === 429) {
        const waitSec = res.retryAfterSec ?? RESEND_COOLDOWN_SECONDS;
        setCooldownEndMs(nowMs + waitSec * 1000);
        setCooldownRemaining(waitSec);
        const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED;
        setErrorMessage(msg);
        setStatusAnnouncement(msg);
        return;
      }

      const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE;
      setErrorMessage(msg);
      setStatusAnnouncement(msg);
    } catch {
      if (seqAtSend !== recoveryFlowSeqRef.current) return;
      const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE;
      setErrorMessage(msg);
      setStatusAnnouncement(msg);
    } finally {
      window.clearTimeout(timeoutId);
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (seqAtSend === recoveryFlowSeqRef.current) {
        setResending(false);
      }
    }
  };

  const handleChangeEmail = () => {
    abortInFlightRequest();
    recoveryFlowSeqRef.current += 1;
    setSubmitting(false);
    setResending(false);
    setResetGrantToken(null);
    setConfirmAckLost(false);
    setCacheCleanupWarning(null);
    setErrorMessage(null);
    setStatusAnnouncement('');
    setStep('EMAIL');
  };

  const handleVerifyOtp = async (otpCode: string) => {
    if (submitting || resending || activeControllerRef.current) return;
    if (!OTP_CODE_REGEX.test(otpCode)) {
      const msg = 'Mã OTP phải gồm đúng 6 chữ số (ví dụ: 012345).';
      setErrorMessage(msg);
      setStatusAnnouncement(msg);
      return;
    }

    const seqAtSend = recoveryFlowSeqRef.current;
    setConfirmAckLost(false);
    setErrorMessage(null);
    setStatusAnnouncement('Đang xác thực mã OTP.');
    setSubmitting(true);
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await postBffJson(
        '/api/auth/forgot-password/verify-otp',
        { email: enteredEmail, otpCode },
        controller.signal
      );
      if (seqAtSend !== recoveryFlowSeqRef.current) return;

      if (res.ok) {
        const parsed = PasswordRecoveryVerifyOtpResponseSchema.safeParse(res.json);
        if (!parsed.success) {
          const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR;
          setErrorMessage(msg);
          setStatusAnnouncement(msg);
          return;
        }
        // Keep grant token strictly in React RAM state
        setResetGrantToken(parsed.data.resetGrantToken);
        setDigits(['', '', '', '', '', '']);
        setErrorMessage(null);
        setStep('NEW_PASSWORD');
        return;
      }

      const msg =
        (res.json as { message?: string } | null)?.message ||
        (res.status === 429
          ? PUBLIC_RECOVERY_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED
          : PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_OR_EXPIRED_OTP);
      setErrorMessage(msg);
      setStatusAnnouncement(msg);
    } catch {
      if (seqAtSend !== recoveryFlowSeqRef.current) return;
      const msg = PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE;
      setErrorMessage(msg);
      setStatusAnnouncement(msg);
    } finally {
      window.clearTimeout(timeoutId);
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (seqAtSend === recoveryFlowSeqRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleOtpDigitsChange = (nextDigits: string[]) => {
    if (submitting || resending || activeControllerRef.current) return;
    const nextOtp = nextDigits.join('');
    if (nextOtp === digits.join('')) return;
    setDigits(nextDigits);
    if (OTP_CODE_REGEX.test(nextOtp)) void handleVerifyOtp(nextOtp);
  };

  const handleConfirmNewPassword = async (newPassword: string, confirmPassword: string) => {
    if (submitting || !resetGrantToken) return;
    setErrorMessage(null);
    setSubmitting(true);

    abortInFlightRequest();
    const seqAtSend = recoveryFlowSeqRef.current;
    const confirmAnchor = authSession?.cacheFenceStore
      ? captureConfirmSendAnchor(authSession.cacheFenceStore)
      : {
          confirmSendAuthGen: 0,
          confirmSendSubject: authSession?.snapshot?.user.id ?? null,
          confirmSendSid: authSession?.snapshot?.session.id ?? null,
        };

    const controller = new AbortController();
    activeControllerRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await postBffJson(
        '/api/auth/forgot-password/confirm',
        { resetGrantToken, newPassword, confirmPassword },
        controller.signal
      );
      if (seqAtSend !== recoveryFlowSeqRef.current) return;

      if (res.ok) {
        const parsed = PasswordRecoveryConfirmResponseSchema.safeParse(res.json);
        if (!parsed.success) {
          setErrorMessage(PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR);
          return;
        }
        // Wipe RAM grant token immediately after server confirms password update
        setResetGrantToken(null);
        setConfirmAckLost(false);
        setErrorMessage(null);

        // Post-200 cache/storage cleanup errors MUST NOT turn confirmed password change into password-save error
        try {
          if (authSession?.cacheFenceStore) {
            await executeWebConfirmCacheFence({
              anchor: confirmAnchor,
              confirmResult: {
                currentClientSessionInvalidated: parsed.data.currentClientSessionInvalidated,
              },
              store: authSession.cacheFenceStore,
              getSession: () => authClient.getSession(),
            });
          }
          if (onSessionCacheFence) {
            await onSessionCacheFence({
              currentClientSessionInvalidated: parsed.data.currentClientSessionInvalidated,
            });
          }
        } catch {
          setCacheCleanupWarning(
            'Mật khẩu mới đã được lưu trên hệ thống, nhưng bước dọn bộ nhớ đệm trình duyệt gặp sự cố. Bạn vẫn có thể tiếp tục đăng nhập lại bằng mật khẩu mới.'
          );
        }
        setStep('DONE');
        return;
      }

      const code = (res.json as { code?: string } | null)?.code;
      if (code === 'INVALID_OR_EXPIRED_RESET_GRANT') {
        setResetGrantToken(null);
        setDigits(['', '', '', '', '', '']);
        const msg = confirmAckLost
          ? 'Yêu cầu xác nhận trước đó có thể đã hoàn tất khi mất kết nối, nên mã xác thực đổi mật khẩu hiện không còn hiệu lực. Bạn có thể thử đăng nhập với mật khẩu mới hoặc xin mã OTP mới.'
          : (res.json as { message?: string } | null)?.message ||
            'Phiên đặt lại mật khẩu đã hết hạn hoặc bị thay thế. Vui lòng nhập mã OTP mới nhất hoặc gửi lại mã OTP.';
        setErrorMessage(msg);
        setStatusAnnouncement(msg);
        setStep('OTP');
        return;
      }

      if (res.status >= 500 || code === 'SERVICE_UNAVAILABLE' || !res.json) {
        setConfirmAckLost(true);
        setErrorMessage(
          'Chưa nhận được xác nhận từ máy chủ; yêu cầu đổi mật khẩu có thể đã hoàn tất hoặc chưa kịp lưu. Bạn có thể thử đăng nhập bằng mật khẩu mới hoặc thử lại.'
        );
        return;
      }

      const msg =
        (res.json as { message?: string } | null)?.message ||
        PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE;
      setErrorMessage(msg);
    } catch {
      if (seqAtSend !== recoveryFlowSeqRef.current) return;
      setConfirmAckLost(true);
      setErrorMessage(
        'Mất kết nối trong lúc chờ xác nhận lưu mật khẩu; thay đổi có thể đã được ghi nhận. Bạn có thể thử đăng nhập với mật khẩu mới hoặc thử lại.'
      );
    } finally {
      window.clearTimeout(timeoutId);
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (seqAtSend === recoveryFlowSeqRef.current) {
        setSubmitting(false);
      }
    }
  };

  const stepIndex = step === 'EMAIL' ? 1 : step === 'OTP' ? 2 : 3;

  return (
    <div ref={sakugaScopeRef} data-sakuga-local-surface className={`${styles.pageWrapper} ${sakugaStyles.scope}`}>
      <SubNavHeader
        backHref="/auth/login"
        backLabel="Quay lại Đăng nhập"
        breadcrumbCurrent="Khôi phục mật khẩu"
      />

      <div className={styles.mainContainer}>
        <div className={styles.doubleStageLayout}>
          <AuthStageLeft customSubtitle="Khôi phục mật khẩu an toàn theo 3 bước xác thực mã OTP 6 chữ số gửi qua email đã đăng ký." />

          <section className={styles.authCard} aria-label="Quy trình khôi phục mật khẩu">
            <div className={styles.stepper} style={{ marginBottom: 20, marginTop: 0 }}>
              {[
                { num: 1, title: '1. Nhập Email', status: stepIndex > 1 ? 'Đã tiếp nhận' : stepIndex === 1 ? 'Đang thực hiện' : 'Chờ xử lý' },
                { num: 2, title: '2. Xác thực OTP', status: stepIndex > 2 ? 'Đã xác thực' : stepIndex === 2 ? 'Nhập 6 chữ số' : 'Chờ Bước 1' },
                { num: 3, title: '3. Mật khẩu mới', status: step === 'DONE' ? 'Hoàn tất' : stepIndex === 3 ? 'Đang thiết lập' : 'Chờ Bước 2' },
              ].map((item) => {
                const isDone = stepIndex > item.num || step === 'DONE';
                const isActive = stepIndex === item.num && step !== 'DONE';
                return (
                  <div
                    key={item.num}
                    className={`${styles.stepItem} ${isActive ? styles.stepItemActive : ''} ${isDone ? styles.stepItemCompleted : ''}`}
                    style={{ padding: '10px 14px' }}
                  >
                    <span
                      className={`${styles.stepBadge} ${isActive ? styles.stepBadgeActive : ''} ${isDone ? styles.stepBadgeCompleted : ''}`}
                      aria-hidden="true"
                    >
                      {item.num}
                    </span>
                    <div className={styles.stepInfoCol}>
                      <span className={styles.stepItemTitle}>{item.title}</span>
                      <span className={styles.stepItemStatus}>{item.status}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {step === 'EMAIL' ? (
              <ForgotPasswordStepEmail
                email={emailInput}
                onEmailChange={setEmailInput}
                onSubmit={handleRequestSubmit}
                submitting={submitting}
                errorMessage={errorMessage}
              />
            ) : null}

            {step === 'OTP' ? (
              <ForgotPasswordStepOtp
                enteredEmail={enteredEmail}
                digits={digits}
                onDigitsChange={handleOtpDigitsChange}
                onChangeEmail={handleChangeEmail}
                onSubmitOtp={handleVerifyOtp}
                onResendOtp={handleResendOtp}
                submitting={submitting}
                resending={resending}
                cooldownSecondsRemaining={cooldownRemaining}
                estimatedExpired={estimatedExpired}
                errorMessage={errorMessage}
                statusAnnouncement={statusAnnouncement}
                showTryLoginLink={confirmAckLost}
              />
            ) : null}

            {step === 'NEW_PASSWORD' ? (
              <ForgotPasswordStepNewPassword
                onSubmitNewPassword={handleConfirmNewPassword}
                submitting={submitting}
                errorMessage={errorMessage}
                showTryLoginLink={confirmAckLost}
              />
            ) : null}

            {step === 'DONE' ? (
              <div className={styles.form} data-testid="recovery-done-panel">
                <div className={styles.authCardHeader}>
                  <CheckCircle2 size={32} color="#22c55e" aria-hidden="true" />
                  <h1 className={styles.authHeading} style={{ marginTop: 8 }}>
                    Mật Khẩu Đã Được Cập Nhật
                  </h1>
                  <p className={styles.authSubheading}>
                    Mật khẩu mới đã có hiệu lực và toàn bộ phiên đăng nhập trước đó đã được đăng xuất an toàn. Vui lòng đăng nhập lại bằng mật khẩu mới.
                  </p>
                </div>

                {cacheCleanupWarning ? (
                  <div
                    className={styles.infoNotice}
                    role="status"
                    data-testid="recovery-cache-cleanup-warning"
                  >
                    <span>{cacheCleanupWarning}</span>
                  </div>
                ) : null}

                <Link href="/auth/login" className={styles.submitBtn} data-testid="recovery-go-login-btn">
                  Đăng nhập với mật khẩu mới
                </Link>
              </div>
            ) : null}
          </section>
        </div>

        <AuthSecurityPledge />
      </div>

      <SakugaWedges />
      <SakugaFxCanvas ref={fxCanvasRef} />
    </div>
  );
};
