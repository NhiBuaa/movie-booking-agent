'use client';

import React, { useState, useMemo } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  buildSeatBoundaryHref,
  verifyShowtimeSelection,
} from '../../discovery/model/selection-client.ts';
import panelStyles from '../../discovery/styles/discovery-panels.module.css';
import type { DaySchedule, ShowtimeSlot, CinemaShowtimeGroup } from '../model/types.ts';
import { recordShowtimeSelectionHandoff } from '../../booking/model/booking-session.ts';
import styles from '../styles/showtime-selector.module.css';

interface ShowtimeSelectorProps {
  movieId: string;
  schedule: DaySchedule[];
}

const FORMAT_ORDER = [
  'IMAX Laser',
  'IMAX',
  'Dolby Atmos',
  '4DX',
  'ScreenX',
  '3D',
  '2D',
];

function formatGroupLabel(format: string): string {
  switch (format) {
    case 'IMAX Laser':
      return 'IMAX LASER · CHIẾU MÀN HÌNH LỚN';
    case 'IMAX':
      return 'IMAX · ĐỊNH DẠNG MỞ RỘNG';
    case 'Dolby Atmos':
      return 'DOLBY ATMOS · ÂM THANH ĐA CHIỀU';
    case '4DX':
      return '4DX · HIỆU ỨNG CHUYỂN ĐỘNG';
    case 'ScreenX':
      return 'SCREENX · ĐA GÓC NHÌN 270°';
    case '3D':
      return '3D DIGITAL';
    case '2D':
      return '2D DIGITAL TIÊU CHUẨN';
    default:
      return `${format.toUpperCase()} · ĐỊNH DẠNG CHIẾU`;
  }
}

