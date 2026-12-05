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
  const isAuthenticated =
    authStatus === 'authenticated' && Boolean(authSnapshot?.user.id) && Boolean(authSnapshot?.session.id);
  const subjectUserId = isAuthenticated ? authSnapshot?.user.id ?? null : null;
  const sessionId = isAuthenticated ? authSnapshot?.session.id ?? null : null;
  const scopeKey = `${subjectUserId ?? 'anon'}:${sessionId ?? 'anon'}:${orderId}`;

  const [orderEntry, setOrderEntry] = useState<{
    scopeKey: string;
    order: OrderView;
    serverOffsetMs: number;
  } | null>(null);
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [errorEntry, setErrorEntry] = useState<{
    scopeKey: string;
    code: string | null;
    message: string;
  } | null>(null);
  const [recoveryEntry, setRecoveryEntry] = useState<{
    scopeKey: string;
    text: string;
  } | null>(null);
  const [releaseCmdEntry, setReleaseCmdEntry] = useState<{
    scopeKey: string;
    cmd: PersistentReleaseCommandState;
  } | null>(null);
  const [releasingScopeKey, setReleasingScopeKey] = useState<string | null>(null);

  const loadSeqRef = useRef<number>(0);
  const releaseSeqRef = useRef<number>(0);
  const releaseOpSeqRef = useRef<number>(0);
  const recoveryCheckSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeScopeKeyRef = useRef<string>(scopeKey);
  activeScopeKeyRef.current = scopeKey;

  // Render-time scope binding (PR-38-R08): protected state MUST NOT render for a changed subject/session/orderId even before effects flush
  const order = isAuthenticated && orderEntry?.scopeKey === scopeKey ? orderEntry.order : null;
  const serverOffsetMs = isAuthenticated && orderEntry?.scopeKey === scopeKey ? orderEntry.serverOffsetMs : 0;
  const releaseCmd = isAuthenticated && releaseCmdEntry?.scopeKey === scopeKey ? releaseCmdEntry.cmd : null;
  const errorMsg = errorEntry?.scopeKey === scopeKey ? errorEntry.message : null;
  const errorCode = errorEntry?.scopeKey === scopeKey ? errorEntry.code : null;
  const recoveryInfo = isAuthenticated && recoveryEntry?.scopeKey === scopeKey ? recoveryEntry.text : null;
  const isReleasing = isAuthenticated && releasingScopeKey === scopeKey;

  const isAuthOrAccessDenialStatus = (status: number, code: string | null): boolean =>
    status === 401 ||
    status === 403 ||
    status === 404 ||
    code === 'AUTH_VERIFICATION_DEGRADED';

  const loadOrder = useCallback(async () => {
    if (!isAuthenticated || !subjectUserId || !sessionId) {
      return;
    }
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++loadSeqRef.current;
    const reqScopeKey = `${subjectUserId}:${sessionId}:${orderId}`;

    const isStillCurrent = () =>
      !controller.signal.aborted &&
      seq === loadSeqRef.current &&
      activeScopeKeyRef.current === reqScopeKey;

    try {
      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(orderId)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const rawData = await res.json().catch(() => null);
      if (!isStillCurrent()) {
        return;
      }
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(rawData);
        const parsedCode = apiErr.success ? apiErr.data.code : null;
        if (
          isAuthOrAccessDenialStatus(res.status, parsedCode) ||
          res.status === 503
        ) {
          // R08: immediately purge rendered protected order state regardless of JSON body parsing result
          setOrderEntry(null);
          setRecoveryEntry(null);
        }
        const fallbackCode =
          parsedCode ??
          (res.status === 401
            ? 'SESSION_REVOKED'
            : res.status === 403
              ? 'RESOURCE_FORBIDDEN'
              : res.status === 404
                ? 'ORDER_NOT_FOUND'
                : res.status === 503
                  ? 'AUTH_VERIFICATION_DEGRADED'
                  : null);
        const fallbackMsg =
          apiErr.success
            ? apiErr.data.message
            : res.status === 401
              ? 'Phiên đăng nhập không còn hợp lệ hoặc đã bị thu hồi.'
              : res.status === 403
                ? 'Bạn không có quyền truy cập thông tin đơn đặt vé này.'
                : res.status === 404
                  ? 'Không tìm thấy đơn đặt vé thuộc tài khoản hiện tại.'
                  : res.status === 503
                    ? 'Hệ thống xác thực phiên đang tạm gián đoạn, vui lòng thử lại.'
                    : 'Không thể tải thông tin đơn chờ mua.';
        setErrorEntry({ scopeKey: reqScopeKey, code: fallbackCode, message: fallbackMsg });
        return;
      }
      const parsed = OrderViewSchema.safeParse(rawData);
      if (!parsed.success) {
        setOrderEntry(null);
        setErrorEntry({
          scopeKey: reqScopeKey,
          code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
          message: 'Dữ liệu đơn đặt vé trả về không đúng định dạng hợp đồng.',
        });
        return;
      }
      const view = parsed.data;
      setOrderEntry({
        scopeKey: reqScopeKey,
        order: view,
        serverOffsetMs: Date.parse(view.serverTime) - Date.now(),
      });
      setErrorEntry(null);

      const persistedRel = loadPersistentReleaseCommand({
        subjectUserId,
        sessionId,
        orderId: view.orderId,
        baseRevision: view.currentRevision,
        holdId: view.holdId,
      });
      setReleaseCmdEntry(persistedRel ? { scopeKey: reqScopeKey, cmd: persistedRel } : null);
    } catch (err) {
      if (!isStillCurrent()) {
        return;
      }
      if ((err as { name?: string })?.name === 'AbortError') return;
      setErrorEntry({
        scopeKey: reqScopeKey,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Mất kết nối tới Cinema Core khi tải đơn.',
      });
    }
  }, [isAuthenticated, subjectUserId, sessionId, orderId]);

  const pollReleaseOperation = useCallback(
    async (
      cmd: PersistentReleaseCommandState
    ): Promise<'SUCCEEDED' | 'PROCESSING' | 'REJECTED' | 'NOT_FOUND' | 'AUTH_ERROR' | 'NETWORK_ERROR'> => {
      const reqScopeKey = `${cmd.subjectUserId}:${cmd.sessionId}:${cmd.orderId}`;
      const pollSeq = ++releaseOpSeqRef.current;
      const isCurrentPoll = () =>
        activeScopeKeyRef.current === reqScopeKey && pollSeq === releaseOpSeqRef.current;

      if (!isCurrentPoll()) {
        return 'AUTH_ERROR';
      }

      try {
        const opRes = await fetch(
          `/api/booking/v1/operations/RELEASE_ORDER/${encodeURIComponent(cmd.operationId)}`,
          { cache: 'no-store' }
        );
        const rawJson = await opRes.json().catch(() => null);
        if (!isCurrentPoll()) {
          return 'AUTH_ERROR';
        }
        if (opRes.status === 401 || opRes.status === 403 || opRes.status === 503) {
          const apiErr = BookingApiErrorSchema.safeParse(rawJson);
          const errCode =
            apiErr.success
              ? apiErr.data.code
              : opRes.status === 401
                ? 'SESSION_REVOKED'
                : opRes.status === 403
                  ? 'RESOURCE_FORBIDDEN'
                  : 'AUTH_VERIFICATION_DEGRADED';
          if (opRes.status === 401 || opRes.status === 403 || errCode === 'AUTH_VERIFICATION_DEGRADED') {
            // R08: purge protected order UI state, while PRESERVING R07 persistent release command record intact!
            setOrderEntry(null);
            setRecoveryEntry(null);
            setErrorEntry({
              scopeKey: reqScopeKey,
              code: errCode,
              message: apiErr.success
                ? apiErr.data.message
                : opRes.status === 401
                  ? 'Phiên làm việc không còn quyền truy cập.'
                  : opRes.status === 403
                    ? 'Không có quyền thực hiện hoặc tra cứu đơn này.'
                    : 'Hệ thống xác thực phiên đang tạm gián đoạn; mã lệnh hủy gốc vẫn được giữ nguyên.',
            });
            return 'AUTH_ERROR';
          }
          setErrorEntry({
            scopeKey: reqScopeKey,
            code: errCode,
            message: apiErr.success ? apiErr.data.message : 'Chưa thể tra cứu lệnh hủy lúc này.',
          });
          return 'NETWORK_ERROR';
        }
        if (opRes.status === 404) {
          const retryableCmd: PersistentReleaseCommandState = {
            ...cmd,
            lifecycle: 'RETRYABLE_SAME_OP',
            lookupNotFoundCount: cmd.lookupNotFoundCount + 1,
            updatedAtMs: Date.now(),
          };
          savePersistentReleaseCommand(retryableCmd);
          setReleaseCmdEntry({ scopeKey: reqScopeKey, cmd: retryableCmd });
          return 'NOT_FOUND';
        }
        if (!opRes.ok) {
          return 'NETWORK_ERROR';
        }
        const parsedOp = OperationViewSchema.safeParse(rawJson);
        if (!parsedOp.success || !isCurrentPoll()) {
          return 'NETWORK_ERROR';
        }
        const op = parsedOp.data;
        if (op.state === 'SUCCEEDED') {
          clearPersistentReleaseCommand({
            subjectUserId: cmd.subjectUserId,
            sessionId: cmd.sessionId,
            orderId: cmd.orderId,
          });
          setReleaseCmdEntry(null);
          setRecoveryEntry({
            scopeKey: reqScopeKey,
            text: `Thao tác hủy giữ chỗ ${cmd.operationId} đã hoàn tất trên Cinema Core.`,
          });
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
          setReleaseCmdEntry({ scopeKey: reqScopeKey, cmd: procCmd });
          setRecoveryEntry({
            scopeKey: reqScopeKey,
            text: `Lệnh hủy ${cmd.operationId} đang được Cinema Core xử lý.`,
          });
          return 'PROCESSING';
        }
        clearPersistentReleaseCommand({
          subjectUserId: cmd.subjectUserId,
          sessionId: cmd.sessionId,
          orderId: cmd.orderId,
        });
        setReleaseCmdEntry(null);
        setErrorEntry({
          scopeKey: reqScopeKey,
          code: op.errorCode,
          message: op.errorMessage ?? `Lệnh hủy bị từ chối (${op.errorCode}).`,
        });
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
    releaseSeqRef.current += 1;
    releaseOpSeqRef.current += 1;
    recoveryCheckSeqRef.current += 1;
    setOrderEntry(null);
    setRecoveryEntry(null);
    setErrorEntry(null);
    setReleaseCmdEntry(null);
    setReleasingScopeKey(null);

    if (isAuthenticated && subjectUserId && sessionId) {
      const persisted = loadPersistentReleaseCommand({
        subjectUserId,
        sessionId,
        orderId,
      });
      if (persisted && isReleaseCommandUnresolved(persisted)) {
        setReleaseCmdEntry({ scopeKey, cmd: persisted });
        void pollReleaseOperation(persisted);
      }
      void loadOrder();
    }
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [isAuthenticated, scopeKey, subjectUserId, sessionId, orderId, loadOrder, pollReleaseOperation]);

  useEffect(() => {
    const tick = setInterval(() => setNowTickMs(Date.now()), 1000);
    const resync = setInterval(() => {
      if (isAuthenticated && subjectUserId && sessionId) {
        void loadOrder();
      }
    }, 15_000);
    return () => {
      clearInterval(tick);
      clearInterval(resync);
    };
  }, [isAuthenticated, subjectUserId, sessionId, loadOrder]);

  const remainingMs = useMemo(() => {
    if (!order) return 0;
    const syncedNow = nowTickMs + serverOffsetMs;
    return Math.max(0, Date.parse(order.holdExpiresAt) - syncedNow);
  }, [order, nowTickMs, serverOffsetMs]);

  const handleReleaseOrder = async () => {
    if (!order || !isAuthenticated || !subjectUserId || !sessionId) return;
    const reqScopeKey = scopeKey;
    const reqSubjectUserId = subjectUserId;
    const reqSessionId = sessionId;
    const reqOrderId = order.orderId;
    const reqBaseRevision = order.currentRevision;
    const reqHoldId = order.holdId;
    const relSeq = ++releaseSeqRef.current;

    const isCurrentRelease = () =>
      activeScopeKeyRef.current === reqScopeKey && relSeq === releaseSeqRef.current;

    setReleasingScopeKey(reqScopeKey);
    setErrorEntry(null);
    setRecoveryEntry(null);

    const activeCmd =
      releaseCmd &&
      releaseCmd.subjectUserId === reqSubjectUserId &&
      releaseCmd.sessionId === reqSessionId &&
      releaseCmd.orderId === reqOrderId &&
      releaseCmd.baseRevision === reqBaseRevision &&
      releaseCmd.holdId === reqHoldId &&
      releaseCmd.lifecycle !== 'SUCCEEDED' &&
      releaseCmd.lifecycle !== 'REJECTED'
        ? releaseCmd
        : getOrCreatePersistentReleaseCommand({
            subjectUserId: reqSubjectUserId,
            sessionId: reqSessionId,
            orderId: reqOrderId,
            baseRevision: reqBaseRevision,
            holdId: reqHoldId,
            reason: 'USER_CANCELLED',
          });

    try {
      // Lookup original operation first when recovering from prior UNRESOLVED/PROCESSING state
      if (activeCmd.lifecycle === 'UNRESOLVED' || activeCmd.lifecycle === 'PROCESSING') {
        const lookupOutcome = await pollReleaseOperation(activeCmd);
        if (!isCurrentRelease()) return;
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
      setReleaseCmdEntry({ scopeKey: reqScopeKey, cmd: inFlightCmd });
      recordPendingCreateOperationRef('RELEASE_ORDER', inFlightCmd.operationId, reqOrderId, {
        subjectUserId: reqSubjectUserId,
        sessionId: reqSessionId,
        orderId: reqOrderId,
      });

      const res = await fetch(`/api/booking/v1/orders/${encodeURIComponent(reqOrderId)}/release`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: inFlightCmd.operationId,
          baseRevision: reqBaseRevision,
          holdId: reqHoldId,
          reason: inFlightCmd.reason,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!isCurrentRelease()) {
        return;
      }

      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(body);
        const parsedCode = apiErr.success ? apiErr.data.code : null;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          // Immediately purge protected order UI state regardless of JSON body parse status;
          // only clear persistent release record on definitive 404 ORDER_NOT_FOUND, preserving R07 across 401/403!
          setOrderEntry(null);
          setRecoveryEntry(null);
          if (res.status === 404) {
            setReleaseCmdEntry(null);
            clearPersistentReleaseCommand({
              subjectUserId: reqSubjectUserId,
              sessionId: reqSessionId,
              orderId: reqOrderId,
            });
          }
          setErrorEntry({
            scopeKey: reqScopeKey,
            code:
              parsedCode ??
              (res.status === 401
                ? 'SESSION_REVOKED'
                : res.status === 403
                  ? 'RESOURCE_FORBIDDEN'
                  : 'ORDER_NOT_FOUND'),
            message: apiErr.success
              ? apiErr.data.message
              : res.status === 401
                ? 'Phiên làm việc hết hiệu lực hoặc bị thu hồi. Đã giữ nguyên mã hủy gốc.'
                : res.status === 403
                  ? 'Không có quyền thực hiện thao tác trên đơn này.'
                  : 'Không tìm thấy đơn đặt vé thuộc tài khoản hiện tại.',
          });
          return;
        }
        if (res.status === 503 && (!apiErr.success || apiErr.data.code === 'AUTH_VERIFICATION_DEGRADED')) {
          setOrderEntry(null);
          setRecoveryEntry(null);
          setErrorEntry({
            scopeKey: reqScopeKey,
            code: apiErr.success ? apiErr.data.code : 'AUTH_VERIFICATION_DEGRADED',
            message: apiErr.success
              ? apiErr.data.message
              : 'Xác thực phiên đang tạm gián đoạn; mã lệnh hủy gốc vẫn được giữ nguyên.',
          });
          return;
        }
        if (apiErr.success && (apiErr.data.retryable || apiErr.data.nextAction === 'POLL_OPERATION')) {
          setErrorEntry({ scopeKey: reqScopeKey, code: apiErr.data.code, message: apiErr.data.message });
          await pollReleaseOperation(inFlightCmd);
          return;
        }
        if (apiErr.success) {
          clearPersistentReleaseCommand({
            subjectUserId: reqSubjectUserId,
            sessionId: reqSessionId,
            orderId: reqOrderId,
          });
          setReleaseCmdEntry(null);
          setErrorEntry({ scopeKey: reqScopeKey, code: apiErr.data.code, message: apiErr.data.message });
          await loadOrder();
          return;
        }
        // Unparseable non-404 error: keep unresolved release op & poll
        setErrorEntry({
          scopeKey: reqScopeKey,
          code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
          message: 'Phản hồi hủy giữ chỗ không hợp lệ; đang kiểm tra lại mã lệnh gốc.',
        });
        await pollReleaseOperation(inFlightCmd);
        return;
      }

      const relParsed = ReleaseOrderResponseSchema.safeParse(body);
      if (!relParsed.success) {
        setErrorEntry({
          scopeKey: reqScopeKey,
          code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
          message: 'Phản hồi hủy giữ chỗ không đúng định dạng; đang tra cứu mã lệnh gốc.',
        });
        await pollReleaseOperation(inFlightCmd);
        return;
      }
      clearPersistentReleaseCommand({
        subjectUserId: reqSubjectUserId,
        sessionId: reqSessionId,
        orderId: reqOrderId,
      });
      setReleaseCmdEntry(null);
      await loadOrder();
    } catch {
      if (!isCurrentRelease()) return;
      setErrorEntry({
        scopeKey: reqScopeKey,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Mất kết nối khi hủy giữ chỗ. Đang kiểm tra trạng thái mã lệnh gốc…',
      });
      await pollReleaseOperation(activeCmd);
    } finally {
      if (activeScopeKeyRef.current === reqScopeKey && relSeq === releaseSeqRef.current) {
        setReleasingScopeKey(null);
      }
    }
  };

  const handleCheckActiveHoldOrLastOp = async () => {
    if (!isAuthenticated || !subjectUserId || !sessionId) return;
    const reqScopeKey = scopeKey;
    const reqSubjectUserId = subjectUserId;
    const reqSessionId = sessionId;
    const reqOrderId = orderId;
    const checkSeq = ++recoveryCheckSeqRef.current;

    const isStillCurrent = () =>
      activeScopeKeyRef.current === reqScopeKey && checkSeq === recoveryCheckSeqRef.current;

    try {
      const holdRes = await fetch('/api/booking/v1/me/active-hold', { cache: 'no-store' });
      const holdJson = await holdRes.json().catch(() => null);
      if (!isStillCurrent()) return;

      if (!holdRes.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(holdJson);
        const parsedCode = apiErr.success ? apiErr.data.code : null;
        if (isAuthOrAccessDenialStatus(holdRes.status, parsedCode) || holdRes.status === 503) {
          setOrderEntry(null);
          setRecoveryEntry(null);
          setErrorEntry({
            scopeKey: reqScopeKey,
            code:
              parsedCode ??
              (holdRes.status === 401
                ? 'SESSION_REVOKED'
                : holdRes.status === 403
                  ? 'RESOURCE_FORBIDDEN'
                  : 'AUTH_VERIFICATION_DEGRADED'),
            message: apiErr.success
              ? apiErr.data.message
              : 'Không thể xác minh quyền truy cập khi kiểm tra lượt giữ ghế.',
          });
          return;
        }
      } else {
        const parsed = ActiveHoldLookupResponseSchema.safeParse(holdJson);
        if (parsed.success && parsed.data.order) {
          setRecoveryEntry({
            scopeKey: reqScopeKey,
            text: `Tìm thấy đơn đang giữ ghế: ${parsed.data.order.orderId}`,
          });
          return;
        }
      }

      const lastRef = readLastBookingOperationRef({
        subjectUserId: reqSubjectUserId,
        sessionId: reqSessionId,
        orderId: reqOrderId,
      });
      if (lastRef) {
        const opRes = await fetch(
          `/api/booking/v1/operations/${encodeURIComponent(lastRef.operationType)}/${encodeURIComponent(lastRef.operationId)}`,
          { cache: 'no-store' }
        );
        const opJson = await opRes.json().catch(() => null);
        if (!isStillCurrent()) return;

        if (!opRes.ok) {
          const apiErr = BookingApiErrorSchema.safeParse(opJson);
          const parsedCode = apiErr.success ? apiErr.data.code : null;
          if (opRes.status === 401 || opRes.status === 403 || parsedCode === 'AUTH_VERIFICATION_DEGRADED') {
            setOrderEntry(null);
            setRecoveryEntry(null);
            setErrorEntry({
              scopeKey: reqScopeKey,
              code: parsedCode ?? (opRes.status === 401 ? 'SESSION_REVOKED' : 'RESOURCE_FORBIDDEN'),
              message: apiErr.success
                ? apiErr.data.message
                : 'Phiên làm việc bị từ chối khi tra cứu thao tác gốc.',
            });
            return;
          }
        } else {
          const opParsed = OperationViewSchema.safeParse(opJson);
          if (opParsed.success) {
            setRecoveryEntry({
              scopeKey: reqScopeKey,
              text: `Kết quả thao tác gốc (${opParsed.data.operationId}): ${opParsed.data.state} · HTTP ${opParsed.data.httpStatus}`,
            });
            return;
          }
        }
      }
      setRecoveryEntry({
        scopeKey: reqScopeKey,
        text: 'Không tìm thấy lượt giữ ghế nào đang hiệu lực cho tài khoản này.',
      });
    } catch {
      if (!isStillCurrent()) return;
      setRecoveryEntry({
        scopeKey: reqScopeKey,
        text: 'Không thể tra cứu phục hồi lúc này.',
      });
    }
  };

  if (authStatus === 'loading') {
    return (
      <div className={coreStyles.panelRoot}>
        <p role="status">Đang kiểm tra phiên đăng nhập…</p>
      </div>
    );
  }

  if (!isAuthenticated) {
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
              <>
                <button
                  type="button"
                  className={coreStyles.secondaryBtn}
                  onClick={() => void loadOrder()}
                >
                  <RefreshCw size={14} style={{ marginRight: 6 }} aria-hidden="true" />
                  Thử đồng bộ lại
                </button>
                <button
                  type="button"
                  className={coreStyles.secondaryBtn}
                  onClick={() => void handleCheckActiveHoldOrLastOp()}
                >
                  Tra cứu lượt giữ & mã thao tác gốc
                </button>
              </>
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
