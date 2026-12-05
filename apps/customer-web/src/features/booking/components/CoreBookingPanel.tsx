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
  const subjectUserId = authStatus === 'authenticated' ? authSnapshot?.user.id ?? null : null;
  const sessionId = authStatus === 'authenticated' ? authSnapshot?.session.id ?? null : null;

  const [coreSnapshot, setCoreSnapshot] = useState<BookingSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [alertMessage, setAlertMessage] = useState<string | null>(null);
  const [lastApiError, setLastApiError] = useState<BookingApiError | null>(null);
  const [activeHoldOrder, setActiveHoldOrder] = useState<OrderView | null>(null);

  const [sessionState, setSessionState] = useState<BookingCoreSessionState>(() =>
    createEmptyBookingSessionState({ subjectUserId: null, sessionId: null, showtimeId })
  );
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [admissionAckChecked, setAdmissionAckChecked] = useState<boolean>(false);
  const [isQuoting, setIsQuoting] = useState<boolean>(false);
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [needsReconfirmOnActiveQuote, setNeedsReconfirmOnActiveQuote] = useState<boolean>(false);
  const didRestoreRef = useRef<string>('');
  const snapshotReqSeqRef = useRef<number>(0);

  const seatReturnUrl = useMemo(() => {
    const base = movieId
      ? `/booking/${encodeURIComponent(movieId)}/seats`
      : `/showtimes/${encodeURIComponent(showtimeId)}/seats`;
    return `${base}?showtimeId=${encodeURIComponent(showtimeId)}`;
  }, [movieId, showtimeId]);

  const fetchSnapshot = useCallback(async () => {
    const seq = ++snapshotReqSeqRef.current;
    try {
      const res = await fetch(`/api/booking/v1/showtimes/${encodeURIComponent(showtimeId)}/snapshot`, {
        cache: 'no-store',
      });
      const data = await res.json();
      if (seq !== snapshotReqSeqRef.current) return;
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        setLoadError(apiErr.success ? apiErr.data.message : 'Không thể tải sơ đồ ghế từ Cinema Core.');
        return;
      }
      const parsed = BookingSnapshotSchema.parse(data);
      setCoreSnapshot(parsed);
      setLoadError(null);
    } catch {
      if (seq !== snapshotReqSeqRef.current) return;
      setLoadError('Mất kết nối tới máy chủ Cinema Core.');
    }
  }, [showtimeId]);

  const fetchActiveHold = useCallback(async () => {
    if (authStatus !== 'authenticated' || !subjectUserId || !sessionId) {
      setActiveHoldOrder(null);
      return;
    }
    try {
      const res = await fetch('/api/booking/v1/me/active-hold', { cache: 'no-store' });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          setActiveHoldOrder(null);
        }
        return;
      }
      const parsed = ActiveHoldLookupResponseSchema.safeParse(await res.json());
      if (parsed.success) {
        setActiveHoldOrder(parsed.data.order);
      }
    } catch {
      // Non-fatal check
    }
  }, [authStatus, subjectUserId, sessionId]);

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
      try {
        const opRes = await fetch(
          `/api/booking/v1/operations/CREATE_ORDER/${encodeURIComponent(operationId)}`,
          { cache: 'no-store' }
        );
        const opJson = await opRes.json();
        if (!opRes.ok) {
          const err = BookingApiErrorSchema.safeParse(opJson);
          if (opRes.status === 404) {
            // Prior CREATE response lost or rollback occurred before recording operation -> keep exact original IDs for safe same-ID retry
            setSessionState((prev) => {
              const updated = markCreateCommandUnresolved(prev, 'RETRYABLE_SAME_OP', {
                lookupNotFoundCount: (prev.unresolvedCreateCommand?.lookupNotFoundCount ?? 0) + 1,
                lastErrorMessage:
                  'Chưa tìm thấy kết quả lệnh trên Cinema Core. Giữ nguyên mã lệnh gốc để kiểm tra lại hoặc gửi lại an toàn.',
              });
              saveBookingSessionState(updated);
              return updated;
            });
            setAlertMessage(
              'Chưa tìm thấy kết quả lệnh trước đó trên Cinema Core. Bạn có thể kiểm tra lại hoặc thử lại bằng đúng mã lệnh gốc.'
            );
            return;
          }
          setAlertMessage(err.success ? err.data.message : 'Chưa tìm thấy kết quả lệnh trước đó.');
          return;
        }
        const op = OperationViewSchema.parse(opJson);
        if (op.state === 'SUCCEEDED' && op.orderId) {
          setSessionState((prev) => {
            const resolved = resolveCreateCommandDefinitive(prev, {
              kind: 'SUCCEEDED',
              orderId: op.orderId!,
            });
            saveBookingSessionState(resolved);
            return resolved;
          });
          recordPendingCreateOperationRef('CREATE_ORDER', operationId, op.orderId, {
            subjectUserId,
            sessionId,
            showtimeId,
            orderId: op.orderId,
          });
          router.push(`/booking/orders/${encodeURIComponent(op.orderId)}`);
          return;
        }
        if (op.state === 'REJECTED') {
          setSessionState((prev) => {
            const resolved = resolveCreateCommandDefinitive(prev, { kind: 'REJECTED' });
            saveBookingSessionState(resolved);
            return resolved;
          });
          setAlertMessage(op.errorMessage ?? `Lệnh trước đó đã bị từ chối (${op.errorCode}).`);
          setNeedsReconfirmOnActiveQuote(true);
          await fetchSnapshot();
          return;
        }
        setSessionState((prev) => {
          const updated = markCreateCommandUnresolved(prev, 'PROCESSING', {
            lastErrorMessage: 'Thao tác đang được Cinema Core hoàn tất.',
          });
          saveBookingSessionState(updated);
          return updated;
        });
        setAlertMessage('Thao tác đang được Cinema Core hoàn tất, vui lòng kiểm tra lại sau giây lát.');
      } catch {
        setAlertMessage('Không thể tra cứu trạng thái thao tác lúc này. Giữ nguyên mã lệnh gốc.');
      }
    },
    [fetchSnapshot, router, sessionId, showtimeId, subjectUserId]
  );

  // Sync subject/session draft scope, restore A-02 handoff, and auto-poll unresolved commands across reloads
  useEffect(() => {
    if (authStatus === 'loading') return;
    const scopeKey = `${subjectUserId ?? 'anon'}:${sessionId ?? 'anon'}:${showtimeId}`;
    if (didRestoreRef.current === scopeKey) return;
    didRestoreRef.current = scopeKey;

    const loaded = loadBookingSessionState({ subjectUserId, sessionId, showtimeId });
    let next = loaded;
    if (subjectUserId) {
      const handoffSeats = consumeAnonA02SeatDraft(showtimeId);
      if (handoffSeats && handoffSeats.length > 0) {
        next = applySeatDraftChange(next, handoffSeats);
        saveBookingSessionState(next);
      }
    }
    setSessionState(next);
    setQuote(null);
    setAdmissionAckChecked(false);
    setNeedsReconfirmOnActiveQuote(false);
    setLastApiError(null);
    setAlertMessage(null);

    if (authStatus === 'authenticated' && isCreateCommandUnresolved(next.unresolvedCreateCommand)) {
      void handlePollPendingOperation(next.unresolvedCreateCommand!.operationId);
    } else if (authStatus === 'authenticated' && subjectUserId && sessionId) {
      const lastOp = readLastBookingOperationRef({ subjectUserId, sessionId, showtimeId });
      if (lastOp?.operationType === 'CREATE_ORDER' && !lastOp.orderId) {
        void handlePollPendingOperation(lastOp.operationId);
      }
    }
  }, [authStatus, subjectUserId, sessionId, showtimeId, handlePollPendingOperation]);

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
    if (!coreSnapshot || sessionState.selectedSeatIds.length === 0) return;
    const validAvailable = sessionState.selectedSeatIds.filter((id) => {
      const seat = seatsMap[id];
      return seat && seat.status === 'available';
    });
    if (validAvailable.length !== sessionState.selectedSeatIds.length) {
      const updated = applySeatDraftChange(sessionState, validAvailable);
      setSessionState(updated);
      saveBookingSessionState(updated);
      setQuote(null);
      setAlertMessage(
        'Một số ghế bạn đã chọn vừa có người giữ hoặc đã đổi trạng thái. Sơ đồ đã được làm mới từ Cinema Core.'
      );
    }
  }, [coreSnapshot, seatsMap, sessionState]);

  const showtimeStopped = useMemo(() => {
    if (!coreSnapshot) return false;
    return (
      coreSnapshot.saleStatus !== 'ACTIVE' ||
      Date.parse(coreSnapshot.serverTime) >= Date.parse(coreSnapshot.saleCutoffAtUtc)
    );
  }, [coreSnapshot]);

  const selectedSummary = useMemo(
    () => computeSelectedPricingSummary(sessionState.selectedSeatIds, unitsBySeatId),
    [sessionState.selectedSeatIds, unitsBySeatId]
  );

  const handleToggleSeat = (seatId: string) => {
    if (showtimeStopped || !coreSnapshot) return;
    const res = toggleSeat(seatId, sessionState.selectedSeatIds, seatsMap, MAX_SEATS_PER_BOOKING);
    if (res.error) {
      setAlertMessage(res.error);
      return;
    }
    setAlertMessage(null);
    setLastApiError(null);
    const updated = applySeatDraftChange(sessionState, res.selectedIds);
    setSessionState(updated);
    saveBookingSessionState(updated);
    setQuote(null);
    setAdmissionAckChecked(false);
    setNeedsReconfirmOnActiveQuote(false);
  };

  const handleRequestQuote = async () => {
    if (isCreateCommandUnresolved(sessionState.unresolvedCreateCommand)) {
      const unresolved = sessionState.unresolvedCreateCommand!;
      setAlertMessage(
        `Đang có lệnh ${unresolved.operationId} chưa rõ kết quả. Vui lòng hoàn tất tra cứu lệnh trước khi lập báo giá mới.`
      );
      await handlePollPendingOperation(unresolved.operationId);
      return;
    }
    if (sessionState.selectedSeatIds.length === 0) {
      setAlertMessage('Vui lòng chọn ít nhất 1 ghế trước khi tính báo giá.');
      return;
    }
    if (authStatus !== 'authenticated') {
      saveAnonA02SeatDraft(showtimeId, sessionState.selectedSeatIds);
      router.push(`/auth/login?next=${encodeURIComponent(seatReturnUrl)}`);
      return;
    }
    if (!authSnapshot?.user.emailVerified) {
      setAlertMessage('Tài khoản cần xác minh email (BR-02) trước khi giữ vé.');
      return;
    }

    setIsQuoting(true);
    setAlertMessage(null);
    setLastApiError(null);
    try {
      const res = await fetch(
        `/api/booking/v1/showtimes/${encodeURIComponent(showtimeId)}/quotes`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seatIds: sessionState.selectedSeatIds, combos: [] }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        const apiErr = BookingApiErrorSchema.safeParse(data);
        if (apiErr.success) {
          setLastApiError(apiErr.data);
          setAlertMessage(apiErr.data.message);
          if (apiErr.data.nextAction === 'REFRESH_SNAPSHOT') {
            await fetchSnapshot();
          }
        } else {
          setAlertMessage('Không thể tính báo giá từ Cinema Core.');
        }
        return;
      }
      const parsedQuote = QuoteViewSchema.parse(data);
      setQuote(parsedQuote);
      setAdmissionAckChecked(false);
      setNeedsReconfirmOnActiveQuote(false);
    } catch {
      setAlertMessage('Mất kết nối khi lấy báo giá từ Cinema Core.');
    } finally {
      setIsQuoting(false);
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
    const submittedState = markCreateCommandUnresolved(nextState, 'UNRESOLVED', {
      lastErrorMessage: null,
    });
    setSessionState(submittedState);
    saveBookingSessionState(submittedState);
    recordPendingCreateOperationRef('CREATE_ORDER', payload.operationId, null, {
      subjectUserId,
      sessionId,
      showtimeId,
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

      const body = await res.json();
      if (res.status === 201) {
        const createdOrder = OrderViewSchema.parse(body);
        const completedState = resolveCreateCommandDefinitive(submittedState, {
          kind: 'SUCCEEDED',
          orderId: createdOrder.orderId,
        });
        setSessionState(completedState);
        saveBookingSessionState(completedState);
        recordPendingCreateOperationRef('CREATE_ORDER', payload.operationId, createdOrder.orderId, {
          subjectUserId,
          sessionId,
          showtimeId,
          orderId: createdOrder.orderId,
        });
        router.push(`/booking/orders/${encodeURIComponent(createdOrder.orderId)}`);
        return;
      }

      if (res.status === 202) {
        await handlePollPendingOperation(payload.operationId);
        return;
      }

      const apiErr = BookingApiErrorSchema.safeParse(body);
      if (apiErr.success) {
        setLastApiError(apiErr.data);
        setAlertMessage(apiErr.data.message);
        if (apiErr.data.retryable || apiErr.data.nextAction === 'POLL_OPERATION') {
          // Ambiguous COMMIT / 503 / PROCESSING: preserve unresolved command & poll original operation
          await handlePollPendingOperation(payload.operationId);
          return;
        }
        // Definitive terminal rejection -> clear unresolved lock and update draft/quote state
        const rejectedState = resolveCreateCommandDefinitive(submittedState, { kind: 'REJECTED' });
        setSessionState(rejectedState);
        saveBookingSessionState(rejectedState);

        if (
          apiErr.data.code === 'QUOTE_STALE' ||
          apiErr.data.code === 'QUOTE_EXPIRED' ||
          apiErr.data.code === 'QUOTE_CONSUMED'
        ) {
          setQuote(null);
          setNeedsReconfirmOnActiveQuote(false);
          await fetchSnapshot();
        } else if (apiErr.data.code === 'SEATS_UNAVAILABLE') {
          setQuote(null);
          await fetchSnapshot();
        } else if (apiErr.data.code === 'ACTIVE_HOLD_EXISTS') {
          await fetchActiveHold();
        } else {
          setNeedsReconfirmOnActiveQuote(true);
        }
      } else {
        setAlertMessage('Phản hồi không hợp lệ từ Cinema Core; đang kiểm tra lại mã lệnh gốc.');
        await handlePollPendingOperation(payload.operationId);
      }
    } catch {
      setAlertMessage(
        'Mất phản hồi từ máy chủ sau khi gửi lệnh. Đang tra cứu lại kết quả thao tác gốc…'
      );
      await handlePollPendingOperation(payload.operationId);
    } finally {
      setIsCreating(false);
    }
  };

  const handleRetryUnresolvedSameOperation = async () => {
    const unresolved = sessionState.unresolvedCreateCommand;
    if (!unresolved) return;
    setIsCreating(true);
    setAlertMessage(null);
    setLastApiError(null);
    // Contract rule: ALWAYS lookup original operation before retrying with exact same operationId/confirmationId
    const opRes = await fetch(
      `/api/booking/v1/operations/CREATE_ORDER/${encodeURIComponent(unresolved.operationId)}`,
      { cache: 'no-store' }
    ).catch(() => null);
    if (!opRes) {
      setIsCreating(false);
      setAlertMessage('Không thể tra cứu trạng thái thao tác gốc trước khi thử lại.');
      return;
    }
    if (opRes.status !== 404) {
      setIsCreating(false);
      await handlePollPendingOperation(unresolved.operationId);
      return;
    }
    await submitCreateOrderPayload(sessionState, {
      operationId: unresolved.operationId,
      confirmationId: unresolved.confirmationId,
      quoteId: unresolved.canonicalPayload.quoteId,
      quoteVersion: unresolved.canonicalPayload.quoteVersion,
      admissionPolicyVersion: unresolved.canonicalPayload.admissionPolicyVersion,
    });
  };

  const handleConfirmCreateOrder = async () => {
    if (isCreateCommandUnresolved(sessionState.unresolvedCreateCommand)) {
      await handlePollPendingOperation(sessionState.unresolvedCreateCommand!.operationId);
      return;
    }
    if (!quote || !admissionAckChecked) return;
    setIsCreating(true);
    setAlertMessage(null);
    setLastApiError(null);

    const attempt = needsReconfirmOnActiveQuote
      ? rotateConfirmationForActiveQuote(sessionState, quote, {
          admissionPolicyVersion: quote.admissionPolicy.version,
          seatIds: quote.seatIds,
        })
      : beginCreateOrderAttempt(sessionState, quote, {
          admissionPolicyVersion: quote.admissionPolicy.version,
          seatIds: quote.seatIds,
        });

    if (attempt.blockedByUnresolved) {
      setIsCreating(false);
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

      {isCreateCommandUnresolved(sessionState.unresolvedCreateCommand) && (
        <div className={coreStyles.noticeBanner} role="status" data-testid="unresolved-create-banner">
          <span>
            Lệnh giữ chỗ <code>{sessionState.unresolvedCreateCommand!.operationId}</code> đang chờ đối soát kết quả từ Cinema Core.
          </span>
          <div className={coreStyles.actionsRow}>
            <button
              type="button"
              className={coreStyles.secondaryBtn}
              disabled={isCreating}
              onClick={() =>
                void handlePollPendingOperation(sessionState.unresolvedCreateCommand!.operationId)
              }
            >
              Tra cứu kết quả lệnh gốc
            </button>
            {sessionState.unresolvedCreateCommand!.lifecycle === 'RETRYABLE_SAME_OP' && (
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
            {sessionState.pendingOperationId && (
              <button
                type="button"
                className={coreStyles.secondaryBtn}
                onClick={() => void handlePollPendingOperation(sessionState.pendingOperationId!)}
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
          selectedSeatIds={sessionState.selectedSeatIds}
          onToggleSeat={handleToggleSeat}
        />
        <SeatLegend />
      </section>

      {/* Ticket Summary & Quote Confirmation */}
      <section className={coreStyles.card} aria-label="Tóm tắt và xác nhận đơn vé">
        <div className={coreStyles.cardHeader}>
          <div>
            <div className={coreStyles.kicker}>GHẾ ĐÃ CHỌN ({sessionState.selectedSeatIds.length}/{MAX_SEATS_PER_BOOKING})</div>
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
            {authStatus !== 'authenticated' ? (
              <button
                type="button"
                className={coreStyles.primaryBtn}
                disabled={showtimeStopped || sessionState.selectedSeatIds.length === 0}
                onClick={() => {
                  saveAnonA02SeatDraft(showtimeId, sessionState.selectedSeatIds);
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
                  isCreateCommandUnresolved(sessionState.unresolvedCreateCommand) ||
                  sessionState.selectedSeatIds.length === 0 ||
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
                onChange={(e) => setAdmissionAckChecked(e.target.checked)}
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
                  isCreateCommandUnresolved(sessionState.unresolvedCreateCommand)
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
                  setQuote(null);
                  setAdmissionAckChecked(false);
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
