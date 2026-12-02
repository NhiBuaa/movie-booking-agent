'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Zap, ChevronDown, Check, ArrowRight } from 'lucide-react';
import type { QuickBookingDynamicOptions } from '../model/owner-mappers';
import { verifyShowtimeSelection } from '../model/selection-client';
import panelStyles from '../styles/discovery-panels.module.css';
import styles from '../styles/quick-booking.module.css';

interface QuickBookingBarProps {
  options?: QuickBookingDynamicOptions;
}

const EMPTY_OPTIONS: QuickBookingDynamicOptions = {
  cinemas: [],
  movies: [],
  dates: [],
  showtimes: [],
};

export const QuickBookingBar: React.FC<QuickBookingBarProps> = ({
  options: QUICK_BOOKING_OPTIONS = EMPTY_OPTIONS,
}) => {
  const router = useRouter();

  const [selectedCinemaId, setSelectedCinemaId] = useState<string>('');
  const [selectedCinema, setSelectedCinema] = useState<string>('');
  const [selectedMovieId, setSelectedMovieId] = useState<string>('');
  const [selectedMovie, setSelectedMovie] = useState<string>('');
  const [selectedDateId, setSelectedDateId] = useState<string>('');
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [selectedShowtimeId, setSelectedShowtimeId] = useState<string>('');
  const [selectedShowtime, setSelectedShowtime] = useState<string>('');
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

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

  const atSelectedCinema = QUICK_BOOKING_OPTIONS.showtimes.filter((st) => st.cinemaId === selectedCinemaId);
  const movies = QUICK_BOOKING_OPTIONS.movies.filter((movie) =>
    atSelectedCinema.some((st) => st.movieId === movie.id),
  );
  const dates = QUICK_BOOKING_OPTIONS.dates.filter((date) =>
    atSelectedCinema.some((st) => st.movieId === selectedMovieId && st.date === date.id),
  );
  const filteredShowtimes = atSelectedCinema.filter((st) => {
    if (selectedMovieId && st.movieId !== selectedMovieId) return false;
    if (selectedDateId && st.date !== selectedDateId) return false;
    return true;
  });

  const isMovieEnabled = Boolean(selectedCinema);
  const isDateEnabled = Boolean(selectedCinema && selectedMovie);
  const isShowtimeEnabled = Boolean(selectedCinema && selectedMovie && selectedDate);
  const isReadyToBook = Boolean(
    selectedCinemaId && selectedMovieId && selectedDateId && selectedShowtimeId,
  );

  const handleBookNow = async () => {
    if (!isReadyToBook || verifying) return;
    setVerifying(true);
    setBookingError(null);
    const chosen = filteredShowtimes.find((s) => s.id === selectedShowtimeId);
    try {
      const outcome = await verifyShowtimeSelection({
        movieId: selectedMovieId,
        cinemaId: selectedCinemaId,
        showtimeId: selectedShowtimeId,
        expectedBasePriceVnd: chosen?.basePriceVnd ?? undefined,
        seenOfferRevision: chosen?.offerRevision,
        format: chosen?.format,
      });
      if (!outcome.ok) {
        setBookingError(outcome.message);
        return;
      }
      router.push(outcome.href);
    } finally {
      setVerifying(false);
    }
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
              className={`${styles.selectTrigger} ${openDropdown === 'cinema' ? styles.selectTriggerOpen : ''}`}
              disabled={QUICK_BOOKING_OPTIONS.cinemas.length === 0}
              onClick={() => setOpenDropdown(openDropdown === 'cinema' ? null : 'cinema')}
              aria-expanded={openDropdown === 'cinema'}
            >
              <span className={`${styles.triggerText} ${!selectedCinema ? styles.triggerPlaceholder : ''}`}>
                {selectedCinema || 'Chọn Rạp'}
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
                {QUICK_BOOKING_OPTIONS.cinemas.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`${styles.optionItem} ${selectedCinema === c.name ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedCinemaId !== c.id) {
                        setSelectedCinemaId(c.id);
                        setSelectedCinema(c.name);
                        setSelectedMovieId('');
                        setSelectedMovie('');
                        setSelectedDateId('');
                        setSelectedDate('');
                        setSelectedShowtimeId('');
                        setSelectedShowtime('');
                        setBookingError(null);
                      }
                      setOpenDropdown('movie');
                    }}
                  >
                    <span>{c.name}</span>
                    {selectedCinema === c.name && (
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
                {selectedMovie || 'Chọn Phim'}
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
                {movies.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`${styles.optionItem} ${selectedMovie === m.name ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedMovieId !== m.id) {
                        setSelectedMovieId(m.id);
                        setSelectedMovie(m.name);
                        setSelectedDateId('');
                        setSelectedDate('');
                        setSelectedShowtimeId('');
                        setSelectedShowtime('');
                        setBookingError(null);
                      }
                      setOpenDropdown('date');
                    }}
                  >
                    <span>{m.name}</span>
                    {selectedMovie === m.name && (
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
                {selectedDate || 'Chọn Ngày'}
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
                {dates.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className={`${styles.optionItem} ${selectedDate === d.label ? styles.optionSelected : ''}`}
                    onClick={() => {
                      if (selectedDateId !== d.id) {
                        setSelectedDateId(d.id);
                        setSelectedDate(d.label);
                        setSelectedShowtimeId('');
                        setSelectedShowtime('');
                        setBookingError(null);
                      }
                      setOpenDropdown('showtime');
                    }}
                  >
                    <span>{d.label}</span>
                    {selectedDate === d.label && (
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
                {selectedShowtime || 'Chọn Suất'}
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
                {filteredShowtimes.length === 0 ? (
                  <div className={panelStyles.inlineDropdownEmpty}>
                    Chưa có suất chiếu mở đặt phù hợp cho lựa chọn này.
                  </div>
                ) : (
                  filteredShowtimes.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`${styles.optionItem} ${selectedShowtimeId === s.id ? styles.optionSelected : ''}`}
                      onClick={() => {
                        setSelectedShowtimeId(s.id);
                        setSelectedShowtime(s.label);
                        setBookingError(null);
                        setOpenDropdown(null);
                      }}
                    >
                      <span>{s.label}</span>
                      {selectedShowtimeId === s.id && (
                        <Check size={14} color="#da291c" strokeWidth={2.5} className={styles.checkIcon} aria-hidden="true" />
                      )}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Button Đặt ngay */}
          <button
            type="button"
            disabled={!isReadyToBook || verifying}
            className={`${styles.bookNowBtn} ${isReadyToBook ? styles.bookNowReady : styles.bookNowDisabled}`}
            onClick={handleBookNow}
          >
            <span>{verifying ? 'Đang kiểm tra...' : 'Đặt ngay'}</span>
            {isReadyToBook && <ArrowRight size={16} className={styles.btnArrow} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {bookingError && (
        <p role="alert" className={panelStyles.inlineAlert}>
          {bookingError}
        </p>
      )}
    </section>
  );
};
