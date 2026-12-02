'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { PublicShowtimeSnippet } from '@platform/contracts';
import {
  buildSeatBoundaryHref,
  verifyShowtimeSelection,
} from '../model/selection-client.ts';
import type { SignalPersonalizationSnapshot } from '../model/personalization-context.ts';
import styles from '../styles/discovery-panels.module.css';

interface ShowtimeSelectionActionProps {
  movieId: string;
  showtime: PublicShowtimeSnippet;
  compact?: boolean;
  personalization?: SignalPersonalizationSnapshot | null;
}

function formatPriceVnd(price: number | null, confirmed: boolean): string {
  if (!confirmed || price === null) return 'Chưa công bố giá vé';
  return `${price.toLocaleString('vi-VN')} đ`;
}

export function ShowtimeSelectionAction({
  movieId,
  showtime,
  compact = false,
  personalization,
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
      : showtime.availabilityState === 'SOLD_OUT' || showtime.availableSeatsCount === 0
        ? 'Hết vé'
        : showtime.availableSeatsCount === null
          ? 'Kiểm tra khi chọn suất'
          : `Còn ${showtime.availableSeatsCount} ghế trống`;

  const seatHref = buildSeatBoundaryHref({
    movieId,
    cinemaId: showtime.cinemaId,
    showtimeId: showtime.showtimeId,
    expectedBasePriceVnd: showtime.basePriceVnd,
    seenOfferRevision: showtime.offerRevision,
  });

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
      const outcome = await verifyShowtimeSelection({
        movieId,
        cinemaId: showtime.cinemaId,
        showtimeId: showtime.showtimeId,
        expectedBasePriceVnd: showtime.basePriceVnd,
        seenOfferRevision: showtime.offerRevision,
        seatHref,
        personalization,
        format: showtime.format,
      });

      if (!outcome.ok) {
        setErrorMsg(outcome.message);
        return;
      }

      router.push(outcome.href);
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
