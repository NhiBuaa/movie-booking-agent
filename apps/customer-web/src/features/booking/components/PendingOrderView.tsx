'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Clock, RefreshCw, ShieldAlert, XCircle } from 'lucide-react';
import {
  ActiveHoldLookupResponseSchema,
  BookingApiErrorSchema,
  OperationViewSchema,
  OrderViewSchema,
  ReleaseOrderResponseSchema,
  type OrderView,
} from '@platform/contracts';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import { formatCurrency } from '../model/booking-logic.ts';
import {
  clearPersistentReleaseCommand,
  getOrCreatePersistentReleaseCommand,
  loadPersistentReleaseCommand,
  readLastBookingOperationRef,
  recordPendingCreateOperationRef,
  savePersistentReleaseCommand,
  type PersistentReleaseCommandState,
} from '../model/booking-session.ts';
import coreStyles from '../styles/booking-core.module.css';

interface PendingOrderViewProps {
  orderId: string;
}

function formatCountdownMs(remainingMs: number): string {
  const clamped = Math.max(0, Math.floor(remainingMs / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isReleaseCommandUnresolved(cmd: PersistentReleaseCommandState | null): boolean {
  if (!cmd) return false;
  return (
    cmd.lifecycle === 'UNRESOLVED' ||
    cmd.lifecycle === 'PROCESSING' ||
    cmd.lifecycle === 'RETRYABLE_SAME_OP'
  );
}

export const PendingOrderView: React.FC<PendingOrderViewProps> = ({ orderId }) => {
  const { status: authStatus, snapshot: authSnapshot } = useSessionSnapshot();
  const subjectUserId = authStatus === 'authenticated' ? authSnapshot?.user.id ?? null : null;
  const sessionId = authStatus === 'authenticated' ? authSnapshot?.session.id ?? null : null;
  const scopeKey = `${subjectUserId ?? 'anon'}:${sessionId ?? 'anon'}:${orderId}`;

  const [order, setOrder] = useState<OrderView | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState<number>(0);
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [recoveryInfo, setRecoveryInfo] = useState<string | null>(null);
  const [releaseCmd, setReleaseCmd] = useState<PersistentReleaseCommandState | null>(null);
  const [isReleasing, setIsReleasing] = useState<boolean>(false);

  const loadSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeScopeKeyRef = useRef<string>(scopeKey);
  activeScopeKeyRef.current = scopeKey;

  const loadOrder = useCallback(async () => {
    if (authStatus !== 'authenticated' || !subjectUserId || !sessionId) {
      return;
    }
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++loadSeqRef.current;
    const reqScopeKey = `${subjectUserId}:${sessionId}:${orderId}`;

    try {
      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(orderId)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const data = await res.json();
      if (controller.signal.aborted || seq !== loadSeqRef.current || activeScopeKeyRef.current !== reqScopeKey) {
        return;
      }
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          // R08: immediately purge protected order state when denied by auth or ownership
          setOrder(null);
          setServerOffsetMs(0);
          setReleaseCmd(null);
          setRecoveryInfo(null);
        }
        setErrorCode(apiErr.success ? apiErr.data.code : null);
        setErrorMsg(apiErr.success ? apiErr.data.message : 'Không thể tải thông tin đơn chờ mua.');
        return;
      }
      const parsed = OrderViewSchema.parse(data);
      setOrder(parsed);
      setServerOffsetMs(Date.parse(parsed.serverTime) - Date.now());
      setErrorMsg(null);
      setErrorCode(null);

      const persistedRel = loadPersistentReleaseCommand({
        subjectUserId,
        sessionId,
        orderId: parsed.orderId,
        baseRevision: parsed.currentRevision,
        holdId: parsed.holdId,
      });
      setReleaseCmd(persistedRel);
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeqRef.current || activeScopeKeyRef.current !== reqScopeKey) {
        return;
      }
      if ((err as { name?: string })?.name === 'AbortError') return;
      setErrorMsg('Mất kết nối tới Cinema Core khi tải đơn.');
    }
  }, [authStatus, subjectUserId, sessionId, orderId]);

  const pollReleaseOperation = useCallback(
    async (cmd: PersistentReleaseCommandState): Promise<'SUCCEEDED' | 'PROCESSING' | 'REJECTED' | 'NOT_FOUND' | 'AUTH_ERROR' | 'NETWORK_ERROR'> => {
      try {
        const opRes = await fetch(
          `/api/booking/v1/operations/RELEASE_ORDER/${encodeURIComponent(cmd.operationId)}`,
          { cache: 'no-store' }
        );
        if (activeScopeKeyRef.current !== `${cmd.subjectUserId}:${cmd.sessionId}:${cmd.orderId}`) {
          return 'AUTH_ERROR';
        }
        if (opRes.status === 401 || opRes.status === 403) {
          const errJson = await opRes.json().catch(() => null);
          const apiErr = BookingApiErrorSchema.safeParse(errJson);
          setOrder(null);
          setReleaseCmd(null);
          setErrorCode(apiErr.success ? apiErr.data.code : 'SESSION_REVOKED');
          setErrorMsg(apiErr.success ? apiErr.data.message : 'Phiên làm việc không còn quyền truy cập.');
          return 'AUTH_ERROR';
        }
        if (opRes.status === 404) {
          const retryableCmd: PersistentReleaseCommandState = {
            ...cmd,
            lifecycle: 'RETRYABLE_SAME_OP',
            lookupNotFoundCount: cmd.lookupNotFoundCount + 1,
            updatedAtMs: Date.now(),
          };
          savePersistentReleaseCommand(retryableCmd);
          setReleaseCmd(retryableCmd);
          return 'NOT_FOUND';
        }
        if (!opRes.ok) {
          return 'NETWORK_ERROR';
        }
        const op = OperationViewSchema.parse(await opRes.json());
        if (op.state === 'SUCCEEDED') {
          clearPersistentReleaseCommand({
            subjectUserId: cmd.subjectUserId,
            sessionId: cmd.sessionId,
            orderId: cmd.orderId,
          });
          setReleaseCmd(null);
          setRecoveryInfo(`Thao tác hủy giữ chỗ ${cmd.operationId} đã hoàn tất trên Cinema Core.`);
          await loadOrder();
          return 'SUCCEEDED';
        }
        if (op.state === 'PROCESSING') {
          const procCmd: PersistentReleaseCommandState = {
            ...cmd,
            lifecycle: 'PROCESSING',
            updatedAtMs: Date.now(),
          };
          savePersistentReleaseCommand(procCmd);
          setReleaseCmd(procCmd);
          setRecoveryInfo(`Lệnh hủy ${cmd.operationId} đang được Cinema Core xử lý.`);
          return 'PROCESSING';
        }
        clearPersistentReleaseCommand({
          subjectUserId: cmd.subjectUserId,
          sessionId: cmd.sessionId,
          orderId: cmd.orderId,
        });
        setReleaseCmd(null);
        setErrorMsg(op.errorMessage ?? `Lệnh hủy bị từ chối (${op.errorCode}).`);
        await loadOrder();
        return 'REJECTED';
      } catch {
        return 'NETWORK_ERROR';
      }
    },
    [loadOrder]
  );

  // Immediately clear stale protected order state when subject/session/auth changes, and cancel in-flight requests
  useEffect(() => {
    abortControllerRef.current?.abort();
    loadSeqRef.current += 1;
    setOrder(null);
    setServerOffsetMs(0);
    setRecoveryInfo(null);
    setErrorMsg(null);
    setErrorCode(null);
    setReleaseCmd(null);

    if (authStatus === 'authenticated' && subjectUserId && sessionId) {
      const persisted = loadPersistentReleaseCommand({
        subjectUserId,
        sessionId,
        orderId,
      });
      if (persisted && isReleaseCommandUnresolved(persisted)) {
        setReleaseCmd(persisted);
        void pollReleaseOperation(persisted);
      }
      void loadOrder();
    }
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [authStatus, subjectUserId, sessionId, orderId, loadOrder, pollReleaseOperation]);

  useEffect(() => {
    const tick = setInterval(() => setNowTickMs(Date.now()), 1000);
    const resync = setInterval(() => {
      if (authStatus === 'authenticated' && subjectUserId && sessionId) {
        void loadOrder();
      }
    }, 15_000);
    return () => {
      clearInterval(tick);
      clearInterval(resync);
    };
  }, [authStatus, subjectUserId, sessionId, loadOrder]);

  const remainingMs = useMemo(() => {
    if (!order) return 0;
    const syncedNow = nowTickMs + serverOffsetMs;
    return Math.max(0, Date.parse(order.holdExpiresAt) - syncedNow);
  }, [order, nowTickMs, serverOffsetMs]);

  const handleReleaseOrder = async () => {
    if (!order || !subjectUserId || !sessionId) return;
    setIsReleasing(true);
    setErrorMsg(null);
    setRecoveryInfo(null);

    const activeCmd =
      releaseCmd &&
      releaseCmd.subjectUserId === subjectUserId &&
      releaseCmd.sessionId === sessionId &&
      releaseCmd.orderId === order.orderId &&
      releaseCmd.baseRevision === order.currentRevision &&
      releaseCmd.holdId === order.holdId &&
      releaseCmd.lifecycle !== 'SUCCEEDED' &&
      releaseCmd.lifecycle !== 'REJECTED'
        ? releaseCmd
        : getOrCreatePersistentReleaseCommand({
            subjectUserId,
            sessionId,
            orderId: order.orderId,
            baseRevision: order.currentRevision,
            holdId: order.holdId,
            reason: 'USER_CANCELLED',
          });

    try {
      // Lookup original operation first when recovering from prior UNRESOLVED/PROCESSING state
      if (activeCmd.lifecycle === 'UNRESOLVED' || activeCmd.lifecycle === 'PROCESSING') {
        const lookupOutcome = await pollReleaseOperation(activeCmd);
        if (lookupOutcome !== 'NOT_FOUND') {
          return;
        }
      }

      const inFlightCmd: PersistentReleaseCommandState = {
        ...activeCmd,
        lifecycle: 'UNRESOLVED',
        updatedAtMs: Date.now(),
      };
      savePersistentReleaseCommand(inFlightCmd);
      setReleaseCmd(inFlightCmd);
      recordPendingCreateOperationRef('RELEASE_ORDER', inFlightCmd.operationId, order.orderId, {
        subjectUserId,
        sessionId,
        orderId: order.orderId,
      });

      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(order.orderId)}/release`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: inFlightCmd.operationId,
          baseRevision: order.currentRevision,
          holdId: order.holdId,
          reason: inFlightCmd.reason,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(body);
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          setOrder(null);
          setReleaseCmd(null);
          clearPersistentReleaseCommand({ subjectUserId, sessionId, orderId: order.orderId });
          setErrorCode(apiErr.success ? apiErr.data.code : null);
          setErrorMsg(apiErr.success ? apiErr.data.message : 'Không có quyền thực hiện thao tác trên đơn này.');
          return;
        }
        if (apiErr.success && (apiErr.data.retryable || apiErr.data.nextAction === 'POLL_OPERATION')) {
          setErrorMsg(apiErr.data.message);
          await pollReleaseOperation(inFlightCmd);
          return;
        }
        clearPersistentReleaseCommand({ subjectUserId, sessionId, orderId: order.orderId });
        setReleaseCmd(null);
        setErrorMsg(apiErr.success ? apiErr.data.message : 'Không thể hủy giữ chỗ lúc này.');
        await loadOrder();
        return;
      }
      ReleaseOrderResponseSchema.parse(body);
      clearPersistentReleaseCommand({ subjectUserId, sessionId, orderId: order.orderId });
      setReleaseCmd(null);
      await loadOrder();
    } catch {
      setErrorMsg('Mất kết nối khi hủy giữ chỗ. Đang kiểm tra trạng thái mã lệnh gốc…');
      await pollReleaseOperation(activeCmd);
    } finally {
      setIsReleasing(false);
    }
  };

  const handleCheckActiveHoldOrLastOp = async () => {
    try {
      const holdRes = await fetch('/api/booking/v1/me/active-hold', { cache: 'no-store' });
      if (holdRes.ok) {
        const parsed = ActiveHoldLookupResponseSchema.safeParse(await holdRes.json());
        if (parsed.success && parsed.data.order) {
          setRecoveryInfo(`Tìm thấy đơn đang giữ ghế: ${parsed.data.order.orderId}`);
          return;
        }
      }
      const lastRef = readLastBookingOperationRef({ subjectUserId, sessionId, orderId });
      if (lastRef) {
        const opRes = await fetch(
          `/api/booking/v1/operations/${encodeURIComponent(lastRef.operationType)}/${encodeURIComponent(lastRef.operationId)}`,
          { cache: 'no-store' }
        );
        if (opRes.ok) {
          const op = OperationViewSchema.parse(await opRes.json());
          setRecoveryInfo(`Kết quả thao tác gốc (${op.operationId}): ${op.state} · HTTP ${op.httpStatus}`);
          return;
        }
      }
      setRecoveryInfo('Không tìm thấy lượt giữ ghế nào đang hiệu lực cho tài khoản này.');
    } catch {
      setRecoveryInfo('Không thể tra cứu phục hồi lúc này.');
    }
  };

  if (authStatus === 'loading') {
    return (
      <div className={coreStyles.panelRoot}>
        <p role="status">Đang kiểm tra phiên đăng nhập…</p>
      </div>
    );
  }

  if (authStatus !== 'authenticated') {
    return (
      <div className={coreStyles.panelRoot}>
        <div className={coreStyles.noticeBanner} role="alert">
          <span>Vui lòng đăng nhập để xem đơn đặt vé của bạn.</span>
          <Link
            href={`/auth/login?next=${encodeURIComponent(`/booking/orders/${orderId}`)}`}
            className={coreStyles.primaryBtn}
          >
            Đăng nhập
          </Link>
        </div>
      </div>
    );
  }

  if (errorMsg && !order) {
    const needsSignIn =
      errorCode === 'AUTH_REQUIRED' ||
      errorCode === 'SESSION_REVOKED' ||
      errorCode === 'INVALID_AUTH_CLAIM';
    return (
      <div className={coreStyles.panelRoot}>
        <div className={coreStyles.card}>
          <div className={coreStyles.noticeBanner} role="alert" data-testid="pending-order-error-banner">
            <span>{errorMsg} {errorCode ? `(${errorCode})` : ''}</span>
          </div>
          {recoveryInfo && <div className={coreStyles.infoBanner}>{recoveryInfo}</div>}
          <div className={coreStyles.actionsRow}>
            {needsSignIn ? (
              <Link
                href={`/auth/login?next=${encodeURIComponent(`/booking/orders/${orderId}`)}`}
                className={coreStyles.primaryBtn}
              >
                Đăng nhập lại
              </Link>
            ) : (
              <button
                type="button"
                className={coreStyles.secondaryBtn}
                onClick={() => void handleCheckActiveHoldOrLastOp()}
              >
                Tra cứu lượt giữ & mã thao tác gốc
              </button>
            )}
            <Link href="/movies" className={coreStyles.secondaryBtn}>
              Về danh sách phim
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!order) {
    return (
      <div className={coreStyles.panelRoot}>
        <p role="status">Đang tải thông tin đơn chờ mua từ Cinema Core…</p>
      </div>
    );
  }

  const isOpenActive = order.orderStatus === 'OPEN' && order.holdStatus === 'ACTIVE' && remainingMs > 0;
  const isReleased = order.orderStatus === 'RELEASED' || order.holdStatus === 'RELEASED';
  const statusLabel = isReleased
    ? 'Đã hủy giữ chỗ (RELEASED)'
    : isOpenActive
      ? 'Chờ mua (OPEN · Đang giữ ghế)'
      : `Hết hạn giữ chỗ (${order.orderStatus})`;

  return (
    <div className={coreStyles.panelRoot} data-testid="core-pending-order-view">
      <section className={coreStyles.card}>
        <div className={coreStyles.cardHeader}>
          <div>
            <div className={coreStyles.kicker}>ĐƠN ĐẶT VÉ CHÍNH THỨC TỪ CINEMA CORE</div>
            <h1 className={coreStyles.heading}>Đơn chờ mua #{order.orderId}</h1>
          </div>
          <span className={`${coreStyles.statusBadge} ${isOpenActive ? coreStyles.statusOpen : ''}`}>
            {statusLabel}
          </span>
        </div>

        <div className={coreStyles.metaGrid}>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.kicker}>Thời gian giữ còn lại (Core)</span>
            <span className={coreStyles.metaValue}>
              <Clock size={14} style={{ display: 'inline', marginRight: 6 }} aria-hidden="true" />
              {isOpenActive ? formatCountdownMs(remainingMs) : '00:00'}
            </span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.kicker}>Suất chiếu & Phiên bản</span>
            <span className={coreStyles.metaValue}>
              {order.showtimeId} · Rev {order.currentRevision} / Gen {order.purchaseGeneration}
            </span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.kicker}>Mã giữ ghế</span>
            <span className={coreStyles.metaValue}>{order.holdId}</span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.kicker}>Phân loại xác nhận</span>
            <span className={coreStyles.metaValue}>
              {order.admissionPolicySnapshot.ageRating} (Đã xác nhận điều kiện nhóm)
            </span>
          </div>
        </div>

        <ul className={coreStyles.lineList}>
          {order.lines.map((line) => (
            <li key={line.lineId} className={coreStyles.lineRow}>
              <span>
                {line.label} · Ghế: {line.seatIds.join(', ')}
              </span>
              <strong>{formatCurrency(Number(line.finalAmountVnd))}</strong>
            </li>
          ))}
        </ul>

        <div className={coreStyles.totalRow}>
          <span>Tổng tiền phải trả</span>
          <span className={coreStyles.totalPayable}>{formatCurrency(Number(order.totalPayableVnd))}</span>
        </div>

        <div className={coreStyles.infoBanner}>
          <ShieldAlert size={14} style={{ display: 'inline', marginRight: 6 }} aria-hidden="true" />
          Trạng thái đơn đang chờ bước thanh toán (B-05). Hệ thống đợt US1 chưa kích hoạt cổng thanh toán thật và chưa phát hành vé/mã QR.
        </div>

        {recoveryInfo && (
          <div className={coreStyles.infoBanner} role="status">
            {recoveryInfo}
          </div>
        )}

        {isOpenActive && isReleaseCommandUnresolved(releaseCmd) && (
          <div className={coreStyles.noticeBanner} role="status" data-testid="unresolved-release-banner">
            <span>
              Lệnh hủy giữ chỗ <code>{releaseCmd!.operationId}</code> chưa rõ kết quả hoặc đang xử lý trên Cinema Core.
            </span>
            <div className={coreStyles.actionsRow}>
              <button
                type="button"
                className={coreStyles.secondaryBtn}
                disabled={isReleasing}
                onClick={() => void pollReleaseOperation(releaseCmd!)}
              >
                Kiểm tra kết quả hủy gốc
              </button>
              {releaseCmd!.lifecycle === 'RETRYABLE_SAME_OP' && (
                <button
                  type="button"
                  className={coreStyles.primaryBtn}
                  disabled={isReleasing}
                  onClick={() => void handleReleaseOrder()}
                >
                  Gửi lại đúng mã hủy gốc
                </button>
              )}
            </div>
          </div>
        )}

        {errorMsg && (
          <div className={coreStyles.noticeBanner} role="alert" data-testid="pending-order-alert">
            <span>{errorMsg}</span>
          </div>
        )}

        <div className={coreStyles.actionsRow}>
          {isOpenActive && (
            <button
              type="button"
              className={coreStyles.secondaryBtn}
              disabled={isReleasing}
              onClick={() => void handleReleaseOrder()}
            >
              <XCircle size={15} style={{ marginRight: 6 }} aria-hidden="true" />
              {isReleasing ? 'Đang hủy giữ chỗ…' : 'Hủy giữ chỗ (B-08)'}
            </button>
          )}
          <button
            type="button"
            className={coreStyles.secondaryBtn}
            onClick={() => void loadOrder()}
          >
            <RefreshCw size={14} style={{ marginRight: 6 }} aria-hidden="true" />
            Đồng bộ trạng thái Core
          </button>
          <Link href="/movies" className={coreStyles.primaryBtn}>
            Quay lại chọn phim
          </Link>
        </div>
      </section>
    </div>
  );
};
