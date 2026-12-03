'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Check, Clock, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  ActiveHoldLookupResponseSchema,
  BookingApiErrorSchema,
  BookingSnapshotSchema,
  HOLD_TTL_SECONDS,
  OperationViewSchema,
  OrderViewSchema,
  QuoteViewSchema,
  type BookingApiError,
  type BookingSnapshot,
  type OrderView,
  type QuoteView,
  type SeatPricingUnit,
} from '@platform/contracts';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import type { Seat } from '../model/types.ts';
import { formatCurrency, MAX_SEATS_PER_BOOKING, toggleSeat } from '../model/booking-logic.ts';
import {
  applySeatDraftChange,
  beginCreateOrderAttempt,
  consumeAnonA02SeatDraft,
  createEmptyBookingSessionState,
  isCreateCommandUnresolved,
  loadBookingSessionState,
  markCreateCommandUnresolved,
  readLastBookingOperationRef,
  recordPendingCreateOperationRef,
  resolveCreateCommandDefinitive,
  rotateConfirmationForActiveQuote,
  saveAnonA02SeatDraft,
  saveBookingSessionState,
  type BookingCoreSessionState,
} from '../model/booking-session.ts';
import { SeatGrid } from './SeatGrid.tsx';
import { SeatLegend } from './SeatLegend.tsx';
import coreStyles from '../styles/booking-core.module.css';
import styles from '../styles/seat-selection-view.module.css';

interface CoreBookingPanelProps {
  movieId?: string;
  showtimeId: string;
}

function mapSnapshotSeatsToGrid(snapshot: BookingSnapshot): {
  seats: Seat[];
  unitsBySeatId: Map<string, SeatPricingUnit>;
} {
  const unitMap = new Map(snapshot.seatPricingUnits.map((u) => [u.unitId, u]));
  const unitsBySeatId = new Map<string, SeatPricingUnit>();
  const seats: Seat[] = snapshot.seats.map((s) => {
    const unit = unitMap.get(s.pricingUnitId);
    if (unit) {
      unitsBySeatId.set(s.seatId, unit);
    }
    const rawUnitPrice = unit ? Number(unit.displayPriceVnd) : 0;
    const displaySeatPrice =
      s.seatType === 'sweetbox' && unit && unit.seatIds.length === 2
        ? Math.round(rawUnitPrice / 2)
        : rawUnitPrice;

    const status = (
      s.status === 'AVAILABLE'
        ? 'available'
        : s.status === 'HELD'
          ? 'held'
          : s.status === 'RESERVED'
            ? 'reserved'
            : 'maintenance'
    ) as Seat['status'];

    return {
      id: s.seatId,
      row: s.row,
      number: s.col,
      type: s.seatType,
      status,
      price: displaySeatPrice,
      label: s.label,
      pairId: s.pairId ?? undefined,
    };
  });
  return { seats, unitsBySeatId };
}

function computeSelectedPricingSummary(
  selectedSeatIds: readonly string[],
  unitsBySeatId: ReadonlyMap<string, SeatPricingUnit>
): { units: SeatPricingUnit[]; totalVnd: number } {
  const seenUnits = new Set<string>();
  const units: SeatPricingUnit[] = [];
  let totalVnd = 0;

  for (const seatId of selectedSeatIds) {
    const unit = unitsBySeatId.get(seatId);
    if (!unit || seenUnits.has(unit.unitId)) continue;
    seenUnits.add(unit.unitId);
    units.push(unit);
    totalVnd += Number(unit.displayPriceVnd);
  }
  return { units, totalVnd };
}

