'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Zap, ChevronDown, Check, ArrowRight } from 'lucide-react';
import type { getQuickBookingShowtimes } from '../../../server/catalog-adapter.ts';
import styles from '../styles/quick-booking.module.css';

interface QuickBookingBarProps {
  showtimes: ReturnType<typeof getQuickBookingShowtimes>;
}

export const QuickBookingBar: React.FC<QuickBookingBarProps> = ({ showtimes }) => {
  const router = useRouter();

  const [selectedCinema, setSelectedCinema] = useState<string>('');
  const [selectedMovie, setSelectedMovie] = useState<string>('');
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [selectedShowtime, setSelectedShowtime] = useState<string>('');

  const [openDropdown, setOpenDropdown] = useState<'cinema' | 'movie' | 'date' | 'showtime' | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpenDropdown(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const cinemaOptions = new Map(showtimes.map((slot) => [slot.cinemaId, slot.cinemaName]));
  const atSelectedCinema = showtimes.filter((slot) => slot.cinemaId === selectedCinema);
  const movieOptions = new Map(atSelectedCinema.map((slot) => [slot.movieId, slot.movieName]));
  const forSelectedMovie = atSelectedCinema.filter((slot) => slot.movieId === selectedMovie);
  const dateOptions = new Map(forSelectedMovie.map((slot) => [slot.date, slot.dateLabel]));
  const showtimeOptions = forSelectedMovie.filter((slot) => slot.date === selectedDate);
  const chosenShowtime = showtimeOptions.find((slot) => slot.id === selectedShowtime);
  const isMovieEnabled = movieOptions.size > 0;
  const isDateEnabled = dateOptions.size > 0;
  const isShowtimeEnabled = showtimeOptions.length > 0;
  const isReadyToBook = Boolean(chosenShowtime);

  const handleBookNow = () => {
    if (!chosenShowtime) return;
    router.push(`/showtimes/${encodeURIComponent(chosenShowtime.id)}/seats`);
  };

  return (
    <section className={styles.quickBookingSection} aria-label="Quick Booking" ref={containerRef} data-discovery-reveal>
      <div className={styles.band}>
        <div className={styles.labelGroup}>
          <Zap size={14} color="#da291c" fill="#da291c" className={styles.boltIcon} aria-hidden="true" />
          <span className={styles.bandLabel}>ĐẶT VÉ NHANH</span>
        </div>

        <div className={styles.controls}>
          {/* 1. Chọn Rạp */}
          <div className={styles.selectWrapper}>
            <button
              type="button"
              data-sakuga-button
              disabled={cinemaOptions.size === 0}
              className={`${styles.selectTrigger} ${openDropdown === 'cinema' ? styles.selectTriggerOpen : ''}`}
              onClick={() => setOpenDropdown(openDropdown === 'cinema' ? null : 'cinema')}
              aria-expanded={openDropdown === 'cinema'}
            >
              <span className={`${styles.triggerText} ${!selectedCinema ? styles.triggerPlaceholder : ''}`}>
                {cinemaOptions.get(selectedCinema) ?? 'Chọn Rạp'}
              </span>
              <ChevronDown
                size={14}
                className={`${styles.chevronIcon} ${openDropdown === 'cinema' ? styles.chevronOpen : ''}`}
                aria-hidden="true"
              />
            </button>

            {openDropdown === 'cinema' && (
              <div className={styles.popover} role="group" aria-label="Chọn rạp chiếu">
                <div className={styles.popoverHeading}>CHỌN RẠP CHIẾU</div>
                <div className={styles.popoverDivider} />
                {Array.from(cinemaOptions, ([id, name]) => (
                  <button
                    key={id}
                    type="button"
                    className={`${styles.optionItem} ${selectedCinema === id ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedCinema !== id) {
                        setSelectedCinema(id);
                        setSelectedMovie('');
                        setSelectedDate('');
                        setSelectedShowtime('');
                      }
                      setOpenDropdown('movie'); // auto open next
                    }}
                  >
                    <span>{name}</span>
                    {selectedCinema === id && (
                      <Check size={14} color="#da291c" strokeWidth={2.5} className={styles.checkIcon} aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 2. Chọn Phim */}
          <div className={styles.selectWrapper}>
            <button
              type="button"
              data-sakuga-button
              disabled={!isMovieEnabled}
              className={`${styles.selectTrigger} ${!isMovieEnabled ? styles.disabled : ''} ${openDropdown === 'movie' ? styles.selectTriggerOpen : ''}`}
              onClick={() => isMovieEnabled && setOpenDropdown(openDropdown === 'movie' ? null : 'movie')}
              aria-expanded={openDropdown === 'movie'}
            >
              <span className={`${styles.triggerText} ${!selectedMovie ? styles.triggerPlaceholder : ''}`}>
                {movieOptions.get(selectedMovie) ?? 'Chọn Phim'}
              </span>
              <ChevronDown
                size={14}
                color={isMovieEnabled ? '#ffffff' : '#555555'}
                className={`${styles.chevronIcon} ${openDropdown === 'movie' ? styles.chevronOpen : ''}`}
                aria-hidden="true"
              />
            </button>

            {openDropdown === 'movie' && isMovieEnabled && (
              <div className={styles.popover} role="group" aria-label="Phim đang chiếu">
                <div className={styles.popoverHeading}>PHIM ĐANG CHIẾU</div>
                <div className={styles.popoverDivider} />
                {Array.from(movieOptions, ([id, name]) => (
                  <button
                    key={id}
                    type="button"
                    className={`${styles.optionItem} ${selectedMovie === id ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedMovie !== id) {
                        setSelectedMovie(id);
                        setSelectedDate('');
                        setSelectedShowtime('');
                      }
                      setOpenDropdown('date'); // auto open next
                    }}
                  >
                    <span>{name}</span>
                    {selectedMovie === id && (
                      <Check size={14} color="#da291c" strokeWidth={2.5} className={styles.checkIcon} aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 3. Chọn Ngày */}
          <div className={styles.selectWrapper}>
            <button
              type="button"
              data-sakuga-button
              disabled={!isDateEnabled}
              className={`${styles.selectTrigger} ${!isDateEnabled ? styles.disabled : ''} ${openDropdown === 'date' ? styles.selectTriggerOpen : ''}`}
              onClick={() => isDateEnabled && setOpenDropdown(openDropdown === 'date' ? null : 'date')}
              aria-expanded={openDropdown === 'date'}
            >
              <span className={`${styles.triggerText} ${!selectedDate ? styles.triggerPlaceholder : ''}`}>
                {dateOptions.get(selectedDate) ?? 'Chọn Ngày'}
              </span>
              <ChevronDown
                size={14}
                color={isDateEnabled ? '#ffffff' : '#555555'}
                className={`${styles.chevronIcon} ${openDropdown === 'date' ? styles.chevronOpen : ''}`}
                aria-hidden="true"
              />
            </button>

            {openDropdown === 'date' && isDateEnabled && (
              <div className={styles.popover} role="group" aria-label="Ngày chiếu">
                <div className={styles.popoverHeading}>NGÀY CHIẾU</div>
                <div className={styles.popoverDivider} />
                {Array.from(dateOptions, ([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`${styles.optionItem} ${selectedDate === id ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedDate !== id) {
                        setSelectedDate(id);
                        setSelectedShowtime('');
                      }
                      setOpenDropdown('showtime'); // auto open next
                    }}
                  >
                    <span>{label}</span>
                    {selectedDate === id && (
                      <Check size={14} color="#da291c" strokeWidth={2.5} className={styles.checkIcon} aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 4. Chọn Suất */}
          <div className={styles.selectWrapper}>
            <button
              type="button"
              data-sakuga-button
              disabled={!isShowtimeEnabled}
              className={`${styles.selectTrigger} ${!isShowtimeEnabled ? styles.disabled : ''} ${openDropdown === 'showtime' ? styles.selectTriggerOpen : ''}`}
              onClick={() => isShowtimeEnabled && setOpenDropdown(openDropdown === 'showtime' ? null : 'showtime')}
              aria-expanded={openDropdown === 'showtime'}
            >
              <span className={`${styles.triggerText} ${!selectedShowtime ? styles.triggerPlaceholder : ''}`}>
                {chosenShowtime?.label ?? 'Chọn Suất'}
              </span>
              <ChevronDown
                size={14}
                color={isShowtimeEnabled ? '#ffffff' : '#555555'}
                className={`${styles.chevronIcon} ${openDropdown === 'showtime' ? styles.chevronOpen : ''}`}
                aria-hidden="true"
              />
            </button>

            {openDropdown === 'showtime' && isShowtimeEnabled && (
              <div className={styles.popover} role="group" aria-label="Suất chiếu">
                <div className={styles.popoverHeading}>SUẤT CHIẾU</div>
                <div className={styles.popoverDivider} />
                {showtimeOptions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`${styles.optionItem} ${selectedShowtime === s.id ? styles.optionSelected : ''}`}
                    onClick={() => {
                      setSelectedShowtime(s.id);
                      setOpenDropdown(null);
                    }}
                  >
                    <span>{s.label}</span>
                    {selectedShowtime === s.id && (
                      <Check size={14} color="#da291c" strokeWidth={2.5} className={styles.checkIcon} aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Button Đặt ngay */}
          <button
            type="button"
            disabled={!isReadyToBook}
            className={`${styles.bookNowBtn} ${isReadyToBook ? styles.bookNowReady : styles.bookNowDisabled}`}
            onClick={handleBookNow}
          >
            <span>Đặt ngay</span>
            {isReadyToBook && <ArrowRight size={16} className={styles.btnArrow} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </section>
  );
};
