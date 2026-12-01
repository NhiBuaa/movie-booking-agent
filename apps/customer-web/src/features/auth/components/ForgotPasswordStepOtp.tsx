'use client';

import React, { useRef } from 'react';
import Link from 'next/link';
import { AlertCircle, Clock, ArrowLeft } from 'lucide-react';
import styles from '../styles/auth.module.css';

export interface ForgotPasswordStepOtpProps {
  enteredEmail: string;
  digits: readonly string[];
  onDigitsChange: (nextDigits: string[]) => void;
  onChangeEmail: () => void;
  onSubmitOtp: (e: React.FormEvent) => void;
  onResendOtp: () => void;
  submitting: boolean;
  resending: boolean;
  cooldownSecondsRemaining: number;
  estimatedExpired: boolean;
  errorMessage: string | null;
  statusAnnouncement: string;
  showTryLoginLink?: boolean;
}

export const ForgotPasswordStepOtp: React.FC<ForgotPasswordStepOtpProps> = ({
  enteredEmail,
  digits,
  onDigitsChange,
  onChangeEmail,
  onSubmitOtp,
  onResendOtp,
  submitting,
  resending,
  cooldownSecondsRemaining,
  estimatedExpired,
  errorMessage,
  statusAnnouncement,
  showTryLoginLink = false,
}) => {
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);

  const focusBox = (idx: number) => {
    const clamped = Math.max(0, Math.min(5, idx));
    inputRefs.current[clamped]?.focus();
  };

  const applyPasteDigits = (startIdx: number, pastedText: string) => {
    const cleaned = pastedText.replace(/[\s-]+/g, '').replace(/\D+/g, '');
    if (!cleaned) return;
    const next = [...digits];
    // Fill from start if 6 digits are pasted at once so users don't lose leading zero
    const anchor = cleaned.length >= 6 ? 0 : startIdx;
    let cursor = anchor;
    for (let i = 0; i < cleaned.length && cursor < 6; i += 1, cursor += 1) {
      next[cursor] = cleaned[i]!;
    }
    onDigitsChange(next);
    focusBox(Math.min(5, cursor));
  };

  const handleBoxChange = (idx: number, rawValue: string) => {
    const onlyDigits = rawValue.replace(/\D+/g, '');
    if (onlyDigits.length > 1) {
      applyPasteDigits(idx, onlyDigits);
      return;
    }
    const next = [...digits];
    next[idx] = onlyDigits.slice(-1);
    onDigitsChange(next);
    if (onlyDigits.length === 1 && idx < 5) {
      focusBox(idx + 1);
    }
  };

  const handleBoxKeyDown = (idx: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (!digits[idx] && idx > 0) {
        e.preventDefault();
        const next = [...digits];
        next[idx - 1] = '';
        onDigitsChange(next);
        focusBox(idx - 1);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusBox(idx - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusBox(idx + 1);
    }
  };

  const otpJoined = digits.join('');
  const canSubmitOtp = /^\d{6}$/.test(otpJoined) && !submitting && !resending;

  return (
    <form className={styles.form} onSubmit={onSubmitOtp} noValidate>
      <div className={styles.authCardHeader}>
        <span className={styles.stepBadgePill}>Bước 2 / 3 · Xác thực OTP 6 chữ số</span>
        <h1 className={styles.authHeading}>Xác Thực Mã OTP</h1>
        <p className={styles.cardSubtitle}>
          Nếu tài khoản tồn tại, mã xác thực gồm 6 chữ số đã được gửi tới{' '}
          <strong style={{ color: '#ffffff', wordBreak: 'break-all' }} data-testid="recovery-entered-email">
            {enteredEmail}
          </strong>
          .
        </p>
        <div>
          <button
            type="button"
            className={styles.resendBtn}
            onClick={onChangeEmail}
            data-sakuga-button=""
            style={{ minHeight: 44, padding: '8px 0' }}
            data-testid="recovery-change-email-btn"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Thay đổi địa chỉ email</span>
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div className={styles.errorAlert} role="alert" data-testid="recovery-step2-error">
          <AlertCircle size={18} color="#da291c" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <div>
            <span>{errorMessage}</span>
            {showTryLoginLink ? (
              <div style={{ marginTop: 8 }}>
                <Link
                  href="/auth/login"
                  className={styles.resendBtn}
                  data-testid="recovery-try-login-link"
                >
                  Thử đăng nhập với mật khẩu mới
                </Link>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {estimatedExpired && !errorMessage ? (
        <div className={styles.infoNotice} data-testid="recovery-estimated-expired-notice">
          <Clock size={16} color="#eab308" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>
            Thời hạn xác thực ước tính (15 phút) của mã gần nhất đã kết thúc. Bạn vẫn có thể thử mã vừa nhận hoặc bấm Gửi lại mã OTP.
          </span>
        </div>
      ) : null}

      <fieldset style={{ border: 'none', padding: 0, margin: 0 }}>
        <legend className={styles.label} style={{ marginBottom: 10 }}>
          Nhập 6 chữ số OTP (giữ nguyên số 0 ở đầu nếu có)
        </legend>

        <div className={styles.otpGrid} style={{ gap: 6 }}>
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <input
              key={idx}
              ref={(el) => {
                inputRefs.current[idx] = el;
              }}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={idx === 0 ? 6 : 1}
              autoComplete={idx === 0 ? 'one-time-code' : 'off'}
              aria-label={`Chữ số thứ ${idx + 1} trên 6`}
              value={digits[idx] ?? ''}
              onChange={(e) => handleBoxChange(idx, e.target.value)}
              onKeyDown={(e) => handleBoxKeyDown(idx, e)}
              onPaste={(e) => {
                e.preventDefault();
                applyPasteDigits(idx, e.clipboardData.getData('text'));
              }}
              className={styles.otpBox}
              data-sakuga-input=""
              style={{ minHeight: 48, minWidth: 0, padding: 0 }}
              data-testid={`recovery-otp-box-${idx}`}
            />
          ))}
        </div>
      </fieldset>

      <div className={styles.timerRow} style={{ flexWrap: 'wrap', gap: 10 }}>
        <span className={styles.timerBadge} data-testid="recovery-otp-validity-hint">
          <Clock size={14} aria-hidden="true" />
          <span>Hiệu lực mã: tối đa 15 phút</span>
        </span>

        {cooldownSecondsRemaining > 0 ? (
          <span style={{ color: '#b3b3b3' }} data-testid="recovery-resend-cooldown">
            Gửi lại sau {cooldownSecondsRemaining}s
          </span>
        ) : (
          <button
            type="button"
            onClick={onResendOtp}
            disabled={resending}
            className={styles.resendBtn}
            data-sakuga-button={resending ? undefined : ''}
            style={{ minHeight: 44, padding: '8px 4px' }}
            data-testid="recovery-resend-otp-btn"
          >
            {resending ? 'Đang gửi lại...' : 'Gửi lại mã OTP'}
          </button>
        )}
      </div>

      {/* Polite aria-live announces errors and 60s readiness completion without announcing each second */}
      <div className={styles.srOnly} aria-live="polite" data-testid="recovery-otp-aria-live">
        {statusAnnouncement}
      </div>

      <button
        type="submit"
        className={styles.submitBtn}
        data-sakuga-primary-button=""
        disabled={!canSubmitOtp}
        data-testid="recovery-verify-otp-btn"
      >
        {submitting ? 'Đang xác thực mã...' : 'Xác thực OTP'}
      </button>

      <div className={styles.guestRecoveryBox}>
        <p className={styles.guestRecoveryTitle}>
          Chưa truy cập được hộp thư ngay lúc này? Bạn có thể tiếp tục xem lịch chiếu.
        </p>
        <Link href="/movies" className={styles.guestBtn} style={{ minHeight: 44 }} data-testid="recovery-guest-discovery-btn">
          Khám phá phim với tư cách Khách
        </Link>
      </div>
    </form>
  );
};
