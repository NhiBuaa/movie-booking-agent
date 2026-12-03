'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { AlertTriangle, Check, Ticket, X } from 'lucide-react';
import type { SeatMapDto } from '@platform/contracts';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import type { Seat } from '../model/types.ts';
import { DEFAULT_SHOWTIME_FIXTURE } from '../model/booking-fixtures.ts';
import { isSeatUnavailable, toggleSeat, MAX_SEATS_PER_BOOKING } from '../model/booking-logic.ts';
import { SeatGrid } from './SeatGrid.tsx';
import { SeatLegend } from './SeatLegend.tsx';
import { BookingOrderBar } from './BookingOrderBar.tsx';
import { CoreBookingPanel } from './CoreBookingPanel.tsx';
import styles from '../styles/seat-selection-view.module.css';

interface SeatSelectionViewProps {
  initialMovieId?: string;
  initialShowtimeId?: string;
  initialSelectedSeatIds?: string[];
  coreBookingEnabled?: boolean;
}

const DEFAULT_SEAT_IDS = ['H7', 'H8'];
const NO_SEAT_IDS: string[] = [];

type SeatInventory =
  | { key: string; status: 'unavailable' }
  | {
      key: string;
      status: 'ready';
      draftStorageKey: string;
      data: SeatMapDto;
      seats: Seat[];
      selectedSeatIds: string[];
      draftChanged: boolean;
    };

function readSeatDraft(key: string): string[] | undefined {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { seatIds?: unknown } | null;
    if (Array.isArray(parsed?.seatIds)) {
      return [...new Set(parsed.seatIds.filter((id): id is string => typeof id === 'string'))]
        .slice(0, MAX_SEATS_PER_BOOKING);
    }
  } catch {
    // Ignore storage access and invalid saved data.
  }
  return undefined;
}

function restoreAvailableSeats(draft: string[], seats: Seat[]): string[] {
  const availableIds = new Set(seats.filter((seat) => !isSeatUnavailable(seat)).map((seat) => seat.id));
  const draftIds = new Set(draft);
  return draft.filter((id) => {
    if (!availableIds.has(id)) return false;
    const seat = seats.find((candidate) => candidate.id === id);
    if (seat?.type !== 'sweetbox' || !seat.pairId) return true;
    return seats.every((candidate) =>
      candidate.pairId !== seat.pairId || (availableIds.has(candidate.id) && draftIds.has(candidate.id))
    );
  });
}

