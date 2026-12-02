'use client';

import React from 'react';
import Link from 'next/link';
import { AlertCircle, Mail, PhoneCall } from 'lucide-react';
import styles from '../styles/auth.module.css';

export interface ForgotPasswordStepEmailProps {
  email: string;
  onEmailChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  submitting: boolean;
  errorMessage: string | null;
}

export const ForgotPasswordStepEmail: React.FC<ForgotPasswordStepEmailProps> = ({
  email,
  onEmailChange,
  onSubmit,
  submitting,
  errorMessage,
}) => {
  return (
    <form className={styles.form} onSubmit={onSubmit} noValidate>
      <div className={styles.authCardHeader}>
        <span className={styles.stepBadgePill}>Bước 1 / 3 · Khôi phục qua Email</span>
        <h1 className={styles.authHeading}>Khôi Phục Mật Khẩu</h1>
        <p className={styles.authSubheading}>
          Nhập địa chỉ email đã đăng ký tài khoản Cinora. Chúng tôi sẽ gửi mã xác thực OTP gồm 6 chữ số đến hộp thư của bạn.
        </p>
      </div>

      {errorMessage ? (
        <div className={styles.errorAlert} role="alert" data-testid="recovery-step1-error">
          <AlertCircle size={18} color="#da291c" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      <div className={styles.inputGroup}>
        <label htmlFor="recovery-email-input" className={styles.label}>
          Địa chỉ Email
        </label>
        <div className={styles.inputWrapper}>
          <Mail className={styles.inputIcon} aria-hidden="true" />
          <input
            id="recovery-email-input"
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => onEmailChange(e.target.value)}
            placeholder="khachhang@example.com"
            className={styles.inputField}
            data-sakuga-input=""
            style={{ paddingLeft: 42 }}
            aria-describedby="recovery-email-hint"
            data-testid="recovery-email-input"
          />
        </div>
        <span id="recovery-email-hint" className={styles.strengthText}>
          Tính năng khôi phục chỉ hỗ trợ xác thực qua Email (không hỗ trợ đặt lại qua số điện thoại).
        </span>
      </div>

      <button
        type="submit"
        className={styles.submitBtn}
        data-sakuga-primary-button=""
        disabled={submitting}
        data-testid="recovery-send-otp-btn"
      >
        {submitting ? 'Đang gửi yêu cầu...' : 'Gửi mã xác thực OTP'}
      </button>

      <div className={styles.supportHotlineBox} data-testid="recovery-support-hotline-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <PhoneCall size={15} color="#da291c" aria-hidden="true" />
          <strong>Hotline CSKH: 1900-CINORA</strong>
        </div>
        <p style={{ margin: 0 }}>
          Tổng đài hỗ trợ giải đáp chung về tài khoản và đặt vé. Tổng đài viên{' '}
          <strong>không thể</strong> cấp lại mã OTP hay đặt lại mật khẩu hộ bạn qua điện thoại.
        </p>
      </div>

      <div className={styles.switchAuthRow}>
        <span>Đã nhớ mật khẩu?</span>
        <Link href="/auth/login" className={styles.switchAuthLink} data-testid="recovery-back-to-login-link">
          Quay lại Đăng nhập
        </Link>
      </div>
    </form>
  );
};
