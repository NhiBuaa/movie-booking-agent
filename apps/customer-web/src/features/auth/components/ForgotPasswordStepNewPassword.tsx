'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Lock, ShieldAlert } from 'lucide-react';
import { validateResetPasswordPairClient } from '@platform/contracts';
import { calculatePasswordStrength } from '../model/auth-state';
import styles from '../styles/auth.module.css';

export interface ForgotPasswordStepNewPasswordProps {
  onSubmitNewPassword: (newPassword: string, confirmPassword: string) => void;
  submitting: boolean;
  errorMessage: string | null;
  showTryLoginLink?: boolean;
}

export const ForgotPasswordStepNewPassword: React.FC<ForgotPasswordStepNewPasswordProps> = ({
  onSubmitNewPassword,
  submitting,
  errorMessage,
  showTryLoginLink = false,
}) => {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  let clientValidationError: string | null = null;
  let pairValid = false;
  if (newPassword.length > 0 || confirmPassword.length > 0) {
    try {
      validateResetPasswordPairClient(newPassword, confirmPassword);
      pairValid = true;
    } catch (err) {
      clientValidationError = err instanceof Error ? err.message : 'Mật khẩu mới chưa hợp lệ.';
    }
  }

  const strength = calculatePasswordStrength(newPassword.normalize('NFC'));
  const codePointsCount = Array.from(newPassword.normalize('NFC')).length;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pairValid || submitting) return;
    onSubmitNewPassword(newPassword, confirmPassword);
  };

  return (
    <form className={styles.form} onSubmit={handleSubmit} noValidate>
      <div className={styles.authCardHeader}>
        <span className={styles.stepBadgePill}>Bước 3 / 3 · Thiết lập mật khẩu mới</span>
        <h1 ref={headingRef} tabIndex={-1} className={styles.authHeading}>Thiết Lập Mật Khẩu Mới</h1>
        <p className={styles.authSubheading}>
          Tuân thủ quy tắc bảo mật tài khoản Cinora (PWD-001–004). Mật khẩu mới phải dài{' '}
          <strong>15–128 ký tự chuẩn Unicode NFC</strong> và không thuộc danh sách mật khẩu bị lộ.
        </p>
      </div>

      <div className={styles.infoNotice} data-testid="recovery-session-invalidation-notice">
        <ShieldAlert size={18} color="#da291c" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span>
          Khi lưu mật khẩu mới, <strong>toàn bộ phiên đăng nhập cũ trên mọi thiết bị — bao gồm phiên hiện tại trên trình duyệt này — sẽ bị vô hiệu hóa ngay lập tức</strong> và bạn cần đăng nhập lại.
        </span>
      </div>

      {errorMessage ? (
        <div className={styles.errorAlert} role="alert" data-testid="recovery-step3-error">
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

      <div className={styles.inputGroup}>
        <label htmlFor="recovery-new-password" className={styles.label}>
          Mật khẩu mới (15–128 ký tự NFC)
        </label>
        <div className={styles.inputWrapper}>
          <Lock className={styles.inputIcon} aria-hidden="true" />
          <input
            id="recovery-new-password"
            name="newPassword"
            type={showNew ? 'text' : 'password'}
            autoComplete="new-password"
            required
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Ít nhất 15 ký tự bảo mật..."
            className={`${styles.inputField} ${styles.inputFieldWithToggle}`}
            data-sakuga-input=""
            style={{ paddingLeft: 42 }}
            aria-describedby="recovery-pwd-policy-hint"
            data-testid="recovery-new-password-input"
          />
          <div className={styles.eyeBtnSlot}>
            <button
              type="button"
              className={styles.eyeBtn}
              onClick={() => setShowNew((prev) => !prev)}
              aria-pressed={showNew}
              aria-label={showNew ? 'Ẩn mật khẩu mới' : 'Hiện mật khẩu mới'}
              data-sakuga-button=""
              data-testid="recovery-toggle-new-password"
            >
              {showNew ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
            </button>
          </div>
        </div>

        <div id="recovery-pwd-policy-hint" className={styles.strengthMeter}>
          <div className={styles.strengthBars} aria-hidden="true">
            {[1, 2, 3].map((bar) => (
              <div
                key={bar}
                className={styles.strengthBar}
                style={{ backgroundColor: strength.score >= bar && newPassword.length > 0 ? strength.color : undefined }}
              />
            ))}
          </div>
          <span className={styles.strengthText}>
            Độ dài chuẩn NFC hiện tại: {codePointsCount} / 15–128 ký tự (giữ nguyên khoảng trắng đầu/cuối nếu nhập).
          </span>
        </div>
      </div>

      <div className={styles.inputGroup}>
        <label htmlFor="recovery-confirm-password" className={styles.label}>
          Nhập lại mật khẩu mới
        </label>
        <div className={styles.inputWrapper}>
          <Lock className={styles.inputIcon} aria-hidden="true" />
          <input
            id="recovery-confirm-password"
            name="confirmPassword"
            type={showConfirm ? 'text' : 'password'}
            autoComplete="new-password"
            required
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Nhập lại chính xác mật khẩu mới..."
            className={`${styles.inputField} ${styles.inputFieldWithToggle}`}
            data-sakuga-input=""
            style={{ paddingLeft: 42 }}
            data-testid="recovery-confirm-password-input"
          />
          <div className={styles.eyeBtnSlot}>
            <button
              type="button"
              className={styles.eyeBtn}
              onClick={() => setShowConfirm((prev) => !prev)}
              aria-pressed={showConfirm}
              aria-label={showConfirm ? 'Ẩn mật khẩu xác nhận' : 'Hiện mật khẩu xác nhận'}
              data-sakuga-button=""
              data-testid="recovery-toggle-confirm-password"
            >
              {showConfirm ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
            </button>
          </div>
        </div>

        {newPassword.length > 0 && confirmPassword.length > 0 ? (
          <div
            className={`${styles.matchFeedback} ${pairValid ? styles.matchSuccess : styles.matchError}`}
            data-testid="recovery-password-match-feedback"
          >
            {pairValid ? (
              <>
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>Mật khẩu khớp và đạt quy tắc độ dài chuẩn NFC.</span>
              </>
            ) : (
              <>
                <AlertCircle size={14} aria-hidden="true" />
                <span>{clientValidationError}</span>
              </>
            )}
          </div>
        ) : null}
      </div>

      <button
        type="submit"
        className={styles.submitBtn}
        data-sakuga-primary-button=""
        disabled={!pairValid || submitting}
        data-testid="recovery-save-password-btn"
      >
        {submitting ? 'Đang lưu mật khẩu mới...' : 'Lưu mật khẩu mới'}
      </button>
    </form>
  );
};
