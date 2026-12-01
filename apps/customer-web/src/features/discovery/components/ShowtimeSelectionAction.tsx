'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { PublicShowtimeSnippet, SelectionResult } from '@platform/contracts';
import styles from '../styles/discovery-panels.module.css';

interface ShowtimeSelectionActionProps {
  movieId: string;
  showtime: PublicShowtimeSnippet;
  compact?: boolean;
}

function formatPriceVnd(price: number | null, confirmed: boolean): string {
  if (!confirmed || price === null) return 'Chưa công bố giá vé';
  return `${price.toLocaleString('vi-VN')} đ`;
}

export function ShowtimeSelectionAction({
  movieId,
  showtime,
  compact = false,
}: ShowtimeSelectionActionProps) {
  const router = useRouter();
  const [checking, setChecking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isStopped =
    showtime.salesState !== 'OPEN' ||
    showtime.availabilityState === 'SALES_STOPPED' ||
    showtime.availabilityState === 'SOLD_OUT' ||
    !showtime.priceConfirmed ||
    showtime.basePriceVnd === null;

  const availabilityLabel =
    showtime.salesState !== 'OPEN' || showtime.availabilityState === 'SALES_STOPPED'
      ? 'Ngừng nhận đặt'
      : showtime.availabilityState === 'SOLD_OUT'
        ? 'Hết vé'
        : `Còn ${showtime.availableSeatsCount ?? 0} ghế trống`;

  const seatHref = `/showtimes/${encodeURIComponent(showtime.showtimeId)}/seats?movieId=${encodeURIComponent(movieId)}&cinemaId=${encodeURIComponent(showtime.cinemaId)}`;

  async function handleSelectShowtime(e: React.MouseEvent<HTMLAnchorElement>) {
    if (isStopped) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (checking) return;
    setChecking(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/discovery/selection', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          movieId,
          cinemaId: showtime.cinemaId,
          showtimeId: showtime.showtimeId,
          expectedBasePriceVnd: showtime.basePriceVnd ?? undefined,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: SelectionResult;
        error?: { message?: string; details?: SelectionResult };
      } | null;

      if (!res.ok || !json?.success || !json.data?.eligibleForBooking) {
        setErrorMsg(
          json?.error?.details?.nextStep?.message ??
            json?.error?.message ??
            'Suất chiếu vừa thay đổi trạng thái hoặc không còn mở đặt.',
        );
        return;
      }

      router.push(seatHref);
    } catch {
      setErrorMsg('Không thể xác minh suất chiếu ngay lúc này. Vui lòng thử lại.');
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className={styles.showtimeActionWrap}>
      {isStopped ? (
        <span
          aria-disabled="true"
          className={compact ? styles.showtimeSlotStoppedCompact : styles.showtimeSlotStopped}
        >
          <span className={styles.showtimeSlotHeader}>
            {showtime.localTime} · {showtime.format}
          </span>
          <span className={styles.showtimeSlotFormat}>
            {availabilityLabel} · {formatPriceVnd(showtime.basePriceVnd, showtime.priceConfirmed)}
          </span>
        </span>
      ) : (
        <Link
          href={seatHref}
          onClick={handleSelectShowtime}
          aria-busy={checking}
          data-testid={`showtime-cta-${showtime.showtimeId}`}
          className={compact ? styles.showtimeSlotLinkCompact : styles.showtimeSlotLink}
        >
          <span className={styles.showtimeSlotHeader}>
            <span>{showtime.localTime}</span>
            <span className={styles.showtimeSlotFormat}>
              {showtime.format}
            </span>
          </span>
          <span className={styles.showtimeSlotAvail}>
            {checking ? 'Đang xác minh suất chiếu...' : availabilityLabel}
          </span>
          <span className={styles.showtimeSlotPrice}>
            {formatPriceVnd(showtime.basePriceVnd, showtime.priceConfirmed)}
          </span>
        </Link>
      )}
      {errorMsg && (
        <p role="alert" className={styles.showtimeSlotError}>
          {errorMsg}
        </p>
      )}
    </div>
  );
}