export const CoreBookingPanel: React.FC<CoreBookingPanelProps> = ({
  movieId,
  showtimeId,
}) => {
  const router = useRouter();
  const { status: authStatus, snapshot: authSnapshot, refresh: refreshAuth } = useSessionSnapshot();
  const isAuthenticated = authStatus === 'authenticated' && Boolean(authSnapshot?.user.id) && Boolean(authSnapshot?.session.id);
  const subjectUserId = isAuthenticated ? authSnapshot?.user.id ?? null : null;
  const sessionId = isAuthenticated ? authSnapshot?.session.id ?? null : null;
  const scopeKey = `${subjectUserId ?? 'anon'}:${sessionId ?? 'anon'}:${showtimeId}`;

  const [coreSnapshotEntry, setCoreSnapshotEntry] = useState<{ showtimeId: string; data: BookingSnapshot } | null>(null);
  const [loadErrorEntry, setLoadErrorEntry] = useState<{ showtimeId: string; message: string } | null>(null);
  const [alertEntry, setAlertEntry] = useState<{ scopeKey: string; message: string } | null>(null);
  const [apiErrorEntry, setApiErrorEntry] = useState<{ scopeKey: string; error: BookingApiError } | null>(null);
  const [activeHoldEntry, setActiveHoldEntry] = useState<{ scopeKey: string; order: OrderView } | null>(null);

  const [sessionState, setSessionState] = useState<BookingCoreSessionState>(() =>
    createEmptyBookingSessionState({ subjectUserId: null, sessionId: null, showtimeId })
  );
  const [quoteEntry, setQuoteEntry] = useState<{ scopeKey: string; quote: QuoteView } | null>(null);
  const [admissionAckEntry, setAdmissionAckEntry] = useState<{ scopeKey: string; checked: boolean } | null>(null);
  const [quotingScopeKey, setQuotingScopeKey] = useState<string | null>(null);
  const [creatingScopeKey, setCreatingScopeKey] = useState<string | null>(null);
  const [reconfirmEntry, setReconfirmEntry] = useState<{ scopeKey: string; required: boolean } | null>(null);

  const didRestoreRef = useRef<string>('');
  const snapshotReqSeqRef = useRef<number>(0);
  const activeHoldSeqRef = useRef<number>(0);
  const quoteReqSeqRef = useRef<number>(0);
  const opPollSeqRef = useRef<number>(0);
  const opSubmitSeqRef = useRef<number>(0);
  const activeScopeKeyRef = useRef<string>(scopeKey);
  const activeShowtimeIdRef = useRef<string>(showtimeId);
  activeScopeKeyRef.current = scopeKey;
  activeShowtimeIdRef.current = showtimeId;

  // Bind ALL protected/session UI state to current (subjectUserId, sessionId, showtimeId) directly in render
  const effectiveSessionState = useMemo(() => {
    const matchesScope =
      sessionState.subjectUserId === subjectUserId &&
      sessionState.sessionId === sessionId &&
      sessionState.showtimeId === showtimeId;
    return matchesScope
      ? sessionState
      : createEmptyBookingSessionState({ subjectUserId, sessionId, showtimeId });
  }, [sessionState, subjectUserId, sessionId, showtimeId]);

  const coreSnapshot = coreSnapshotEntry?.showtimeId === showtimeId ? coreSnapshotEntry.data : null;
  const loadError = loadErrorEntry?.showtimeId === showtimeId ? loadErrorEntry.message : null;
  const alertMessage = alertEntry?.scopeKey === scopeKey ? alertEntry.message : null;
  const lastApiError = apiErrorEntry?.scopeKey === scopeKey ? apiErrorEntry.error : null;
  const activeHoldOrder = isAuthenticated && activeHoldEntry?.scopeKey === scopeKey ? activeHoldEntry.order : null;
  const quote = isAuthenticated && quoteEntry?.scopeKey === scopeKey ? quoteEntry.quote : null;
  const admissionAckChecked = isAuthenticated && admissionAckEntry?.scopeKey === scopeKey ? admissionAckEntry.checked : false;
  const isQuoting = isAuthenticated && quotingScopeKey === scopeKey;
  const isCreating = isAuthenticated && creatingScopeKey === scopeKey;
  const needsReconfirmOnActiveQuote = isAuthenticated && reconfirmEntry?.scopeKey === scopeKey ? reconfirmEntry.required : false;

  const setAlertMessageForScope = useCallback((targetScope: string, message: string | null) => {
    setAlertEntry(message ? { scopeKey: targetScope, message } : null);
  }, []);

  const setLastApiErrorForScope = useCallback((targetScope: string, error: BookingApiError | null) => {
    setApiErrorEntry(error ? { scopeKey: targetScope, error } : null);
  }, []);

  const seatReturnUrl = useMemo(() => {
    const base = movieId
      ? `/booking/${encodeURIComponent(movieId)}/seats`
      : `/showtimes/${encodeURIComponent(showtimeId)}/seats`;
    return `${base}?showtimeId=${encodeURIComponent(showtimeId)}`;
  }, [movieId, showtimeId]);

  const fetchSnapshot = useCallback(async () => {
    const reqShowtimeId = showtimeId;
    const seq = ++snapshotReqSeqRef.current;
    try {
      const res = await fetch(`/api/booking/v1/showtimes/${encodeURIComponent(reqShowtimeId)}/snapshot`, {
        cache: 'no-store',
      });
      const data = await res.json().catch(() => null);
      if (seq !== snapshotReqSeqRef.current || activeShowtimeIdRef.current !== reqShowtimeId) return;
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        setLoadErrorEntry({
          showtimeId: reqShowtimeId,
          message: apiErr.success ? apiErr.data.message : 'Không thể tải sơ đồ ghế từ Cinema Core.',
        });
        return;
      }
      const parsed = BookingSnapshotSchema.safeParse(data);
      if (!parsed.success) {
        setLoadErrorEntry({
          showtimeId: reqShowtimeId,
          message: 'Dữ liệu sơ đồ ghế từ Cinema Core không hợp lệ.',
        });
        return;
      }
      setCoreSnapshotEntry({ showtimeId: reqShowtimeId, data: parsed.data });
      setLoadErrorEntry(null);
    } catch {
      if (seq !== snapshotReqSeqRef.current || activeShowtimeIdRef.current !== reqShowtimeId) return;
      setLoadErrorEntry({
        showtimeId: reqShowtimeId,
        message: 'Mất kết nối tới máy chủ Cinema Core.',
      });
    }
  }, [showtimeId]);

  const fetchActiveHold = useCallback(async () => {
    const reqScopeKey = activeScopeKeyRef.current;
    const seq = ++activeHoldSeqRef.current;
    if (!isAuthenticated || !subjectUserId || !sessionId) {
      setActiveHoldEntry(null);
      return;
    }
    try {
      const res = await fetch('/api/booking/v1/me/active-hold', { cache: 'no-store' });
      const rawJson = await res.json().catch(() => null);
      if (activeScopeKeyRef.current !== reqScopeKey || seq !== activeHoldSeqRef.current) {
        return;
      }
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(rawJson);
        if (
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404 ||
          (res.status === 503 && (!apiErr.success || apiErr.data.code === 'AUTH_VERIFICATION_DEGRADED'))
        ) {
          setActiveHoldEntry(null);
        }
        return;
      }
      const parsed = ActiveHoldLookupResponseSchema.safeParse(rawJson);
      if (parsed.success) {
        setActiveHoldEntry(
          parsed.data.order ? { scopeKey: reqScopeKey, order: parsed.data.order } : null
        );
      }
    } catch {
      // Non-fatal check
    }
  }, [isAuthenticated, subjectUserId, sessionId]);

  useEffect(() => {
    void fetchSnapshot();
  }, [fetchSnapshot]);

  useEffect(() => {
    void fetchActiveHold();
  }, [fetchActiveHold]);

  // SSE invalidation + 10s snapshot fallback polling (ADR-0029)
  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/booking/v1/showtimes/${encodeURIComponent(showtimeId)}/events`);
      const onInvalidate = () => {
        if (!closed) void fetchSnapshot();
      };
      es.addEventListener('SHOWTIME_SNAPSHOT_INVALIDATED', onInvalidate);
      es.addEventListener('SHOWTIME_STATUS_CHANGED', onInvalidate);
      es.onerror = () => {
        if (!closed) void fetchSnapshot();
      };
    } catch {
      // Fallback interval handles environments without EventSource
    }
    const poll = setInterval(() => {
      if (!closed) void fetchSnapshot();
    }, 10_000);
    return () => {
      closed = true;
      clearInterval(poll);
      es?.close();
    };
  }, [showtimeId, fetchSnapshot]);

  const handlePollPendingOperation = useCallback(
    async (operationId: string) => {
      const reqScopeKey = activeScopeKeyRef.current;
      const reqSubjectUserId = subjectUserId;
      const reqSessionId = sessionId;
      const reqShowtimeId = showtimeId;
      const pollSeq = ++opPollSeqRef.current;

      const isCurrentPoll = () =>
        activeScopeKeyRef.current === reqScopeKey && pollSeq === opPollSeqRef.current;

      try {
        const opRes = await fetch(
          `/api/booking/v1/operations/CREATE_ORDER/${encodeURIComponent(operationId)}`,
          { cache: 'no-store' }
        );
        const opJson = await opRes.json().catch(() => null);
        if (!isCurrentPoll()) return;

        if (!opRes.ok) {
          const err = BookingApiErrorSchema.safeParse(opJson);
          if (opRes.status === 404) {
            // Prior CREATE response lost or rollback occurred before recording operation -> keep exact original IDs for safe same-ID retry
            setSessionState((prev) => {
              if (
                prev.subjectUserId !== reqSubjectUserId ||
                prev.sessionId !== reqSessionId ||
                prev.showtimeId !== reqShowtimeId ||
                prev.unresolvedCreateCommand?.operationId !== operationId
              ) {
                return prev;
              }
              const updated = markCreateCommandUnresolved(prev, 'RETRYABLE_SAME_OP', {
                lookupNotFoundCount: (prev.unresolvedCreateCommand?.lookupNotFoundCount ?? 0) + 1,
                lastErrorMessage:
                  'Chưa tìm thấy kết quả lệnh trên Cinema Core. Giữ nguyên mã lệnh gốc để kiểm tra lại hoặc gửi lại an toàn.',
              });
              saveBookingSessionState(updated);
              return updated;
            });
            setLastApiErrorForScope(reqScopeKey, err.success ? err.data : null);
            setAlertMessageForScope(
              reqScopeKey,
              'Chưa tìm thấy kết quả lệnh trước đó trên Cinema Core. Bạn có thể kiểm tra lại hoặc thử lại bằng đúng mã lệnh gốc.'
            );
            return;
          }

          // Non-definitive auth/availability denial (401/403/503) or malformed error response:
          // ALWAYS preserve the unresolved command record intact until a contract-terminal outcome is established.
          const synthesizedErr: BookingApiError = err.success
            ? err.data
            : {
                code:
                  opRes.status === 401
                    ? 'SESSION_REVOKED'
                    : opRes.status === 403
                      ? 'RESOURCE_FORBIDDEN'
                      : 'AUTH_VERIFICATION_DEGRADED',
                message:
                  opRes.status === 401
                    ? 'Phiên đăng nhập không còn hiệu lực. Đã giữ nguyên mã lệnh gốc để bạn đăng nhập lại và đối soát.'
                    : opRes.status === 403
                      ? 'Không đủ quyền đối soát lệnh lúc này. Mã lệnh gốc vẫn được giữ nguyên.'
                      : 'Không thể đối soát trạng thái lệnh từ Cinema Core lúc này. Giữ nguyên mã lệnh gốc.',
                httpStatus: (opRes.status === 401 || opRes.status === 403 || opRes.status === 503
                  ? opRes.status
                  : 503) as 401 | 403 | 503,
                retryable: opRes.status === 503,
                nextAction: opRes.status === 401 ? 'SIGN_IN' : opRes.status === 503 ? 'RETRY_LATER' : 'NONE',
                operationRef: {
                  operationType: 'CREATE_ORDER',
                  operationId,
                  href: `/api/v1/booking/operations/CREATE_ORDER/${operationId}`,
                },
                serverTime: new Date().toISOString(),
              };
          setLastApiErrorForScope(reqScopeKey, synthesizedErr);
          setAlertMessageForScope(reqScopeKey, synthesizedErr.message);
          return;
        }

        const parsedOp = OperationViewSchema.safeParse(opJson);
        if (!parsedOp.success) {
          setAlertMessageForScope(
            reqScopeKey,
            'Phản hồi trạng thái lệnh không đúng định dạng. Giữ nguyên mã lệnh gốc để kiểm tra lại.'
          );
          return;
        }
        const op = parsedOp.data;
        if (!isCurrentPoll()) return;

        if (op.state === 'SUCCEEDED' && op.orderId) {
          setSessionState((prev) => {
            if (
              prev.subjectUserId !== reqSubjectUserId ||
              prev.sessionId !== reqSessionId ||
              prev.showtimeId !== reqShowtimeId ||
              (prev.unresolvedCreateCommand && prev.unresolvedCreateCommand.operationId !== operationId)
            ) {
              return prev;
            }
            const resolved = resolveCreateCommandDefinitive(prev, {
              kind: 'SUCCEEDED',
              orderId: op.orderId!,
            });
            saveBookingSessionState(resolved);
            return resolved;
          });
          recordPendingCreateOperationRef('CREATE_ORDER', operationId, op.orderId, {
            subjectUserId: reqSubjectUserId,
            sessionId: reqSessionId,
            showtimeId: reqShowtimeId,
            orderId: op.orderId,
          });
          if (isCurrentPoll()) {
            router.push(`/booking/orders/${encodeURIComponent(op.orderId)}`);
          }
          return;
        }
        if (op.state === 'REJECTED') {
          setSessionState((prev) => {
            if (
              prev.subjectUserId !== reqSubjectUserId ||
              prev.sessionId !== reqSessionId ||
              prev.showtimeId !== reqShowtimeId ||
              (prev.unresolvedCreateCommand && prev.unresolvedCreateCommand.operationId !== operationId)
            ) {
              return prev;
            }
            const resolved = resolveCreateCommandDefinitive(prev, { kind: 'REJECTED' });
            saveBookingSessionState(resolved);
            return resolved;
          });
          setAlertMessageForScope(
            reqScopeKey,
            op.errorMessage ?? `Lệnh trước đó đã bị từ chối (${op.errorCode}).`
          );
          setReconfirmEntry({ scopeKey: reqScopeKey, required: true });
          await fetchSnapshot();
          return;
        }
        setSessionState((prev) => {
          if (
            prev.subjectUserId !== reqSubjectUserId ||
            prev.sessionId !== reqSessionId ||
            prev.showtimeId !== reqShowtimeId ||
            prev.unresolvedCreateCommand?.operationId !== operationId
          ) {
            return prev;
          }
          const updated = markCreateCommandUnresolved(prev, 'PROCESSING', {
            lastErrorMessage: 'Thao tác đang được Cinema Core hoàn tất.',
          });
          saveBookingSessionState(updated);
          return updated;
        });
        setAlertMessageForScope(
          reqScopeKey,
          'Thao tác đang được Cinema Core hoàn tất, vui lòng kiểm tra lại sau giây lát.'
        );
      } catch {
        if (!isCurrentPoll()) return;
        setAlertMessageForScope(
          reqScopeKey,
          'Không thể tra cứu trạng thái thao tác lúc này. Giữ nguyên mã lệnh gốc.'
        );
      }
    },
    [fetchSnapshot, router, sessionId, showtimeId, subjectUserId, setAlertMessageForScope, setLastApiErrorForScope]
  );

  // Sync subject/session draft scope, cancel/invalidate prior scope in-flight polls, restore A-02 handoff, and auto-poll unresolved commands
  useEffect(() => {
    if (authStatus === 'loading') return;
    if (didRestoreRef.current === scopeKey) return;
    didRestoreRef.current = scopeKey;
    opPollSeqRef.current += 1;
    opSubmitSeqRef.current += 1;
    quoteReqSeqRef.current += 1;
    activeHoldSeqRef.current += 1;

    const loaded = loadBookingSessionState({ subjectUserId, sessionId, showtimeId });
    let next = loaded;
    if (isAuthenticated && subjectUserId) {
      const handoffSeats = consumeAnonA02SeatDraft(showtimeId);
      if (handoffSeats && handoffSeats.length > 0) {
        next = applySeatDraftChange(next, handoffSeats);
        saveBookingSessionState(next);
      }
    }
    setSessionState(next);
    setQuoteEntry(null);
    setAdmissionAckEntry(null);
    setReconfirmEntry(null);
    setApiErrorEntry(null);
    setAlertEntry(null);
    setQuotingScopeKey(null);
    setCreatingScopeKey(null);

    if (isAuthenticated && isCreateCommandUnresolved(next.unresolvedCreateCommand)) {
      void handlePollPendingOperation(next.unresolvedCreateCommand!.operationId);
    } else if (isAuthenticated && subjectUserId && sessionId) {
      const lastOp = readLastBookingOperationRef({ subjectUserId, sessionId, showtimeId });
      if (lastOp?.operationType === 'CREATE_ORDER' && !lastOp.orderId) {
        void handlePollPendingOperation(lastOp.operationId);
      }
    }
  }, [authStatus, isAuthenticated, scopeKey, subjectUserId, sessionId, showtimeId, handlePollPendingOperation]);

  const { seats, unitsBySeatId } = useMemo(() => {
    if (!coreSnapshot) return { seats: [] as Seat[], unitsBySeatId: new Map<string, SeatPricingUnit>() };
    return mapSnapshotSeatsToGrid(coreSnapshot);
  }, [coreSnapshot]);

  const seatsMap = useMemo<Record<string, Seat>>(
    () => Object.fromEntries(seats.map((s) => [s.id, s])),
    [seats]
  );

  // Filter draft seats whenever Core snapshot refreshes; alert if any drafted seat became unavailable
  useEffect(() => {
    if (!coreSnapshot || effectiveSessionState.selectedSeatIds.length === 0) return;
    const validAvailable = effectiveSessionState.selectedSeatIds.filter((id) => {
      const seat = seatsMap[id];
      return seat && seat.status === 'available';
    });
    if (validAvailable.length !== effectiveSessionState.selectedSeatIds.length) {
      const targetScope = scopeKey;
      const updated = applySeatDraftChange(effectiveSessionState, validAvailable);
      setSessionState(updated);
      saveBookingSessionState(updated);
      setQuoteEntry(null);
      setAlertMessageForScope(
        targetScope,
        'Một số ghế bạn đã chọn vừa có người giữ hoặc đã đổi trạng thái. Sơ đồ đã được làm mới từ Cinema Core.'
      );
    }
  }, [coreSnapshot, seatsMap, effectiveSessionState, scopeKey, setAlertMessageForScope]);

  const showtimeStopped = useMemo(() => {
    if (!coreSnapshot) return false;
    return (
      coreSnapshot.saleStatus !== 'ACTIVE' ||
      Date.parse(coreSnapshot.serverTime) >= Date.parse(coreSnapshot.saleCutoffAtUtc)
    );
  }, [coreSnapshot]);

  const selectedSummary = useMemo(
    () => computeSelectedPricingSummary(effectiveSessionState.selectedSeatIds, unitsBySeatId),
    [effectiveSessionState.selectedSeatIds, unitsBySeatId]
  );

  const handleToggleSeat = (seatId: string) => {
    if (showtimeStopped || !coreSnapshot) return;
    const res = toggleSeat(seatId, effectiveSessionState.selectedSeatIds, seatsMap, MAX_SEATS_PER_BOOKING);
    if (res.error) {
      setAlertMessageForScope(scopeKey, res.error);
      return;
    }
    setAlertMessageForScope(scopeKey, null);
    setLastApiErrorForScope(scopeKey, null);
    const updated = applySeatDraftChange(effectiveSessionState, res.selectedIds);
    setSessionState(updated);
    saveBookingSessionState(updated);
    setQuoteEntry(null);
    setAdmissionAckEntry(null);
    setReconfirmEntry(null);
  };

  const handleRequestQuote = async () => {
    if (isCreateCommandUnresolved(effectiveSessionState.unresolvedCreateCommand)) {
      const unresolved = effectiveSessionState.unresolvedCreateCommand!;
      setAlertMessageForScope(
        scopeKey,
        `Đang có lệnh ${unresolved.operationId} chưa rõ kết quả. Vui lòng hoàn tất tra cứu lệnh trước khi lập báo giá mới.`
      );
      await handlePollPendingOperation(unresolved.operationId);
      return;
    }
    if (effectiveSessionState.selectedSeatIds.length === 0) {
      setAlertMessageForScope(scopeKey, 'Vui lòng chọn ít nhất 1 ghế trước khi tính báo giá.');
      return;
    }
    if (!isAuthenticated) {
      saveAnonA02SeatDraft(showtimeId, effectiveSessionState.selectedSeatIds);
      router.push(`/auth/login?next=${encodeURIComponent(seatReturnUrl)}`);
      return;
    }
    if (!authSnapshot?.user.emailVerified) {
      setAlertMessageForScope(scopeKey, 'Tài khoản cần xác minh email (BR-02) trước khi giữ vé.');
      return;
    }

    const reqScopeKey = scopeKey;
    const reqSeatIds = [...effectiveSessionState.selectedSeatIds];
    const reqSeq = ++quoteReqSeqRef.current;
    setQuotingScopeKey(reqScopeKey);
    setAlertMessageForScope(reqScopeKey, null);
    setLastApiErrorForScope(reqScopeKey, null);
    try {
      const res = await fetch(
        `/api/booking/v1/showtimes/${encodeURIComponent(showtimeId)}/quotes`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seatIds: reqSeatIds, combos: [] }),
        }
      );
      const data = await res.json().catch(() => null);
      if (activeScopeKeyRef.current !== reqScopeKey || reqSeq !== quoteReqSeqRef.current) {
        return;
      }
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        if (apiErr.success) {
          setLastApiErrorForScope(reqScopeKey, apiErr.data);
          setAlertMessageForScope(reqScopeKey, apiErr.data.message);
          if (apiErr.data.nextAction === 'REFRESH_SNAPSHOT') {
            await fetchSnapshot();
          }
        } else {
          setAlertMessageForScope(reqScopeKey, 'Không thể tính báo giá từ Cinema Core.');
        }
        return;
      }
      const parsedQuote = QuoteViewSchema.safeParse(data);
      if (!parsedQuote.success) {
        setAlertMessageForScope(reqScopeKey, 'Dữ liệu báo giá từ Cinema Core không hợp lệ.');
        return;
      }
      setQuoteEntry({ scopeKey: reqScopeKey, quote: parsedQuote.data });
      setAdmissionAckEntry(null);
      setReconfirmEntry(null);
    } catch {
      if (activeScopeKeyRef.current !== reqScopeKey || reqSeq !== quoteReqSeqRef.current) {
        return;
      }
      setAlertMessageForScope(reqScopeKey, 'Mất kết nối khi lấy báo giá từ Cinema Core.');
    } finally {
      if (activeScopeKeyRef.current === reqScopeKey && reqSeq === quoteReqSeqRef.current) {
        setQuotingScopeKey(null);
      }
    }
  };

  const submitCreateOrderPayload = async (
    nextState: BookingCoreSessionState,
    payload: {
      operationId: string;
      confirmationId: string;
      quoteId: string;
      quoteVersion: number;
      admissionPolicyVersion: number;
    }
  ) => {
    const reqScopeKey = activeScopeKeyRef.current;
    const reqSubjectUserId = subjectUserId;
    const reqSessionId = sessionId;
    const reqShowtimeId = showtimeId;
    const submitSeq = ++opSubmitSeqRef.current;
    opPollSeqRef.current += 1;

    const isCurrentSubmit = () =>
      activeScopeKeyRef.current === reqScopeKey && submitSeq === opSubmitSeqRef.current;

    const submittedState = markCreateCommandUnresolved(nextState, 'UNRESOLVED', {
      lastErrorMessage: null,
    });
    setSessionState(submittedState);
    saveBookingSessionState(submittedState);
    recordPendingCreateOperationRef('CREATE_ORDER', payload.operationId, null, {
      subjectUserId: reqSubjectUserId,
      sessionId: reqSessionId,
      showtimeId: reqShowtimeId,
    });

    try {
      const res = await fetch('/api/booking/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId: payload.operationId,
          confirmationId: payload.confirmationId,
          quoteId: payload.quoteId,
          quoteVersion: payload.quoteVersion,
          admissionAck: {
            policyVersion: payload.admissionPolicyVersion,
            acknowledgedGroupEligibility: true,
          },
        }),
      });

      const body = await res.json().catch(() => null);
      if (!isCurrentSubmit()) return;

      if (res.status === 201) {
        const parsedOrder = OrderViewSchema.safeParse(body);
        if (!parsedOrder.success) {
          setAlertMessageForScope(
            reqScopeKey,
            'Phản hồi đơn không hợp lệ từ Cinema Core; đang đối soát mã lệnh gốc.'
          );
          await handlePollPendingOperation(payload.operationId);
          return;
        }
        const createdOrder = parsedOrder.data;
        const completedState = resolveCreateCommandDefinitive(submittedState, {
          kind: 'SUCCEEDED',
          orderId: createdOrder.orderId,
        });
        setSessionState(completedState);
        saveBookingSessionState(completedState);
        recordPendingCreateOperationRef('CREATE_ORDER', payload.operationId, createdOrder.orderId, {
          subjectUserId: reqSubjectUserId,
          sessionId: reqSessionId,
          showtimeId: reqShowtimeId,
          orderId: createdOrder.orderId,
        });
        if (isCurrentSubmit()) {
          router.push(`/booking/orders/${encodeURIComponent(createdOrder.orderId)}`);
        }
        return;
      }

      if (res.status === 202) {
        await handlePollPendingOperation(payload.operationId);
        return;
      }

      const apiErr = BookingApiErrorSchema.safeParse(body);
      if (!apiErr.success) {
        // Malformed or empty error body (including 401/403/503 proxy HTML): preserve unresolved command record & poll/recover cleanly
        const fallbackErr: BookingApiError = {
          code:
            res.status === 401
              ? 'SESSION_REVOKED'
              : res.status === 403
                ? 'RESOURCE_FORBIDDEN'
                : 'BOOKING_TEMPORARILY_UNAVAILABLE',
          message:
            res.status === 401
              ? 'Phiên làm việc bị từ chối hoặc hết hạn trong lúc gửi lệnh. Đã giữ nguyên mã lệnh gốc.'
              : res.status === 403
                ? 'Yêu cầu chưa đủ quyền thực thi. Giữ nguyên mã lệnh gốc.'
                : 'Phản hồi không hợp lệ từ Cinema Core; đang kiểm tra lại mã lệnh gốc.',
          httpStatus: (res.status === 400 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404 ||
          res.status === 409 ||
          res.status === 410 ||
          res.status === 503
            ? res.status
            : 503) as 400 | 401 | 403 | 404 | 409 | 410 | 503,
          retryable: res.status === 503,
          nextAction: res.status === 401 ? 'SIGN_IN' : res.status === 503 ? 'RETRY_LATER' : 'NONE',
          operationRef: {
            operationType: 'CREATE_ORDER',
            operationId: payload.operationId,
            href: `/api/v1/booking/operations/CREATE_ORDER/${payload.operationId}`,
          },
          serverTime: new Date().toISOString(),
        };
        setLastApiErrorForScope(reqScopeKey, fallbackErr);
        setAlertMessageForScope(reqScopeKey, fallbackErr.message);
        if (res.status !== 401 && res.status !== 403) {
          await handlePollPendingOperation(payload.operationId);
        }
        return;
      }

      setLastApiErrorForScope(reqScopeKey, apiErr.data);
      setAlertMessageForScope(reqScopeKey, apiErr.data.message);

      // Non-definitive authorization / availability denials (401/403/503) or POLL_OPERATION:
      // NEVER clear unresolvedCreateCommand as REJECTED across auth or availability denials.
      if (
        res.status === 401 ||
        res.status === 403 ||
        res.status === 503 ||
        apiErr.data.retryable ||
        apiErr.data.nextAction === 'POLL_OPERATION'
      ) {
        if (apiErr.data.nextAction === 'POLL_OPERATION') {
          await handlePollPendingOperation(payload.operationId);
        }
        return;
      }

      // Contract-terminal domain rejection from Core (400/404/409/410) -> resolve cleanly & update draft/quote state
      const rejectedState = resolveCreateCommandDefinitive(submittedState, { kind: 'REJECTED' });
      setSessionState(rejectedState);
      saveBookingSessionState(rejectedState);

      if (
        apiErr.data.code === 'QUOTE_STALE' ||
        apiErr.data.code === 'QUOTE_EXPIRED' ||
        apiErr.data.code === 'QUOTE_CONSUMED'
      ) {
        setQuoteEntry(null);
        setReconfirmEntry(null);
        await fetchSnapshot();
      } else if (apiErr.data.code === 'SEATS_UNAVAILABLE') {
        setQuoteEntry(null);
        await fetchSnapshot();
      } else if (apiErr.data.code === 'ACTIVE_HOLD_EXISTS') {
        await fetchActiveHold();
      } else {
        setReconfirmEntry({ scopeKey: reqScopeKey, required: true });
      }
    } catch {
      if (!isCurrentSubmit()) return;
      setAlertMessageForScope(
        reqScopeKey,
        'Mất phản hồi từ máy chủ sau khi gửi lệnh. Đang tra cứu lại kết quả thao tác gốc…'
      );
      await handlePollPendingOperation(payload.operationId);
    } finally {
      if (activeScopeKeyRef.current === reqScopeKey && submitSeq === opSubmitSeqRef.current) {
        setCreatingScopeKey(null);
      }
    }
  };

  const handleRetryUnresolvedSameOperation = async () => {
    const unresolved = effectiveSessionState.unresolvedCreateCommand;
    if (!unresolved) return;
    const reqScopeKey = scopeKey;
    const reqOpId = unresolved.operationId;
    setCreatingScopeKey(reqScopeKey);
    setAlertMessageForScope(reqScopeKey, null);
    setLastApiErrorForScope(reqScopeKey, null);
    // Contract rule: ALWAYS lookup original operation before retrying with exact same operationId/confirmationId
    const opRes = await fetch(
      `/api/booking/v1/operations/CREATE_ORDER/${encodeURIComponent(reqOpId)}`,
      { cache: 'no-store' }
    ).catch(() => null);
    if (activeScopeKeyRef.current !== reqScopeKey) {
      return;
    }
    if (!opRes) {
      setCreatingScopeKey(null);
      setAlertMessageForScope(reqScopeKey, 'Không thể tra cứu trạng thái thao tác gốc trước khi thử lại.');
      return;
    }
    if (opRes.status !== 404) {
      setCreatingScopeKey(null);
      await handlePollPendingOperation(reqOpId);
      return;
    }
    await submitCreateOrderPayload(effectiveSessionState, {
      operationId: unresolved.operationId,
      confirmationId: unresolved.confirmationId,
      quoteId: unresolved.canonicalPayload.quoteId,
      quoteVersion: unresolved.canonicalPayload.quoteVersion,
      admissionPolicyVersion: unresolved.canonicalPayload.admissionPolicyVersion,
    });
  };

  const handleConfirmCreateOrder = async () => {
    if (isCreateCommandUnresolved(effectiveSessionState.unresolvedCreateCommand)) {
      await handlePollPendingOperation(effectiveSessionState.unresolvedCreateCommand!.operationId);
      return;
    }
    if (!quote || !admissionAckChecked) return;
    const reqScopeKey = scopeKey;
    setCreatingScopeKey(reqScopeKey);
    setAlertMessageForScope(reqScopeKey, null);
    setLastApiErrorForScope(reqScopeKey, null);

    const attempt = needsReconfirmOnActiveQuote
      ? rotateConfirmationForActiveQuote(effectiveSessionState, quote, {
          admissionPolicyVersion: quote.admissionPolicy.version,
          seatIds: quote.seatIds,
        })
      : beginCreateOrderAttempt(effectiveSessionState, quote, {
          admissionPolicyVersion: quote.admissionPolicy.version,
          seatIds: quote.seatIds,
        });

    if (attempt.blockedByUnresolved) {
      setCreatingScopeKey(null);
      await handlePollPendingOperation(attempt.operationId);
      return;
    }

    await submitCreateOrderPayload(attempt.nextState, {
      operationId: attempt.operationId,
      confirmationId: attempt.confirmationId,
      quoteId: quote.quoteId,
      quoteVersion: quote.quoteVersion,
      admissionPolicyVersion: quote.admissionPolicy.version,
    });
  };

  if (loadError && !coreSnapshot) {
    return (
      <div className={coreStyles.panelRoot}>
        <div className={coreStyles.noticeBanner} role="alert">
          <span>{loadError}</span>
          <button type="button" className={coreStyles.secondaryBtn} onClick={() => void fetchSnapshot()}>
            Tải lại sơ đồ
          </button>
        </div>
      </div>
    );
  }

  if (!coreSnapshot) {
    return (
      <div className={coreStyles.panelRoot}>
        <p role="status">Đang tải dữ liệu suất chiếu trực tiếp từ Cinema Core…</p>
      </div>
    );
  }

  return (
    <div className={coreStyles.panelRoot} data-testid="core-booking-panel">
      {/* Header card with Core showtime & admission info */}
      <section className={coreStyles.card}>
        <div className={coreStyles.cardHeader}>
          <div>
            <div className={coreStyles.kicker}>CINEMA CORE US1 · ĐƠN CHỈ CÓ VÉ</div>
            <h1 className={coreStyles.heading}>
              {coreSnapshot.cinemaName} — {coreSnapshot.auditoriumName}
            </h1>
          </div>
          <button
            type="button"
            className={coreStyles.secondaryBtn}
            onClick={() => {
              void fetchSnapshot();
              void refreshAuth();
            }}
          >
            <RefreshCw size={14} style={{ marginRight: 6 }} aria-hidden="true" />
            Làm mới sơ đồ
          </button>
        </div>

        <div className={coreStyles.metaGrid}>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.metaLabel}>Suất chiếu</span>
            <span className={coreStyles.metaValue}>{coreSnapshot.showtimeId}</span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.metaLabel}>Phân loại & Điều kiện vào rạp</span>
            <span className={coreStyles.metaValue}>{coreSnapshot.admissionPolicy.ageRating}</span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.metaLabel}>Thời hạn giữ ghế gốc</span>
            <span className={coreStyles.metaValue}>{HOLD_TTL_SECONDS} giây (5 phút)</span>
          </div>
          <div className={coreStyles.metaItem}>
            <span className={coreStyles.metaLabel}>Ghế trống</span>
            <span className={coreStyles.metaValue}>
              {coreSnapshot.availableSeats} / {coreSnapshot.totalSeats}
            </span>
          </div>
        </div>

        <div className={coreStyles.infoBanner}>
          <div>{coreSnapshot.admissionPolicy.childCurfewNotice}</div>
          <div>{coreSnapshot.admissionPolicy.idRequirementNotice}</div>
        </div>
      </section>

      {activeHoldOrder && (
        <div className={coreStyles.noticeBanner} role="status">
          <span>
            Bạn đang có một lượt giữ ghế hiệu lực ({activeHoldOrder.orderId}). Mỗi tài khoản chỉ giữ 1 lượt tại một thời điểm.
          </span>
          <Link
            href={`/booking/orders/${encodeURIComponent(activeHoldOrder.orderId)}`}
            className={coreStyles.primaryBtn}
          >
            Mở đơn chờ mua
          </Link>
        </div>
      )}

      {showtimeStopped && (
        <div className={coreStyles.noticeBanner} role="alert" data-testid="showtime-stopped-banner">
          <span>
            Suất chiếu đã dừng bán hoặc đã quá mốc đóng bán trước giờ chiếu ({coreSnapshot.saleStatus}).
          </span>
          <Link href="/movies" className={coreStyles.secondaryBtn}>
            Chọn phim khác
          </Link>
        </div>
      )}

      {authStatus === 'authenticated' && authSnapshot && !authSnapshot.user.emailVerified && (
        <div className={coreStyles.noticeBanner} role="alert">
          <span>
            <AlertTriangle size={15} style={{ display: 'inline', marginRight: 6 }} aria-hidden="true" />
            Tài khoản chưa xác minh email (BR-02). Vui lòng xác minh trước khi lập đơn giữ vé.
          </span>
          <Link
            href={`/auth/verify-email?returnTo=${encodeURIComponent(seatReturnUrl)}`}
            className={coreStyles.primaryBtn}
          >
            Xác minh email
          </Link>
        </div>
      )}

      {isCreateCommandUnresolved(effectiveSessionState.unresolvedCreateCommand) && (
        <div className={coreStyles.noticeBanner} role="status" data-testid="unresolved-create-banner">
          <span>
            Lệnh giữ chỗ <code>{effectiveSessionState.unresolvedCreateCommand!.operationId}</code> đang chờ đối soát kết quả từ Cinema Core.
          </span>
          <div className={coreStyles.actionsRow}>
            <button
              type="button"
              className={coreStyles.secondaryBtn}
              disabled={isCreating}
              onClick={() =>
                void handlePollPendingOperation(effectiveSessionState.unresolvedCreateCommand!.operationId)
              }
            >
              Tra cứu kết quả lệnh gốc
            </button>
            {effectiveSessionState.unresolvedCreateCommand!.lifecycle === 'RETRYABLE_SAME_OP' && (
              <button
                type="button"
                className={coreStyles.primaryBtn}
                disabled={isCreating}
                onClick={() => void handleRetryUnresolvedSameOperation()}
              >
                Thử lại bằng đúng mã lệnh gốc
              </button>
            )}
          </div>
        </div>
      )}

      {alertMessage && (
        <div className={coreStyles.noticeBanner} role="alert" data-testid="core-booking-alert">
          <span>{alertMessage}</span>
          <div className={coreStyles.actionsRow}>
            {effectiveSessionState.pendingOperationId && (
              <button
                type="button"
                className={coreStyles.secondaryBtn}
                onClick={() => void handlePollPendingOperation(effectiveSessionState.pendingOperationId!)}
              >
                Tra cứu kết quả lệnh
              </button>
            )}
            {lastApiError?.nextAction === 'SIGN_IN' && (
              <Link href={`/auth/login?next=${encodeURIComponent(seatReturnUrl)}`} className={coreStyles.primaryBtn}>
                Đăng nhập lại
              </Link>
            )}
          </div>
        </div>
      )}

      {/* Seat Map & Legend */}
      <section className={styles.seatMapSection} aria-label="Sơ đồ ghế Cinema Core">
        <SeatGrid
          seats={seats}
          selectedSeatIds={effectiveSessionState.selectedSeatIds}
          onToggleSeat={handleToggleSeat}
        />
        <SeatLegend />
      </section>

      {/* Ticket Summary & Quote Confirmation */}
      <section className={coreStyles.card} aria-label="Tóm tắt và xác nhận đơn vé">
        <div className={coreStyles.cardHeader}>
          <div>
            <div className={coreStyles.kicker}>GHẾ ĐÃ CHỌN ({effectiveSessionState.selectedSeatIds.length}/{MAX_SEATS_PER_BOOKING})</div>
            <div className={coreStyles.metaValue}>
              {selectedSummary.units.length === 0
                ? 'Chưa chọn ghế'
                : selectedSummary.units
                    .map((u) =>
                      u.kind === 'SWEETBOX_PAIR'
                        ? `Cặp ${u.seatIds.join('+')} (${formatCurrency(Number(u.displayPriceVnd))})`
                        : `${u.seatIds[0]} (${formatCurrency(Number(u.displayPriceVnd))})`
                    )
                    .join(' · ')}
            </div>
          </div>
          <div className={coreStyles.totalPayable}>
            {formatCurrency(quote ? Number(quote.totalPayableVnd) : selectedSummary.totalVnd)}
          </div>
        </div>

        {!quote ? (
          <div className={coreStyles.actionsRow}>
            {!isAuthenticated ? (
              <button
                type="button"
                className={coreStyles.primaryBtn}
                disabled={showtimeStopped || effectiveSessionState.selectedSeatIds.length === 0}
                onClick={() => {
                  saveAnonA02SeatDraft(showtimeId, effectiveSessionState.selectedSeatIds);
                  router.push(`/auth/login?next=${encodeURIComponent(seatReturnUrl)}`);
                }}
              >
                Đăng nhập để giữ ghế
              </button>
            ) : (
              <button
                type="button"
                className={coreStyles.primaryBtn}
                disabled={
                  showtimeStopped ||
                  isQuoting ||
                  isCreating ||
                  isCreateCommandUnresolved(effectiveSessionState.unresolvedCreateCommand) ||
                  effectiveSessionState.selectedSeatIds.length === 0 ||
                  !authSnapshot?.user.emailVerified
                }
                onClick={() => void handleRequestQuote()}
              >
                {isQuoting ? 'Đang tính báo giá…' : 'Tính báo giá giữ vé'}
              </button>
            )}
          </div>
        ) : (
          <div className={coreStyles.card} data-testid="core-quote-card">
            <div className={coreStyles.cardHeader}>
              <span className={coreStyles.kicker}>BÁO GIÁ CHÍNH THỨC · {quote.quoteId}</span>
              <span className={coreStyles.statusBadge}>
                <Clock size={12} style={{ marginRight: 5 }} aria-hidden="true" />
                Hiệu lực tới {new Date(quote.expiresAt).toLocaleTimeString('vi-VN')}
              </span>
            </div>

            <ul className={coreStyles.lineList}>
              {quote.lines.map((line) => (
                <li key={line.lineId} className={coreStyles.lineRow}>
                  <span>
                    {line.label} ({line.seatIds.join('+')})
                  </span>
                  <strong>{formatCurrency(Number(line.finalAmountVnd))}</strong>
                </li>
              ))}
            </ul>

            <div className={coreStyles.totalRow}>
              <span>Tổng thanh toán</span>
              <span className={coreStyles.totalPayable}>{formatCurrency(Number(quote.totalPayableVnd))}</span>
            </div>

            <label className={coreStyles.checkboxLabel}>
              <input
                type="checkbox"
                checked={admissionAckChecked}
                onChange={(e) =>
                  setAdmissionAckEntry({ scopeKey, checked: e.target.checked })
                }
              />
              <span>{quote.admissionPolicy.acknowledgmentRequiredText}</span>
            </label>

            <div className={coreStyles.actionsRow}>
              <button
                type="button"
                className={coreStyles.primaryBtn}
                disabled={
                  !admissionAckChecked ||
                  isCreating ||
                  showtimeStopped ||
                  isCreateCommandUnresolved(effectiveSessionState.unresolvedCreateCommand)
                }
                onClick={() => void handleConfirmCreateOrder()}
              >
                <Check size={16} style={{ marginRight: 6 }} aria-hidden="true" />
                {isCreating ? 'Đang khóa ghế và tạo đơn…' : 'Xác nhận đặt đơn chờ mua'}
              </button>
              <button
                type="button"
                className={coreStyles.secondaryBtn}
                disabled={isCreating}
                onClick={() => {
                  setQuoteEntry(null);
                  setAdmissionAckEntry(null);
                }}
              >
                <ShieldAlert size={14} style={{ marginRight: 6 }} aria-hidden="true" />
                Chọn lại ghế
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