const LegacySeatSelectionView: React.FC<SeatSelectionViewProps> = ({
  initialMovieId,
  initialShowtimeId,
  initialSelectedSeatIds = DEFAULT_SEAT_IDS,
}) => {
  const { status: authStatus, snapshot, refresh } = useSessionSnapshot();
  const resolvedShowtimeId = initialShowtimeId || DEFAULT_SHOWTIME_FIXTURE.showtimeId;
  const inventoryKey = JSON.stringify([initialMovieId, resolvedShowtimeId]);

  const [inventory, setInventory] = useState<SeatInventory | null>(null);
  const currentInventory = inventory?.key === inventoryKey ? inventory : null;
  const readyInventory = currentInventory?.status === 'ready' ? currentInventory : null;
  const selectedSeatIds = readyInventory?.selectedSeatIds ?? NO_SEAT_IDS;
  const serverMeta = readyInventory?.data;
  const [alertError, setAlertError] = useState<string | null>(null);
  const [verificationRequiredError, setVerificationRequiredError] = useState<string | null>(null);
  const [sessionConfirmationRequested, setSessionConfirmationRequested] = useState(false);
  const didInitialSessionRefreshRef = useRef(false);

  const seats = readyInventory?.seats;
  const seatsMap = useMemo<Record<string, Seat>>(
    () => Object.fromEntries(seats?.map((seat) => [seat.id, seat]) ?? []),
    [seats]
  );

  const dockRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLElement>(null);
  const [isDocked, setIsDocked] = useState<boolean>(false);
  const [barHeight, setBarHeight] = useState<number>(104);

  useEffect(() => {
    if (barRef.current) {
      setBarHeight(barRef.current.offsetHeight);
    }
  }, [selectedSeatIds]);

  useEffect(() => {
    if (!readyInventory) return;
    try {
      window.sessionStorage.setItem(
        readyInventory.draftStorageKey,
        JSON.stringify({ seatIds: readyInventory.selectedSeatIds })
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [readyInventory]);

  // Recheck live showtime inventory from `/api/seats?showtimeId=...` when navigating or returning after verification (`#5`).
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setInventory(null);
    setAlertError(null);
    setVerificationRequiredError(null);

    const syncSeats = async () => {
      try {
        const res = await fetch(
          `/api/seats?showtimeId=${encodeURIComponent(resolvedShowtimeId)}`,
          {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }
        );
        if (!res.ok) throw new Error('Seat map unavailable');
        const payload = (await res.json()) as { data?: SeatMapDto } | null;
        const data = payload?.data;
        if (signal.aborted) return;
        if (
          !data?.showtimeId ||
          !data.movieId ||
          (initialMovieId && data.movieId !== initialMovieId) ||
          !Array.isArray(data.seats)
        ) {
          throw new Error('Seat map does not match the booking');
        }
        const liveSeats: Seat[] = data.seats.map(({ col, ...seat }) => ({ ...seat, number: col }));
        const draftStorageKey = `cinora_seat_draft:${data.movieId}:${data.showtimeId}`;
        const savedDraft = readSeatDraft(draftStorageKey) ??
          (data.showtimeId !== resolvedShowtimeId
            ? readSeatDraft(`cinora_seat_draft:${data.movieId}:${resolvedShowtimeId}`)
            : undefined);
        const availableIds = restoreAvailableSeats(savedDraft ?? initialSelectedSeatIds, liveSeats);
        setInventory({
          key: inventoryKey,
          status: 'ready',
          draftStorageKey,
          data,
          seats: liveSeats,
          selectedSeatIds: availableIds,
          draftChanged: savedDraft !== undefined && savedDraft.length !== availableIds.length,
        });
      } catch {
        if (!signal.aborted) setInventory({ key: inventoryKey, status: 'unavailable' });
      }
    };

    void syncSeats();
    return () => controller.abort();
  }, [initialMovieId, initialSelectedSeatIds, inventoryKey, resolvedShowtimeId]);

  // Refresh session once if currently unverified so return from verification updates gate without refetch loops (`#5`).
  useEffect(() => {
    if (
      !didInitialSessionRefreshRef.current &&
      authStatus === 'authenticated' &&
      snapshot &&
      !snapshot.user.emailVerified
    ) {
      didInitialSessionRefreshRef.current = true;
      void refresh();
    }
  }, [authStatus, snapshot?.user.emailVerified, refresh]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || snapshot?.user.emailVerified !== false) {
      setVerificationRequiredError(null);
    }
  }, [authStatus, snapshot?.user.emailVerified]);

  useEffect(() => {
    const handleCheckDock = () => {
      if (!dockRef.current) return;
      const rect = dockRef.current.getBoundingClientRect();
      const viewportHeight = window.innerHeight;

      const shouldDock = rect.bottom <= viewportHeight + 2;
      setIsDocked(shouldDock);
    };

    window.addEventListener('scroll', handleCheckDock, { passive: true });
    window.addEventListener('resize', handleCheckDock, { passive: true });
    handleCheckDock();

    return () => {
      window.removeEventListener('scroll', handleCheckDock);
      window.removeEventListener('resize', handleCheckDock);
    };
  }, []);

  const movieId = serverMeta?.movieId ?? initialMovieId;
  const showtimeId = serverMeta?.showtimeId ?? resolvedShowtimeId;
  const knownMovie = movieId === DEFAULT_SHOWTIME_FIXTURE.movieId ? DEFAULT_SHOWTIME_FIXTURE : null;
  const movieTitle = serverMeta?.movieTitle ?? knownMovie?.movieTitle ?? 'Chọn ghế';
  const showtimeText = [
    serverMeta?.format,
    serverMeta?.cinemaName,
    serverMeta?.auditoriumName,
    serverMeta?.showTime,
    `Suất ${showtimeId}`,
  ].filter(Boolean).join(' · ');

  const handleToggleSeat = (seatId: string) => {
    if (!readyInventory) return;
    const result = toggleSeat(
      seatId,
      selectedSeatIds,
      seatsMap,
      MAX_SEATS_PER_BOOKING
    );

    if (result.error) {
      setAlertError(result.error);
    } else {
      setAlertError(null);
      setInventory({ ...readyInventory, selectedSeatIds: result.selectedIds, draftChanged: false });
    }
  };

  const handleRemoveSeat = (seatId: string) => {
    handleToggleSeat(seatId);
  };

  const comboParams = new URLSearchParams();
  comboParams.set('showtimeId', showtimeId);
  if (selectedSeatIds.length > 0) {
    comboParams.set('seats', selectedSeatIds.join(','));
  }
  const comboUrl = movieId
    ? `/booking/${encodeURIComponent(movieId)}/combo?${comboParams.toString()}`
    : '';

  const returnParams = new URLSearchParams();
  if (initialMovieId) returnParams.set('showtimeId', resolvedShowtimeId);
  const returnQuery = returnParams.toString();
  const seatReturnPath = initialMovieId
    ? `/booking/${encodeURIComponent(initialMovieId)}/seats`
    : `/showtimes/${encodeURIComponent(resolvedShowtimeId)}/seats`;
  const seatReturnUrl = `${seatReturnPath}${returnQuery ? `?${returnQuery}` : ''}`;

  const isUnverifiedAuthenticated =
    authStatus === 'authenticated' && snapshot !== null && !snapshot.user.emailVerified;

  const canContinue = (authStatus === 'unauthenticated' && !snapshot) ||
    (authStatus === 'authenticated' && snapshot?.user.emailVerified === true);
  const sessionGateMessage = sessionConfirmationRequested && !canContinue && !isUnverifiedAuthenticated
    ? authStatus === 'error'
      ? 'Chưa thể kiểm tra trạng thái đăng nhập. Chọn Xác nhận để thử lại.'
      : authStatus === 'pending_logout'
        ? 'Chưa thể xác nhận đăng xuất. Vui lòng hoàn tất đăng xuất trước khi tiếp tục.'
        : 'Đang kiểm tra trạng thái đăng nhập. Vui lòng chờ.'
    : null;

  const handleBlockedConfirmation = () => {
    setAlertError(null);
    if (isUnverifiedAuthenticated) {
      setVerificationRequiredError(
        'Tài khoản của bạn chưa xác minh địa chỉ email. Hệ thống yêu cầu xác minh email trước khi giữ ghế hoặc thanh toán vé (BR-02).'
      );
      return;
    }

    setSessionConfirmationRequested(true);
    if (authStatus === 'error') void refresh();
  };

  return (
    <div
      className={styles.viewRoot}
      data-node-id="513:340"
      data-name="S08 — Chọn ghế / Chuyến tàu cuối hè"
    >
      {/* 1. Booking Stepper Bar */}
      <section className={styles.stepperSection} aria-label="Tiến trình đặt vé">
        <div className={styles.stepperContainer}>
          {/* Step 1: Done */}
          <div className={styles.stepItem}>
            <div className={`${styles.stepCircle} ${styles.stepCircleDone}`}>
              <Check size={14} strokeWidth={2.5} aria-hidden="true" />
            </div>
            <div className={`${styles.stepLabel} ${styles.stepLabelDone}`}>
              CHỌN SUẤT CHIẾU
            </div>
          </div>

          <div className={`${styles.stepperConnector} ${styles.stepperConnectorDone}`} />

          {/* Step 2: Active */}
          <div className={styles.stepItem}>
            <div className={`${styles.stepCircle} ${styles.stepCircleActive}`}>2</div>
            <div className={`${styles.stepLabel} ${styles.stepLabelActive}`}>
              CHỌN GHẾ
            </div>
          </div>

          <div className={styles.stepperConnector} />

          {/* Step 3: Upcoming */}
          <div className={styles.stepItem}>
            <div className={`${styles.stepCircle} ${styles.stepCircleUpcoming}`}>3</div>
            <div className={`${styles.stepLabel} ${styles.stepLabelUpcoming}`}>
              CHỌN BẮP NƯỚC
            </div>
          </div>

          <div className={styles.stepperConnector} />

          {/* Step 4: Upcoming */}
          <div className={styles.stepItem}>
            <div className={`${styles.stepCircle} ${styles.stepCircleUpcoming}`}>4</div>
            <div className={`${styles.stepLabel} ${styles.stepLabelUpcoming}`}>
              THANH TOÁN & NHẬN VÉ
            </div>
          </div>
        </div>
      </section>

      {/* Main Content Area */}
      <main className={styles.mainContainer}>
        {/* 2. Movie & Showtime Context Card */}
        <section className={styles.movieCard} aria-label="Thông tin phim và suất chiếu">
          <div className={styles.movieCardLeft}>
            {knownMovie && (
              <img
                src={knownMovie.posterUrl}
                alt={movieTitle}
                className={styles.moviePoster}
              />
            )}
            <div className={styles.movieDetails}>
              <h1 className={styles.movieTitle}>{movieTitle}</h1>
              <p className={styles.movieShowtimeInfo}>{showtimeText}</p>
              {knownMovie && (
                <p className={styles.movieMeta}>
                  {knownMovie.durationMinutes} phút · {knownMovie.ageRating}
                </p>
              )}
            </div>
          </div>

          <Link href={`/search?format=IMAX`} className={styles.changeShowtimeBtn}>
            <Ticket size={16} className={styles.btnTicketIcon} aria-hidden="true" />
            <span>ĐỔI SUẤT CHIẾU</span>
          </Link>
        </section>

        {/* Email Verification Required Guidance (A-02 / BR-02) */}
        {isUnverifiedAuthenticated && (
          <div
            className={styles.verificationGateBanner}
            role={verificationRequiredError ? 'alert' : undefined}
            data-testid="booking-verification-gate"
          >
            <div>
              <strong>
                <AlertTriangle
                  size={15}
                  style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }}
                  aria-hidden="true"
                />
                {verificationRequiredError
                  ? 'Cần xác minh email để giữ ghế'
                  : 'Email chưa xác minh — chưa thể giữ ghế'}
              </strong>
              <div>
                {verificationRequiredError ??
                  'Bạn đang đăng nhập nhưng chưa xác minh email. Vui lòng hoàn tất xác minh OTP 6 chữ số để giữ ghế và thanh toán.'}
              </div>
            </div>
            <Link
              href={`/auth/verify-email?returnTo=${encodeURIComponent(seatReturnUrl)}`}
              className={styles.verificationGateCta}
              data-testid="booking-verify-email-link"
              data-sakuga-confirm
            >
              Xác minh email ngay
            </Link>
          </div>
        )}

        {/* Validation Warning Alert Toast */}
        {alertError && (
          <div className={styles.alertToast} role="alert">
            <span>{alertError}</span>
            <button
              type="button"
              className={styles.alertCloseBtn}
              onClick={() => setAlertError(null)}
              aria-label="Đóng thông báo"
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

        {/* 3. Seat Map & Legend Section */}
        <section className={styles.seatMapSection} aria-label="Sơ đồ ghế rạp chiếu phim">
          {currentInventory?.status === 'unavailable' && (
            <p role="alert">Không thể tải sơ đồ ghế cho suất này. Vui lòng tải lại trang hoặc đổi suất.</p>
          )}
          {!currentInventory && <p role="status">Đang tải sơ đồ ghế…</p>}
          {readyInventory && (
            <>
              {readyInventory.draftChanged && (
                <p role="status">
                  Một số ghế trong bản nháp không còn khả dụng. Hệ thống đã cập nhật danh sách.
                </p>
              )}
              {readyInventory.seats.length > 0 ? (
                <>
                  <SeatGrid
                    seats={readyInventory.seats}
                    selectedSeatIds={selectedSeatIds}
                    onToggleSeat={handleToggleSeat}
                  />
                  <SeatLegend />
                </>
              ) : (
                <p role="status">Suất này chưa có ghế để chọn.</p>
              )}
            </>
          )}
        </section>
      </main>

      <div
        ref={dockRef}
        className={styles.orderBarDock}
        style={{ minHeight: `${barHeight}px` }}
      >
        <BookingOrderBar
          ref={barRef}
          selectedSeatIds={selectedSeatIds}
          seatsMap={seatsMap}
          maxSeats={MAX_SEATS_PER_BOOKING}
          onRemoveSeat={handleRemoveSeat}
          checkoutUrl={canContinue ? comboUrl : null}
          onBlockedConfirm={handleBlockedConfirmation}
          sessionFeedback={sessionGateMessage && (
            <div className={styles.alertToast} role="alert">{sessionGateMessage}</div>
          )}
          isDocked={isDocked}
        />
      </div>
    </div>
  );
};

export const SeatSelectionView: React.FC<SeatSelectionViewProps> = (props) => {
  if (props.coreBookingEnabled) {
    return (
      <CoreBookingPanel
        movieId={props.initialMovieId}
        showtimeId={props.initialShowtimeId || DEFAULT_SHOWTIME_FIXTURE.showtimeId}
      />
    );
  }
  return <LegacySeatSelectionView {...props} />;
};
