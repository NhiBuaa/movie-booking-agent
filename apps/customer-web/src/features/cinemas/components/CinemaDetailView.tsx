'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { ArrowLeft, ArrowRight, MapPin, Phone, Car, Utensils, Accessibility, Film } from 'lucide-react';
import type { CinemaScheduleDay, CinemaVenue } from '../model/types.ts';
import { observeCinemaReveal } from '../motion/cinema-reveal';
import styles from '../styles/cinema-detail.module.css';

interface CinemaDetailViewProps {
  cinema: CinemaVenue;
  schedule: CinemaScheduleDay[];
}

const currency = new Intl.NumberFormat('vi-VN');

export const CinemaDetailView: React.FC<CinemaDetailViewProps> = ({ cinema, schedule }) => {
  const [activeDate, setActiveDate] = useState(schedule[0]?.date);
  const activeDay = schedule.find((day) => day.date === activeDate) ?? schedule[0];
  const detailRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const detail = detailRef.current;
    if (detail) return observeCinemaReveal(detail);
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
        {cinema.billboardImageUrl && (
          <section className={styles.editorialBillboard} aria-label="Hình ảnh cụm rạp" data-cinema-reveal>
            <Image
              src={cinema.billboardImageUrl}
              alt={cinema.name}
              fill
              priority
              className={styles.billboardImage}
              sizes="(max-width: 1440px) 100vw, 1440px"
            />
            <div className={styles.billboardScrim} />
            {cinema.billboardTag && <div className={styles.billboardTag}>{cinema.billboardTag}</div>}
          </section>
        )}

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

          {(cinema.mapQuery || cinema.hotline) && (
            <div className={styles.actionsSubRow}>
              {cinema.mapQuery && (
                <a
                  href={cinema.mapQuery}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.mapLink}
                >
                  Xem bản đồ & Chỉ đường
                </a>
              )}
              {cinema.hotline && (
                <span className={styles.hotlineText}>
                  <Phone size={14} style={{ display: 'inline', marginRight: 4, verticalAlign: 'middle' }} aria-hidden="true" />
                  Hotline: {cinema.hotline}
                </span>
              )}
            </div>
          )}

          {cinema.amenities && cinema.amenities.length > 0 && (
            <>
              <div className={styles.amenitiesDivider} />
              <div className={styles.amenitiesGrid}>
                {cinema.amenities.map((item) => (
                  <div key={item.id} className={styles.amenityItem}>
                    {renderAmenityIcon(item.iconName)}
                    <span>{item.label}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>

        {/* 05. Showtimes calendar */}
        <section className={styles.calendarSection} aria-label="Lịch chiếu theo ngày">
          <h2 className={styles.calendarTitle}>Lịch chiếu phim</h2>

          <div className={styles.datePillsRow}>
            {schedule.map((day) => (
              <button
                key={day.date}
                type="button"
                aria-pressed={activeDay?.date === day.date}
                className={`${styles.datePill} ${activeDay?.date === day.date ? styles.datePillActive : ''}`}
                onClick={() => setActiveDate(day.date)}
              >
                {day.label}
              </button>
            ))}
          </div>
        </section>

        {/* 06. Movies and Showtimes list */}
        <section className={styles.movieCardsList} aria-label="Danh sách phim và suất chiếu">
          {!activeDay && <p>Rạp chưa có lịch chiếu công bố.</p>}
          {activeDay?.movies.map((movie) => (
            <article key={movie.id} className={styles.movieShowtimeCard}>
              <div className={styles.moviePosterCol} data-cinema-reveal>
                <Image
                  src={movie.posterUrl}
                  alt={movie.title}
                  fill
                  className={styles.moviePosterImg}
                  sizes="120px"
                />
              </div>

              <div className={styles.movieMetaCol}>
                <h3 className={styles.movieTitle}>{movie.title}</h3>
                <p className={styles.movieInfoText}>
                  {movie.ageRating} · {movie.durationMinutes} phút
                </p>
                <p className={styles.movieInfoText}>{movie.genres.join(', ')}</p>
                <p className={styles.movieInfoText}>Đạo diễn: {movie.director}</p>
                <Link href={`/movies/${movie.slug}`} className={styles.detailLink}>
                  <span>Xem chi tiết phim</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>

              <div className={styles.verticalDivider} />

              <div className={styles.showtimesCol}>
                {movie.groups.map(({ label, slots }) => (
                  <div key={label} className={styles.formatGroup}>
                    <div className={styles.formatHeader}>{label}</div>

                    <div className={styles.slotsRow}>
                      {slots.map((slot) => {
                        const label = `${slot.time} · ${currency.format(slot.pricing.standardPrice)} đ`;
                        return slot.status === 'sold_out' ? (
                          <span key={slot.showtimeId} className={styles.slotCard}>
                            {label} · Hết chỗ
                          </span>
                        ) : (
                          <Link
                            key={slot.showtimeId}
                            href={`/showtimes/${encodeURIComponent(slot.showtimeId)}/seats`}
                            className={styles.slotCard}
                            title={`Đặt vé suất ${slot.time}`}
                          >
                            <span className={styles.slotTimePrice}>{label}</span>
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
