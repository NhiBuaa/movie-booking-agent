'use client';

import React, { useEffect, useRef } from 'react';
import Link from 'next/link';
import { MailCheck } from 'lucide-react';
import { UNIFIED_REGISTRATION_SUCCESS_MESSAGE } from '@platform/contracts';
import styles from '../styles/auth.module.css';

export interface RegistrationSuccessViewProps {
  message?: string;
  /**
   * Aligns with 007 spec Sec. 166 Case 1/2/3 when integrated with A-02 verification email service.
   */
  resendCapability?: 'unavailable' | 'available' | 'cooldown';
  cooldownSeconds?: number;
  isResending?: boolean;
  resendStatusMessage?: string | null;
  resendErrorMessage?: string | null;
  onResendClick?: () => void;
  onVerifyNavigate?: () => void;
}

export const RegistrationSuccessView: React.FC<RegistrationSuccessViewProps> = ({
  message,
  resendCapability = 'unavailable',
  cooldownSeconds = 0,
  isResending = false,
  resendStatusMessage = null,
  resendErrorMessage = null,
  onResendClick,
  onVerifyNavigate,
}) => {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, behavior: 'auto' });
      } catch {
        // JSDOM may define unimplemented scrollTo stub
      }
    }
  }, []);
  const displayMessage =
    message && message.trim().length > 0 ? message : UNIFIED_REGISTRATION_SUCCESS_MESSAGE;

  return (
    <section
      className={styles.successPanel}
      data-testid="registration-success-view"
      aria-labelledby="registration-success-heading"
    >
      <div className={styles.successIconWrap} aria-hidden="true">
        <MailCheck size={28} />
      </div>

      <h1
        id="registration-success-heading"
        ref={headingRef}
        tabIndex={-1}
        className={styles.successTitle}
      >
        Yêu cầu đăng ký đã được tiếp nhận
      </h1>

      <p className={styles.successBody} data-testid="registration-success-message">
        {displayMessage}
      </p>

      <div className={styles.successActions}>
        <Link
          href="/auth/verify-email"
          onNavigate={onVerifyNavigate}
          className={styles.submitBtn}
          data-sakuga-confirm
          data-testid="go-verify-email-link"
        >
          Nhập mã OTP xác minh email
        </Link>

        <Link href="/auth/login" className={styles.secondaryActionLink} data-sakuga-button>
          Quay về đăng nhập
        </Link>

        <Link href="/auth/forgot-password" className={styles.secondaryActionLink} data-sakuga-button>
          Khôi phục mật khẩu
        </Link>

        {resendCapability === 'available' ? (
          <button
            type="button"
            data-sakuga-button
            data-testid="resend-verification-btn"
            className={styles.secondaryActionBtn}
            onClick={onResendClick}
            disabled={isResending}
          >
            {isResending ? 'Đang gửi lại email xác minh...' : 'Gửi lại email xác minh'}
          </button>
        ) : (
          <button
            type="button"
            disabled
            data-testid="resend-verification-btn"
            className={styles.secondaryActionBtn}
          >
            {resendCapability === 'cooldown' && cooldownSeconds > 0
              ? `Gửi lại email xác minh (chờ ${cooldownSeconds}s)`
              : 'Gửi lại email xác minh'}
          </button>
        )}
      </div>

      {resendErrorMessage && (
        <p className={styles.errorAlert} role="alert" data-testid="resend-error-message">
          {resendErrorMessage}
        </p>
      )}

      {resendStatusMessage && (
        <p className={styles.infoNotice} role="status" data-testid="resend-status-message">
          {resendStatusMessage}
        </p>
      )}

      {resendCapability === 'unavailable' && (
        <p className={styles.resendNote} data-testid="resend-unavailable-notice" role="status">
          Tính năng gửi lại đang chuẩn bị và sẽ mở khi dịch vụ gửi email xác minh (A-02) hoàn tất tích hợp.
        </p>
      )}
    </section>
  );
};
