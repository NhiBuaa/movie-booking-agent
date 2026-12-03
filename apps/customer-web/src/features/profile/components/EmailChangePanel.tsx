'use client';

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, HelpCircle, Mail, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  ProfileErrorCode,
  applyEmailChangeCurrentSyncOutcome,
  applyEmailChangeRequestOutcome,
  applyInitiateEmailChangeOutcome,
  toEmailChangeSyncFromProfile,
  type CustomerProfileView,
  type EmailChangeClientState,
  type EmailChangeSide,
  type ProfileErrorResponse,
} from '@platform/contracts';
import { ProfileClientError, formatIsoTimestampToVn, profileClient } from '../../../lib/profile-client.ts';
import styles from '../styles/profile.module.css';

export interface EmailChangePanelProps {
  profile: CustomerProfileView;
  isReadOnly: boolean;
  emailChangeEnabled?: boolean;
  onEmailCommitted: (newEmail: string) => Promise<void> | void;
  getNowMs?: () => number;
}

export function createEmptyEmailChangeState(userId: string, sessionId: string): EmailChangeClientState {
  return {
    userId,
    sessionId,
    activeRequest: null,
    appliedMutationGen: 0,
    latestServerRevision: null,
    latestServerObservedAtMs: null,
    latestAppliedNowMs: null,
    latestInitiateSeq: 0,
    terminalRequestIds: [],
  };
}

export function initializeEmailChangeStateFromProfile(
  profile: CustomerProfileView,
  nowMs: number
): EmailChangeClientState {
  const empty = createEmptyEmailChangeState(profile.userId, profile.session.id);
  const res = applyEmailChangeCurrentSyncOutcome(
    empty,
    {
      kind: 'profile',
      userId: profile.userId,
      sessionId: profile.session.id,
      capturedMutationGen: 0,
      referenceNowMs: nowMs,
    },
    toEmailChangeSyncFromProfile(profile),
    nowMs
  );
  return res.state;
}

function toProfileErrorPayload(err: unknown, nowMs: number = Date.now()): { isTimeout: boolean; error: ProfileErrorResponse } {
  const timestamp = new Date(nowMs).toISOString();
  if (err instanceof ProfileClientError) {
    const code = err.code as ProfileErrorResponse['error']['code'];
    if (err.status === 408 || err.status === 504) {
      return {
        isTimeout: true,
        error: {
          success: false,
          timestamp,
          error: { code, message: err.message },
        },
      };
    }
    return {
      isTimeout: false,
      error: {
        success: false,
        timestamp,
        error: {
          code,
          message: err.message,
          ...(err.field ? { field: err.field } : {}),
          ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          ...(err.remainingAttempts !== undefined ? { remainingAttempts: err.remainingAttempts } : {}),
        },
      },
    };
  }
  const msg = err instanceof Error ? err.message : 'Kết nối tạm thời gián đoạn.';
  const looksLikeAbort =
    err instanceof Error && (err.name === 'AbortError' || /timeout|timed out|aborted/i.test(err.message));
  return {
    isTimeout: looksLikeAbort,
    error: {
      success: false,
      timestamp,
      error: {
        code: ProfileErrorCode.SERVICE_UNAVAILABLE,
        message: msg,
      },
    },
  };
}

function extractSixDigits(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6);
}

/**
 * S27 Dual-OTP Email Change Panel (T032):
 * - Synchronizes `/profile`, `/email-change/current`, `/initiate`, `/verify-otp`, `/cancel`, `/commit`
 *   through unified monotonic reducers checking `observedAt` and TTL on every revision (`R4a`/`R4b`).
 * - Supports independent or concurrent `OLD` & `NEW` 6-digit OTP verification with full paste ergonomics.
 * - Preserves `SP-01 = A` neutral initiation messaging and `Q163` lost-old-mailbox `/help` guidance.
 */
const DEFAULT_GET_NOW_MS = () => Date.now();