export const ShowtimeSelector: React.FC<ShowtimeSelectorProps> = ({
  movieId,
  schedule,
}) => {
  const [selectedDate, setSelectedDate] = useState<string>(
    schedule[0]?.date || '04/11'
  );
  const [selectedFormat, setSelectedFormat] = useState<string>('ALL');

  const availableFormats = useMemo(() => {
    const found = new Set<string>();
    for (const day of schedule) {
      for (const cinema of day.cinemas) {
        for (const slot of cinema.slots) {
          if (slot.format) found.add(slot.format);
        }
      }
    }
    const ordered = FORMAT_ORDER.filter((f) => found.has(f));
    const extras = Array.from(found)
      .filter((f) => !FORMAT_ORDER.includes(f))
      .sort();
    return ['ALL', ...ordered, ...extras];
  }, [schedule]);

  // Find schedule for selected date
  const currentDaySchedule = useMemo(() => {
    return schedule.find((d) => d.date === selectedDate) || schedule[0];
  }, [schedule, selectedDate]);

  // Filter cinemas and slots by format
  const filteredCinemas = useMemo(() => {
    if (!currentDaySchedule) return [];

    return currentDaySchedule.cinemas
      .map((cinema) => {
        const matchingSlots = cinema.slots.filter((slot) => {
          if (selectedFormat === 'ALL') return true;
          return slot.format === selectedFormat;
        });

        return {
          ...cinema,
          slots: matchingSlots,
        };
      })
      .filter((cinema) => cinema.slots.length > 0);
  }, [currentDaySchedule, selectedFormat]);

  return (
    <section
      className={styles.selectorSection}
      id="panel-showtimes"
      role="tabpanel"
      aria-labelledby="tab-showtimes"
    >
      {/* Filter Bar: Date and Format Filters */}
      <div className={styles.filterBar}>
        {/* Date Selection */}
        <div className={styles.filterGroup}>
          <span className={styles.filterLabel}>CHỌN NGÀY:</span>
          <div className={styles.chipGroup} role="radiogroup" aria-label="Chọn ngày chiếu">
            {schedule.map((day) => {
              const isActive = day.date === selectedDate;
              return (
                <button
                  key={day.date}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  className={`${styles.chipBtn} ${isActive ? styles.chipBtnActive : ''}`}
                  onClick={() => setSelectedDate(day.date)}
                  data-testid={`date-chip-${day.date}`}
                >
                  <img
                    src="/icons/clock.svg"
                    alt=""
                    style={{
                      width: 13,
                      height: 13,
                      filter: isActive ? 'invert(1)' : 'none',
                    }}
                  />
                  <span>{day.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Format Selection */}
        <div className={styles.filterGroup}>
          <span className={styles.filterLabel}>ĐỊNH DẠNG:</span>
          <div className={styles.chipGroup} role="radiogroup" aria-label="Chọn định dạng phòng chiếu">
            {availableFormats.map((fmt) => {
              const isActive = selectedFormat === fmt;
              const label =
                fmt === 'ALL'
                  ? 'TẤT CẢ'
                  : fmt === '2D'
                  ? '2D DIGITAL'
                  : fmt.toUpperCase();

              return (
                <button
                  key={fmt}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  className={`${styles.chipBtn} ${isActive ? styles.chipBtnActive : ''}`}
                  onClick={() => setSelectedFormat(fmt)}
                  data-testid={`format-chip-${fmt}`}
                >
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Cinema List and Showtimes */}
      <div className={styles.cinemaList}>
        {filteredCinemas.length === 0 ? (
          <div className={styles.emptyState}>
            <p>Không có suất chiếu phù hợp với bộ lọc đã chọn trong ngày này.</p>
          </div>
        ) : (
          filteredCinemas.map((cinema) => {
            const byFormat = new Map<string, ShowtimeSlot[]>();
            for (const s of cinema.slots) {
              const list = byFormat.get(s.format) ?? [];
              list.push(s);
              byFormat.set(s.format, list);
            }
            const orderedFormats = [
              ...FORMAT_ORDER.filter((f) => byFormat.has(f)),
              ...Array.from(byFormat.keys()).filter((f) => !FORMAT_ORDER.includes(f)).sort(),
            ];

            return (
              <div
                key={cinema.cinemaId}
                className={styles.cinemaCard}
                data-testid={`cinema-card-${cinema.cinemaSlug}`}
              >
                {/* Cinema Header */}
                <div className={styles.cinemaHeader}>
                  <div className={styles.cinemaIdentity}>
                    <div className={styles.cinemaTitleRow}>
                      <h2 className={styles.cinemaName}>{cinema.cinemaName}</h2>
                      {cinema.badge && (
                        <span className={styles.cinemaBadge}>{cinema.badge}</span>
                      )}
                    </div>
                    <p className={styles.cinemaAddress}>{cinema.address}</p>
                  </div>

                  <span className={styles.showtimesCount}>
                    {cinema.slots.length} suất chiếu
                  </span>
                </div>

                {/* Cinema Body */}
                <div className={styles.cinemaBody}>
                  {orderedFormats.map((fmt) => {
                    const fmtSlots = byFormat.get(fmt) ?? [];
                    const isImaxLike = fmt.includes('IMAX') || fmt.includes('Dolby');
                    return (
                      <div key={fmt} className={styles.formatGroup}>
                        <div className={styles.formatLabel}>
                          <img
                            src={isImaxLike ? '/icons/bolt.svg' : '/icons/film.svg'}
                            alt=""
                            style={{ width: 14, height: 14 }}
                          />
                          <span>{formatGroupLabel(fmt)}</span>
                        </div>
                        <div className={styles.slotsGrid}>
                          {fmtSlots.map((slot) => (
                            <ShowtimeSlotCard
                              key={slot.id}
                              slot={slot}
                              cinema={cinema}
                              movieId={movieId}
                            />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};

interface ShowtimeSlotCardProps {
  slot: ShowtimeSlot;
  cinema: CinemaShowtimeGroup;
  movieId: string;
}

const ShowtimeSlotCard: React.FC<ShowtimeSlotCardProps> = ({
  slot,
  cinema,
  movieId,
}) => {
  const router = useRouter();
  const [checking, setChecking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isStopped =
    slot.status === 'sold_out' ||
    slot.salesState === 'CLOSED' ||
    slot.salesState === 'CANCELLED' ||
    slot.availabilityState === 'SALES_STOPPED' ||
    slot.priceConfirmed === false;

  const bookingHref = buildSeatBoundaryHref({
    movieId,
    cinemaId: cinema.cinemaId,
    showtimeId: slot.id,
    expectedBasePriceVnd: slot.priceConfirmed === false ? null : slot.price,
    seenOfferRevision: slot.offerRevision,
  });

  if (isStopped) {
    return (
      <span
        aria-disabled="true"
        className={styles.slotCard}
        style={{ opacity: 0.48, cursor: 'not-allowed' }}
        title={`Suất ${slot.time} không còn mở bán trực tuyến`}
        data-testid={`slot-stopped-${slot.time}-${cinema.cinemaSlug}`}
      >
        <span className={styles.slotStatus}>
          {slot.priceConfirmed === false ? 'Chưa công bố giá' : 'Ngừng bán'}
        </span>
        <span className={styles.slotTime}>{slot.time}</span>
        <span className={styles.slotScreen}>{slot.screen}</span>
        <span className={styles.slotPrice}>{slot.priceFormatted}</span>
      </span>
    );
  }

  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (checking) return;
    setChecking(true);
    setErrorMsg(null);
    try {
      const outcome = await verifyShowtimeSelection({
        movieId,
        cinemaId: cinema.cinemaId,
        showtimeId: slot.id,
        expectedBasePriceVnd: slot.price,
        seenOfferRevision: slot.offerRevision,
        seatHref: bookingHref,
        format: slot.format,
      });
      if (!outcome.ok) {
        setErrorMsg(outcome.message);
        return;
      }
      recordShowtimeSelectionHandoff(slot.id);
      router.push(outcome.href);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Link
        href={bookingHref}
        onClick={handleClick}
        aria-busy={checking}
        className={styles.slotCard}
        title={`Đặt vé suất ${slot.time} tại ${cinema.cinemaName} (${slot.screen})`}
        data-testid={`slot-${slot.time}-${cinema.cinemaSlug}`}
      >
        {slot.status === 'almost_full' && (
          <span className={styles.slotStatus}>Sắp hết</span>
        )}
        <span className={styles.slotTime}>{slot.time}</span>
        <span className={styles.slotScreen}>
          {checking ? 'Đang xác minh...' : slot.screen}
        </span>
        <span className={styles.slotPrice}>{slot.priceFormatted}</span>
      </Link>
      {errorMsg && (
        <p role="alert" className={panelStyles.showtimeSlotError}>
          {errorMsg}
        </p>
      )}
    </div>
  );
};
