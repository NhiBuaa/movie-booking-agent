'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  generateClientUuidV7,
  readLastBookingOperationRef,
  recordPendingCreateOperationRef,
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

export const PendingOrderView: React.FC<PendingOrderViewProps> = ({ orderId }) => {
  const { status: authStatus } = useSessionSnapshot();
  const [order, setOrder] = useState<OrderView | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState<number>(0);
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [recoveryInfo, setRecoveryInfo] = useState<string | null>(null);
  const [releaseOpId] = useState<string>(() => generateClientUuidV7());
  const [isReleasing, setIsReleasing] = useState<boolean>(false);

  const loadOrder = useCallback(async () => {
    try {
      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(orderId)}`, {
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        setErrorCode(apiErr.success ? apiErr.data.code : null);
        setErrorMsg(apiErr.success ? apiErr.data.message : 'Không thể tải thông tin đơn chờ mua.');
        return;
      }
      const parsed = OrderViewSchema.parse(data);
      setOrder(parsed);
      setServerOffsetMs(Date.parse(parsed.serverTime) - Date.now());
      setErrorMsg(null);
      setErrorCode(null);
    } catch {
      setErrorMsg('Mất kết nối tới Cinema Core khi tải đơn.');
    }
  }, [orderId]);

  useEffect(() => {
    if (authStatus === 'authenticated') {
      void loadOrder();
    }
  }, [authStatus, loadOrder]);

  useEffect(() => {
    const tick = setInterval(() => setNowTickMs(Date.now()), 1000);
    const resync = setInterval(() => {
      if (authStatus === 'authenticated') void loadOrder();
    }, 15_000);
    return () => {
      clearInterval(tick);
      clearInterval(resync);
    };
  }, [authStatus, loadOrder]);

  const remainingMs = useMemo(() => {
    if (!order) return 0;
    const syncedNow = nowTickMs + serverOffsetMs;
    return Math.max(0, Date.parse(order.holdExpiresAt) - syncedNow);
  }, [order, nowTickMs, serverOffsetMs]);

  const handleReleaseOrder = async () => {
    if (!order) return;
    setIsReleasing(true);
    setErrorMsg(null);
    try {
      recordPendingCreateOperationRef('RELEASE_ORDER', releaseOpId, order.orderId);
      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(order.orderId)}/release`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: releaseOpId,
          baseRevision: order.currentRevision,
          holdId: order.holdId,
          reason: 'USER_CANCELLED',
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(body);
        setErrorMsg(apiErr.success ? apiErr.data.message : 'Không thể hủy giữ chỗ lúc này.');
        await loadOrder();
        return;
      }
      ReleaseOrderResponseSchema.parse(body);
      await loadOrder();
    } catch {
      setErrorMsg('Mất kết nối khi hủy giữ chỗ. Hãy kiểm tra lại trạng thái đơn.');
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
      const lastRef = readLastBookingOperationRef();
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
    return (
      <div className={coreStyles.panelRoot}>
        <div className={coreStyles.card}>
          <div className={coreStyles.noticeBanner} role="alert">
            <span>{errorMsg} {errorCode ? `(${errorCode})` : ''}</span>
          </div>
          {recoveryInfo && <div className={coreStyles.infoBanner}>{recoveryInfo}</div>}
          <div className={coreStyles.actionsRow}>
            <button
              type="button"
              className={coreStyles.secondaryBtn}
              onClick={() => void handleCheckActiveHoldOrLastOp()}
            >
              Tra cứu lượt giữ & mã thao tác gốc
            </button>
            <Link href="/movies" className={coreStyles.primaryBtn}>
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

        {errorMsg && (
          <div className={coreStyles.noticeBanner} role="alert">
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
