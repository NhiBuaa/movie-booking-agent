'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  ProfileErrorCode,
  validateChangePasswordClientFormat,
  type ChangeCustomerPasswordRequest,
} from '@platform/contracts';
import { ProfileClientError } from '../../../lib/profile-client.ts';
import type { PasswordChangeLockResult } from '../../auth/model/session-context.ts';
import styles from '../styles/profile.module.css';

export interface ChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmitChangePassword: (input: ChangeCustomerPasswordRequest) => Promise<PasswordChangeLockResult>;
  onSuccessRedirect: (outcome?: PasswordChangeLockResult) => void;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
}

/**
 * S27 Change Password Modal (T026 / N8 / FR-016):
 * - Three password inputs always initialized empty (`''`).
 * - Escape key dismisses modal (when idle) and returns focus to the trigger button.
 * - Uses `validateChangePasswordClientFormat` preserving NFKC equivalence for legacy/unchanged checks.
 * - On FR-016 timeout/uncertain response: clears local secret inputs and routes cleanly to `/auth/login`.
 */
export const ChangePasswordModal: React.FC<ChangePasswordModalProps> = ({
  isOpen,
  onClose,
  onSubmitChangePassword,
  onSuccessRedirect,
  returnFocusRef,
}) => {
  const titleId = useId();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const currentInputRef = useRef<HTMLInputElement | null>(null);

  const clearSecretsAndClose = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setErrorMessage(null);
    onClose();
    returnFocusRef?.current?.focus();
  };

  useEffect(() => {
    if (!isOpen) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setErrorMessage(null);
      return;
    }
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setErrorMessage(null);
    currentInputRef.current?.focus();

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !isSubmitting) {
        ev.preventDefault();
        clearSecretsAndClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmitting) return;

    if (!currentPassword) {
      setErrorMessage('Vui lòng nhập mật khẩu hiện tại.');
      return;
    }

    const clientCheck = validateChangePasswordClientFormat(newPassword, confirmPassword, currentPassword);
    if (!clientCheck.ok) {
      if (clientCheck.reason === 'MISMATCH') {
        setErrorMessage('Mật khẩu xác nhận không khớp với mật khẩu mới.');
      } else if (clientCheck.reason === 'TOO_LONG') {
        setErrorMessage('Mật khẩu mới vượt quá giới hạn tối đa 128 ký tự chuẩn Unicode.');
      } else {
        setErrorMessage('Mật khẩu mới phải có tối thiểu 15 ký tự chuẩn Unicode.');
      }
      return;
    }

    setErrorMessage(null);
    setIsSubmitting(true);
    try {
      const outcome = await onSubmitChangePassword({
        currentPassword,
        newPassword,
        confirmPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      if (
        outcome.outcome === 'CONFIRMED' ||
        outcome.outcome === 'UNCERTAIN_TIMEOUT' ||
        outcome.changed ||
        outcome.uncertainTimeout
      ) {
        onClose();
        onSuccessRedirect(outcome);
      }
    } catch (err) {
      if (err instanceof ProfileClientError) {
        if (err.code === ProfileErrorCode.COMPROMISED_PASSWORD_REUSE) {
          setErrorMessage(
            'Mật khẩu mới nằm trong danh sách từng bị rò rỉ hoặc trùng mật khẩu đã đánh dấu lộ. Vui lòng chọn mật khẩu khác.'
          );
        } else if (err.code === ProfileErrorCode.PASSWORD_UNCHANGED) {
          setErrorMessage('Mật khẩu mới trùng với mật khẩu hiện tại (không có thay đổi).');
        } else if (err.code === ProfileErrorCode.REAUTH_RATE_LIMITED) {
          setErrorMessage(
            `Bạn đã nhập sai mật khẩu hiện tại quá nhiều lần. Vui lòng thử lại sau ${err.retryAfterSeconds ?? 900} giây.`
          );
        } else if (err.code === ProfileErrorCode.SERVICE_UNAVAILABLE || err.status >= 500) {
          // FR-016: clear local secrets & guide safely to login re-verification after timeout
          setCurrentPassword('');
          setNewPassword('');
          setConfirmPassword('');
          setErrorMessage(
            'Hết thời gian chờ hoặc mất kết nối khi đổi mật khẩu. Dữ liệu nhạy cảm đã được xóa trên trình duyệt; vui lòng đăng nhập lại để xác minh trạng thái phiên.'
          );
        } else {
          setErrorMessage(err.message);
        }
      } else {
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setErrorMessage(
          'Hết thời gian chờ kết nối với máy chủ Identity. Vui lòng đăng nhập lại để xác minh phiên.'
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className={styles.modalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="change-password-modal"
    >
      <div className={styles.modalCard}>
        <div className={styles.modalHeader}>
          <h3 id={titleId} className={styles.modalTitle}>
            Đổi mật khẩu tài khoản
          </h3>
          <button
            type="button"
            className={styles.modalCloseBtn}
            aria-label="Đóng hộp thoại đổi mật khẩu"
            onClick={() => {
              if (!isSubmitting) clearSecretsAndClose();
            }}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <p className={styles.sectionDesc}>
          Sau khi đổi mật khẩu thành công, toàn bộ phiên đang đăng nhập (bao gồm phiên hiện tại) sẽ bị thu hồi và yêu cầu
          đăng nhập lại.
        </p>

        {errorMessage && (
          <div className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert" data-testid="change-password-error">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className={styles.fieldGroup}>
            <label htmlFor="modal-current-password" className={styles.fieldLabel}>
              Mật khẩu hiện tại
            </label>
            <input
              ref={currentInputRef}
              id="modal-current-password"
              type="password"
              autoComplete="current-password"
              className={styles.inputControl}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              disabled={isSubmitting}
              required
            />
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor="modal-new-password" className={styles.fieldLabel}>
              Mật khẩu mới (tối thiểu 15 ký tự)
            </label>
            <input
              id="modal-new-password"
              type="password"
              autoComplete="new-password"
              className={styles.inputControl}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              disabled={isSubmitting}
              required
            />
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor="modal-confirm-password" className={styles.fieldLabel}>
              Xác nhận mật khẩu mới
            </label>
            <input
              id="modal-confirm-password"
              type="password"
              autoComplete="new-password"
              className={styles.inputControl}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={isSubmitting}
              required
            />
          </div>

          <div className={styles.modalActions}>
            <button
              type="button"
              className={styles.modalCancelBtn}
              onClick={clearSecretsAndClose}
              disabled={isSubmitting}
            >
              Hủy bỏ
            </button>
            <button
              type="submit"
              className={styles.modalSubmitBtn}
              data-testid="change-password-submit-btn"
              disabled={isSubmitting}
            >
              {isSubmitting ? 'ĐANG ĐỔI MẬT KHẨU...' : 'XÁC NHẬN ĐỔI MẬT KHẨU'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
