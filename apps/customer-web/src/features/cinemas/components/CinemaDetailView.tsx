'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight, MapPin, Phone, Car, Utensils, Accessibility, Film } from 'lucide-react';
import {
  fetchPersonalizationState,
  sendDiscoverySignalIfActive,
} from '../../discovery/model/personalization-context.ts';
import {
  buildSeatBoundaryHref,
  verifyShowtimeSelection,
} from '../../discovery/model/selection-client.ts';
import panelStyles from '../../discovery/styles/discovery-panels.module.css';
import type { CinemaDetail } from '../model/types.ts';
import { observeCinemaReveal } from '../motion/cinema-reveal';
import styles from '../styles/cinema-detail.module.css';

interface CinemaDetailViewProps {
  cinema: CinemaDetail;
}

export const CinemaDetailView: React.FC<CinemaDetailViewProps> = ({ cinema }) => {
  const router = useRouter();
  const [selectedDateId, setSelectedDateId] = useState(cinema.availableDates[0]?.id);
  const activeDateId = cinema.availableDates.find((date) => date.id === selectedDateId)?.id ?? cinema.availableDates[0]?.id;
  const movies = cinema.movies.flatMap((movie) => {
    const formats = movie.formats.flatMap((format) => {
      const slots = format.slots.filter((slot) => !slot.localDate || slot.localDate === activeDateId);
      return slots.length > 0 ? [{ ...format, slots }] : [];
    });
    return formats.length > 0 ? [{ ...movie, formats }] : [];
  });
  const [checkingSlotId, setCheckingSlotId] = useState<string | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const detailRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const detail = detailRef.current;
    const cleanupReveal = detail ? observeCinemaReveal(detail) : undefined;
    let active = true;
    void fetchPersonalizationState().then((state) => {
      if (!active || !state || state.mode !== 'ON') return;
      void sendDiscoverySignalIfActive({
        activeMode: state.mode,
        signalType: 'CINEMA_VIEW',
        cinemaId: cinema.id,
      });
    });
    return () => {
      active = false;
      cleanupReveal?.();
    };
  }, [cinema.id]);

  const renderAmenityIcon = (iconName: string) => {
    switch (iconName) {
      case 'car':
        return <Car size={16} color="#ffffff" aria-hidden="true" />;
      case 'food':
        return <Utensils size={16} color="#ffffff" aria-hidden="true" />;
      case 'wheelchair':
        return <Accessibility size={16} color="#ffffff" aria-hidden="true" />;
      case 'film':
      default:
        return <Film size={16} color="#ffffff" aria-hidden="true" />;
    }
  };

  return (
    <div className={styles.detailPage} ref={detailRef}>
      <div className={styles.container}>
        {/* 02. Breadcrumb & Back */}
        <div className={styles.navRow}>
          <Link href="/cinemas" className={styles.backBtn} title="Quay lại danh sách rạp">
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Quay lại danh sách rạp</span>
          </Link>

          <div className={styles.breadcrumbText}>
            Trang chủ › Rạp chiếu › <span className={styles.breadcrumbActive}>{cinema.name}</span>
          </div>
        </div>

        {/* 03. Editorial Billboard */}
        <section className={styles.editorialBillboard} aria-label="Hình ảnh cụm rạp" data-cinema-reveal>
          {cinema.billboardImageUrl ? (
            <Image
              src={cinema.billboardImageUrl}
              alt={cinema.name}
              fill
              priority
              className={styles.billboardImage}
              sizes="(max-width: 1440px) 100vw, 1440px"
            />
          ) : (
            <div className={panelStyles.heroFallbackBg} aria-hidden="true" />
          )}
          <div className={styles.billboardScrim} />
          {cinema.billboardTag && <div className={styles.billboardTag}>{cinema.billboardTag}</div>}
        </section>

        {/* 04. Venue Info & Amenities */}
        <section className={styles.venueInfoCard} aria-label="Thông tin và tiện ích rạp" data-cinema-reveal>
          <div className={styles.venueTopRow}>
            <h1 className={styles.venueName}>{cinema.name}</h1>
            {cinema.statusText && <span className={styles.statusBadge}>{cinema.statusText}</span>}
          </div>

          <div className={styles.addressRow}>
            <MapPin size={16} color="#da291c" aria-hidden="true" />
            <span>{cinema.address}</span>
          </div>

          <div className={styles.actionsSubRow}>
            <a
              href={cinema.mapQuery}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.mapLink}
            >
              Xem bản đồ &amp; Chỉ đường
            </a>
            {cinema.hotline && (
              <>
                <span style={{ color: '#8f8f8f' }}>·</span>
                <span className={styles.hotlineText}>
                  <Phone size={14} style={{ display: 'inline', marginRight: 4, verticalAlign: 'middle' }} aria-hidden="true" />
                  Hotline: {cinema.hotline}
                </span>
              </>
            )}
          </div>

          <div className={styles.amenitiesDivider} />

          <div className={styles.amenitiesGrid}>
            {cinema.amenities.map((item) => (
              <div key={item.id} className={styles.amenityItem}>
                {renderAmenityIcon(item.iconName)}
                <span>{item.label}</span>
              </div>
            ))}
          </div>
        </section>

        {/* 05. Showtimes calendar */}
        <section className={styles.calendarSection} aria-label="Lịch chiếu theo ngày">
          <h2 className={styles.calendarTitle}>Lịch chiếu phim</h2>

          <div className={styles.datePillsRow}>
            {cinema.availableDates.map((d) => (
              <button
                key={d.id}
                type="button"
                className={`${styles.datePill} ${activeDateId === d.id ? styles.datePillActive : ''}`}
                aria-pressed={activeDateId === d.id}
                onClick={() => setSelectedDateId(d.id)}
              >
                {d.label}
              </button>
            ))}
          </div>
        </section>

        {/* 06. Movies and Showtimes list */}
        <section className={styles.movieCardsList} aria-label="Danh sách phim và suất chiếu">
          {movies.length === 0 && <p>Không có lịch chiếu đã xác nhận cho ngày này.</p>}
          {slotError && (
            <p role="alert" className={panelStyles.inlineAlert}>
              {slotError}
            </p>
          )}
          {movies.map((movie) => (
            <article key={movie.id} className={styles.movieShowtimeCard}>
              <div className={styles.moviePosterCol} data-cinema-reveal>
                {movie.posterUrl ? (
                  <Image
                    src={movie.posterUrl}
                    alt={movie.title}
                    fill
                    className={styles.moviePosterImg}
                    sizes="120px"
                  />
                ) : (
                  <div className={panelStyles.mediaPlaceholder}>{movie.title}</div>
                )}
              </div>

              <div className={styles.movieMetaCol}>
                <h3 className={styles.movieTitle}>{movie.title}</h3>
                <p className={styles.movieInfoText}>
                  {movie.ageRating} · {movie.durationMinutes} phút
                </p>
                <p className={styles.movieInfoText}>{movie.genres.join(', ')}</p>
                {movie.director && <p className={styles.movieInfoText}>Đạo diễn: {movie.director}</p>}
                <p className={styles.movieInfoText}>{movie.language}</p>
                <Link href={`/movies/${movie.slug}`} className={styles.detailLink}>
                  <span>Xem chi tiết phim</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>

              <div className={styles.verticalDivider} />

              <div className={styles.showtimesCol}>
                {movie.formats.map((group) => (
                  <div key={group.id} className={styles.formatGroup}>
                    <div className={styles.formatHeader}>
                      {group.formatTitle} · {group.hallName} · {group.priceFromFormatted}
                    </div>

                    <div className={styles.slotsRow}>
                      {group.slots.map((slot) => {
                          const isSoldOut =
                            slot.availabilityState === 'SOLD_OUT' ||
                            (slot.availableSeats !== null && slot.availableSeats <= 0);
                          const isStopped =
                            slot.salesState === 'CLOSED' ||
                            slot.salesState === 'CANCELLED' ||
                            slot.availabilityState === 'SALES_STOPPED' ||
                            isSoldOut ||
                            slot.priceConfirmed === false;

                          if (isStopped) {
                            return (
                              <span
                                key={slot.id}
                                aria-disabled="true"
                                className={styles.slotCard}
                                style={{ opacity: 0.48, cursor: 'not-allowed' }}
                              >
                                <div className={styles.slotTimePrice}>
                                  {slot.time} · {slot.priceFormatted}
                                </div>
                                <div className={styles.slotSeats}>
                                  {slot.priceConfirmed === false
                                    ? 'Chưa công bố giá vé'
                                    : isSoldOut
                                      ? 'Hết vé'
                                      : 'Ngừng nhận đặt'}
                                </div>
                              </span>
                            );
                          }

                          const seatHref = buildSeatBoundaryHref({
                            movieId: movie.id,
                            cinemaId: cinema.id,
                            showtimeId: slot.id,
                            expectedBasePriceVnd: slot.price,
                            seenOfferRevision: slot.offerRevision,
                          });
                          const seatLabel =
                            checkingSlotId === slot.id
                              ? 'Đang xác minh suất chiếu...'
                              : slot.availableSeats === null
                                ? 'Kiểm tra khi chọn suất'
                                : `Còn ${slot.availableSeats} ghế trống`;

                          return (
                            <Link
                              key={slot.id}
                              href={seatHref}
                              aria-busy={checkingSlotId === slot.id}
                              onClick={async (e) => {
                                e.preventDefault();
                                if (checkingSlotId) return;
                                setCheckingSlotId(slot.id);
                                setSlotError(null);
                                try {
                                  const outcome = await verifyShowtimeSelection({
                                    movieId: movie.id,
                                    cinemaId: cinema.id,
                                    showtimeId: slot.id,
                                    expectedBasePriceVnd: slot.price,
                                    seenOfferRevision: slot.offerRevision,
                                    seatHref,
                                    format: slot.format,
                                  });
                                  if (!outcome.ok) {
                                    setSlotError(outcome.message);
                                    return;
                                  }
                                  router.push(outcome.href);
                                } finally {
                                  setCheckingSlotId(null);
                                }
                              }}
                              className={`${styles.slotCard} ${slot.isHot ? styles.slotCardHot : ''}`}
                              title={`Đặt vé suất ${slot.time}`}
                            >
                              <div className={styles.slotTimePrice}>
                                {slot.time} · {slot.priceFormatted}
                              </div>
                              <div className={`${styles.slotSeats} ${slot.isHot ? styles.slotSeatsHot : ''}`}>
                                {seatLabel}
                              </div>
                            </Link>
                          );
                        })}
                    </div>
                  </div>
                ))}
              </div>
            </article>
          ))}
        </section>
      </div>
    </div>
  );
};