export const EmailChangePanel: React.FC<EmailChangePanelProps> = ({
  profile,
  isReadOnly,
  emailChangeEnabled = false,
  onEmailCommitted,
  getNowMs = DEFAULT_GET_NOW_MS,
}) => {
  const newEmailInputId = useId();
  const currentPasswordInputId = useId();
  const oldOtpInputId = useId();
  const newOtpInputId = useId();

  const getNowMsRef = useRef(getNowMs);
  getNowMsRef.current = getNowMs;

  const [clientState, setClientState] = useState<EmailChangeClientState>(() =>
    initializeEmailChangeStateFromProfile(profile, getNowMsRef.current())
  );
  const clientStateRef = useRef<EmailChangeClientState>(clientState);

  const [isComposerOpen, setIsComposerOpen] = useState(false);
  const [newEmailInput, setNewEmailInput] = useState('');
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [oldOtpInput, setOldOtpInput] = useState('');
  const [newOtpInput, setNewOtpInput] = useState('');

  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [isInitiating, setIsInitiating] = useState(false);
  const [isVerifyingOld, setIsVerifyingOld] = useState(false);
  const [isVerifyingNew, setIsVerifyingNew] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [isSyncingCurrent, setIsSyncingCurrent] = useState(false);

  const initiateSeqRef = useRef(0);
  const commandSeqRef = useRef(0);

  const updateClientState = useCallback((next: EmailChangeClientState) => {
    clientStateRef.current = next;
    setClientState(next);
  }, []);

  // Reconcile incoming /profile projection and enforce (userId, sessionId) boundary isolation (R4a / R4b)
  useEffect(() => {
    const nowMs = getNowMsRef.current();
    const prev = clientStateRef.current;

    if (prev.userId !== profile.userId || prev.sessionId !== profile.session.id) {
      initiateSeqRef.current = 0;
      commandSeqRef.current = 0;
      setIsComposerOpen(false);
      setNewEmailInput('');
      setCurrentPasswordInput('');
      setOldOtpInput('');
      setNewOtpInput('');
      setStatusNotice(null);
      setErrorNotice(null);
      updateClientState(initializeEmailChangeStateFromProfile(profile, nowMs));
      return;
    }

    const synced = applyEmailChangeCurrentSyncOutcome(
      prev,
      {
        kind: 'profile',
        userId: profile.userId,
        sessionId: profile.session.id,
        capturedMutationGen: prev.appliedMutationGen,
        referenceNowMs: nowMs,
      },
      toEmailChangeSyncFromProfile(profile),
      nowMs
    );
    if (synced.applied && synced.state !== prev) {
      updateClientState(synced.state);
    }
  }, [profile, updateClientState]);

  const activeRequest = clientState.activeRequest;
  const effectiveNowMs = getNowMs();
  const isActiveRequestExpiredLocally =
    activeRequest !== null &&
    (activeRequest.status !== 'PENDING_VERIFICATION' ||
      effectiveNowMs >= Date.parse(activeRequest.expiresAt));

  const visibleActiveRequest = activeRequest && !isActiveRequestExpiredLocally ? activeRequest : null;

  const handleRefreshCurrent = async () => {
    if (isSyncingCurrent) return;
    setIsSyncingCurrent(true);
    setErrorNotice(null);
    const snapshotState = clientStateRef.current;
    const capturedUserId = snapshotState.userId;
    const capturedSessionId = snapshotState.sessionId;
    const capturedGen = snapshotState.appliedMutationGen;

    try {
      const res = await profileClient.getCurrentEmailChange();
      const nowMs = getNowMs();
      const latest = clientStateRef.current;
      if (latest.userId !== capturedUserId || latest.sessionId !== capturedSessionId) return;
      const transition = applyEmailChangeCurrentSyncOutcome(
        latest,
        {
          kind: 'current',
          userId: capturedUserId,
          sessionId: capturedSessionId,
          capturedMutationGen: capturedGen,
          referenceNowMs: nowMs,
        },
        res,
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
      }
    } catch (err) {
      setErrorNotice(toProfileErrorPayload(err).error.error.message);
    } finally {
      setIsSyncingCurrent(false);
    }
  };

  const handleInitiateSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isReadOnly || isInitiating) return;

    const trimmedEmail = newEmailInput.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setErrorNotice('Vui lòng nhập địa chỉ email mới hợp lệ.');
      return;
    }
    if (!currentPasswordInput) {
      setErrorNotice('Vui lòng nhập mật khẩu hiện tại để xác nhận khởi tạo đổi email.');
      return;
    }

    const latestBefore = clientStateRef.current;
    const nextSeq = ++initiateSeqRef.current;
    const sentContext = {
      userId: latestBefore.userId,
      sessionId: latestBefore.sessionId,
      initiateSeq: nextSeq,
      baseRequestId: latestBefore.activeRequest?.requestId ?? null,
    };
    const stateWithSeq: EmailChangeClientState = {
      ...latestBefore,
      latestInitiateSeq: nextSeq,
    };
    updateClientState(stateWithSeq);

    setIsInitiating(true);
    setErrorNotice(null);
    setStatusNotice(null);

    try {
      const response = await profileClient.initiateEmailChange({
        currentPassword: currentPasswordInput,
        newEmail: trimmedEmail,
      });
      const nowMs = getNowMs();
      const transition = applyInitiateEmailChangeOutcome(
        clientStateRef.current,
        sentContext,
        { kind: 'success', response },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setStatusNotice(response.message);
        setIsComposerOpen(false);
        setOldOtpInput('');
        setNewOtpInput('');
      }
    } catch (err) {
      const parsedErr = toProfileErrorPayload(err);
      const nowMs = getNowMs();
      const transition = applyInitiateEmailChangeOutcome(
        clientStateRef.current,
        sentContext,
        parsedErr.isTimeout ? { kind: 'timeout' } : { kind: 'error', error: parsedErr.error },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setErrorNotice(parsedErr.error.error.message);
      }
    } finally {
      setCurrentPasswordInput('');
      setIsInitiating(false);
    }
  };

  const handleVerifySideOtp = async (side: EmailChangeSide, e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isReadOnly || !visibleActiveRequest) return;
    if ((side === 'OLD' && isVerifyingOld) || (side === 'NEW' && isVerifyingNew)) return;

    const rawCode = side === 'OLD' ? oldOtpInput : newOtpInput;
    const cleanCode = extractSixDigits(rawCode);
    if (cleanCode.length !== 6) {
      setErrorNotice(`Mã OTP cho ${side === 'OLD' ? 'hộp thư cũ' : 'hộp thư mới'} phải gồm đúng 6 chữ số.`);
      return;
    }

    const requestId = visibleActiveRequest.requestId;
    const commandSeq = ++commandSeqRef.current;
    const latestBefore = clientStateRef.current;
    const sentContext = {
      kind: 'verify-otp' as const,
      userId: latestBefore.userId,
      sessionId: latestBefore.sessionId,
      requestId,
      commandSeq,
    };

    if (side === 'OLD') setIsVerifyingOld(true);
    else setIsVerifyingNew(true);
    setErrorNotice(null);
    setStatusNotice(null);

    try {
      const response = await profileClient.verifyEmailChangeOtp({
        requestId,
        side,
        otpCode: cleanCode,
      });
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        { kind: 'verify-otp-success', response },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setStatusNotice(
          side === 'OLD'
            ? 'Đã xác nhận mã OTP tại hộp thư hiện tại.'
            : 'Đã xác nhận mã OTP tại hộp thư mới.'
        );
        if (side === 'OLD') setOldOtpInput('');
        else setNewOtpInput('');
      }
    } catch (err) {
      const parsedErr = toProfileErrorPayload(err);
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        parsedErr.isTimeout ? { kind: 'timeout' } : { kind: 'error', error: parsedErr.error },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setErrorNotice(parsedErr.error.error.message);
      }
    } finally {
      if (side === 'OLD') setIsVerifyingOld(false);
      else setIsVerifyingNew(false);
    }
  };

  const handleCancelRequest = async () => {
    if (isReadOnly || !visibleActiveRequest || isCancelling) return;
    const requestId = visibleActiveRequest.requestId;
    const commandSeq = ++commandSeqRef.current;
    const latestBefore = clientStateRef.current;
    const sentContext = {
      kind: 'cancel' as const,
      userId: latestBefore.userId,
      sessionId: latestBefore.sessionId,
      requestId,
      commandSeq,
    };

    setIsCancelling(true);
    setErrorNotice(null);
    setStatusNotice(null);

    try {
      const response = await profileClient.cancelEmailChange({ requestId });
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        { kind: 'cancel-success', response },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setOldOtpInput('');
        setNewOtpInput('');
        setStatusNotice('Đã hủy yêu cầu đổi email đang chờ.');
      }
    } catch (err) {
      const parsedErr = toProfileErrorPayload(err);
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        parsedErr.isTimeout ? { kind: 'timeout' } : { kind: 'error', error: parsedErr.error },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setErrorNotice(parsedErr.error.error.message);
      }
    } finally {
      setIsCancelling(false);
    }
  };

  const handleCommitRequest = async () => {
    if (isReadOnly || !visibleActiveRequest || !visibleActiveRequest.readyToCommit || isCommitting) return;
    const requestId = visibleActiveRequest.requestId;
    const commandSeq = ++commandSeqRef.current;
    const latestBefore = clientStateRef.current;
    const sentContext = {
      kind: 'commit' as const,
      userId: latestBefore.userId,
      sessionId: latestBefore.sessionId,
      requestId,
      commandSeq,
    };

    setIsCommitting(true);
    setErrorNotice(null);
    setStatusNotice(null);

    try {
      const response = await profileClient.commitEmailChange({ requestId });
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        { kind: 'commit-success', response },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setOldOtpInput('');
        setNewOtpInput('');
        setNewEmailInput('');
        setStatusNotice(
          `Đã cập nhật email đăng nhập sang ${response.newEmail}. Phiên hiện tại được giữ nguyên và các phiên khác đã đăng xuất.`
        );
        await onEmailCommitted(response.newEmail);
      }
    } catch (err) {
      const parsedErr = toProfileErrorPayload(err);
      const nowMs = getNowMs();
      const transition = applyEmailChangeRequestOutcome(
        clientStateRef.current,
        sentContext,
        parsedErr.isTimeout ? { kind: 'timeout' } : { kind: 'error', error: parsedErr.error },
        nowMs
      );
      if (transition.applied) {
        updateClientState(transition.state);
        setErrorNotice(parsedErr.error.error.message);
      }
      if (parsedErr.error.error.code === ProfileErrorCode.EMAIL_CHANGE_TARGET_CONFLICT) {
        await handleRefreshCurrent();
      }
    } finally {
      setIsCommitting(false);
    }
  };

  const handleOtpPaste =
    (setter: React.Dispatch<React.SetStateAction<string>>) => (ev: React.ClipboardEvent<HTMLInputElement>) => {
      const pasted = extractSixDigits(ev.clipboardData.getData('text'));
      if (pasted.length > 0) {
        ev.preventDefault();
        setter(pasted);
      }
    };

  if (!emailChangeEnabled) {
    return (
      <div className={styles.emailPanelCard} data-testid="email-change-unavailable-notice">
        <div className={styles.emailPanelHeader}>
          <span className={styles.fieldLabel}>Đổi địa chỉ email đăng nhập</span>
          <span className={styles.statusPillNeutral}>Tạm thời chưa khả dụng</span>
        </div>
        <p className={styles.helperNoteText}>
          Tính năng đổi email qua mã OTP hai hộp thư hiện tạm ngưng trong lúc hệ thống hoàn tất nâng cấp dịch vụ
          gửi thông báo xác thực. Hệ thống không phát hành mã OTP đổi email trong thời gian này; cập nhật hồ sơ cá
          nhân, đổi mật khẩu và quản lý phiên đăng nhập vẫn hoạt động bình thường.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.emailPanelCard} data-testid="email-change-panel">
      <div className={styles.emailPanelHeader}>
        {!isReadOnly && (
          <button
            type="button"
            className={styles.emailActionBtn}
            data-testid="toggle-email-change-btn"
            aria-expanded={isComposerOpen}
            onClick={() => {
              setIsComposerOpen((v) => !v);
              setErrorNotice(null);
            }}
          >
            <Mail size={15} aria-hidden="true" />
            {isComposerOpen ? 'Đóng biểu mẫu đổi email' : visibleActiveRequest ? 'Tạo yêu cầu đổi email mới' : 'Đổi email đăng nhập'}
          </button>
        )}

        <button
          type="button"
          className={styles.clearPhoneBtn}
          data-testid="refresh-email-change-btn"
          onClick={handleRefreshCurrent}
          disabled={isSyncingCurrent}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {isSyncingCurrent ? 'Đang đồng bộ...' : 'Kiểm tra trạng thái'}
        </button>
      </div>

      {statusNotice && (
        <div
          className={`${styles.statusBanner} ${styles.statusBannerSuccess}`}
          role="status"
          aria-live="polite"
          data-testid="email-change-status-banner"
        >
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{statusNotice}</span>
        </div>
      )}

      {errorNotice && (
        <div
          className={`${styles.statusBanner} ${styles.statusBannerError}`}
          role="alert"
          data-testid="email-change-error-banner"
        >
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{errorNotice}</span>
        </div>
      )}

      {isComposerOpen && !isReadOnly && (
        <form className={styles.emailComposerForm} onSubmit={handleInitiateSubmit} data-testid="email-change-initiate-form" noValidate>
          <p className={styles.helperNoteText} data-testid="email-change-neutral-policy-note">
            Để bảo vệ tài khoản, hệ thống gửi 2 mã OTP 6 chữ số tới cả hộp thư hiện tại và hộp thư mới. Phản hồi khởi tạo luôn giữ trung tính và không tiết lộ email đích đã đăng ký hay chưa.
          </p>

          <div className={styles.fieldGroup}>
            <label htmlFor={newEmailInputId} className={styles.fieldLabel}>
              Địa chỉ email mới
            </label>
            <input
              id={newEmailInputId}
              type="email"
              className={styles.inputControl}
              placeholder="name@example.com"
              value={newEmailInput}
              onChange={(e) => setNewEmailInput(e.target.value)}
              disabled={isInitiating}
              autoComplete="email"
              required
            />
          </div>

          <div className={styles.fieldGroup}>
            <label htmlFor={currentPasswordInputId} className={styles.fieldLabel}>
              Mật khẩu hiện tại
            </label>
            <input
              id={currentPasswordInputId}
              type="password"
              className={styles.inputControl}
              value={currentPasswordInput}
              onChange={(e) => setCurrentPasswordInput(e.target.value)}
              disabled={isInitiating}
              autoComplete="current-password"
              required
            />
          </div>

          <div className={styles.modalActions}>
            <button
              type="button"
              className={styles.modalCancelBtn}
              onClick={() => {
                setIsComposerOpen(false);
                setCurrentPasswordInput('');
                setErrorNotice(null);
              }}
              disabled={isInitiating}
            >
              Đóng
            </button>
            <button
              type="submit"
              className={styles.modalSubmitBtn}
              data-testid="submit-email-initiate-btn"
              disabled={isInitiating}
            >
              {isInitiating ? 'Đang phát hành OTP...' : 'Gửi mã OTP tới 2 hộp thư'}
            </button>
          </div>
        </form>
      )}

      {visibleActiveRequest && (
        <div className={styles.emailPendingCard} data-testid="email-change-pending-card">
          <div className={styles.emailPendingMeta}>
            <strong>Yêu cầu đổi email đang chờ xác nhận</strong>
            <span className={styles.helperNoteText}>
              Hiệu lực tới: {formatIsoTimestampToVn(visibleActiveRequest.expiresAt)}
            </span>
          </div>

          <div className={styles.otpDualGrid}>
            <form
              className={styles.otpSideCard}
              onSubmit={(e) => handleVerifySideOtp('OLD', e)}
              data-testid="verify-old-otp-form"
              noValidate
            >
              <div className={styles.otpSideHeader}>
                <span className={styles.fieldLabel}>Bước hộp thư hiện tại (CŨ)</span>
                <span
                  className={visibleActiveRequest.oldVerified ? styles.verifiedBadge : styles.statusPillNeutral}
                  data-testid="old-otp-status-badge"
                >
                  {visibleActiveRequest.oldVerified ? 'Đã xác minh hộp thư cũ' : 'Chờ mã 6 chữ số'}
                </span>
              </div>
              <p className={styles.helperNoteText}>
                Kiểm tra hộp thư <strong>{visibleActiveRequest.maskedCurrentEmail}</strong> (email đăng nhập hiện tại).
              </p>
              {!visibleActiveRequest.oldVerified && !isReadOnly && (
                <>
                  <label htmlFor={oldOtpInputId} className={styles.fieldLabel}>
                    Mã OTP hộp thư hiện tại
                  </label>
                  <input
                    id={oldOtpInputId}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="Nhập hoặc dán 6 chữ số"
                    className={styles.inputControl}
                    data-testid="old-otp-input"
                    value={oldOtpInput}
                    onChange={(e) => setOldOtpInput(extractSixDigits(e.target.value))}
                    onPaste={handleOtpPaste(setOldOtpInput)}
                    disabled={isVerifyingOld}
                  />
                  <button
                    type="submit"
                    className={styles.emailActionBtn}
                    data-testid="submit-old-otp-btn"
                    disabled={isVerifyingOld}
                  >
                    {isVerifyingOld ? 'Đang xác minh...' : 'Xác nhận OTP hộp thư cũ'}
                  </button>
                </>
              )}
            </form>

            <form
              className={styles.otpSideCard}
              onSubmit={(e) => handleVerifySideOtp('NEW', e)}
              data-testid="verify-new-otp-form"
              noValidate
            >
              <div className={styles.otpSideHeader}>
                <span className={styles.fieldLabel}>Bước hộp thư mới (ĐÍCH)</span>
                <span
                  className={visibleActiveRequest.newVerified ? styles.verifiedBadge : styles.statusPillNeutral}
                  data-testid="new-otp-status-badge"
                >
                  {visibleActiveRequest.newVerified ? 'Đã xác minh hộp thư mới' : 'Chờ mã 6 chữ số'}
                </span>
              </div>
              <p className={styles.helperNoteText}>
                Kiểm tra hộp thư <strong>{visibleActiveRequest.maskedNewEmail}</strong> (email mới sẽ dùng để đăng nhập).
              </p>
              {!visibleActiveRequest.newVerified && !isReadOnly && (
                <>
                  <label htmlFor={newOtpInputId} className={styles.fieldLabel}>
                    Mã OTP hộp thư mới
                  </label>
                  <input
                    id={newOtpInputId}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="Nhập hoặc dán 6 chữ số"
                    className={styles.inputControl}
                    data-testid="new-otp-input"
                    value={newOtpInput}
                    onChange={(e) => setNewOtpInput(extractSixDigits(e.target.value))}
                    onPaste={handleOtpPaste(setNewOtpInput)}
                    disabled={isVerifyingNew}
                  />
                  <button
                    type="submit"
                    className={styles.emailActionBtn}
                    data-testid="submit-new-otp-btn"
                    disabled={isVerifyingNew}
                  >
                    {isVerifyingNew ? 'Đang xác minh...' : 'Xác nhận OTP hộp thư mới'}
                  </button>
                </>
              )}
            </form>
          </div>

          <div className={styles.q163Callout} data-testid="q163-lost-mailbox-callout">
            <HelpCircle size={15} aria-hidden="true" />
            <span>
              Mất quyền truy cập hộp thư cũ? Hệ thống tuyệt đối không bỏ qua xác minh OTP hộp thư cũ và nhân viên hỗ trợ
              không đổi tay email bằng mã QR, mã đơn hàng hay bằng chứng thanh toán — vui lòng hủy yêu cầu này để giữ
              nguyên email hiện hành và khôi phục hộp thư qua nhà cung cấp email, hoặc xem{' '}
              <Link href="/help" className={styles.breadcrumbLink} data-testid="q163-help-link">
                Hướng dẫn Q163 trên Trung tâm hỗ trợ
              </Link>
              .
            </span>
          </div>

          {!isReadOnly && (
            <div className={styles.emailPendingActions}>
              {visibleActiveRequest.readyToCommit && (
                <button
                  type="button"
                  className={styles.primaryCtaLink}
                  data-testid="commit-email-change-btn"
                  onClick={handleCommitRequest}
                  disabled={isCommitting || isCancelling}
                >
                  <ShieldAlert size={15} aria-hidden="true" />
                  {isCommitting
                    ? 'Đang hoàn tất đổi email...'
                    : `Hoàn tất đổi sang ${visibleActiveRequest.maskedNewEmail} (giữ phiên này)`}
                </button>
              )}

              <button
                type="button"
                className={styles.modalCancelBtn}
                data-testid="cancel-email-change-btn"
                onClick={handleCancelRequest}
                disabled={isCancelling || isCommitting}
              >
                {isCancelling ? 'Đang hủy...' : 'Hủy yêu cầu đổi email'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
