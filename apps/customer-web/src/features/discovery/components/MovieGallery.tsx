'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { MovieItem } from '../model/types.ts';
import { playSakugaTab } from '../motion/sakuga-tabs';
import panelStyles from '../styles/discovery-panels.module.css';
import styles from '../styles/movie-gallery.module.css';

interface MovieGalleryProps {
  movies: MovieItem[];
}

export const MovieGallery: React.FC<MovieGalleryProps> = ({ movies }) => {
  const [tab, setTab] = useState<'showing' | 'upcoming'>('showing');
  const [page, setPage] = useState(0);
  const preview = useRef<HTMLDivElement>(null);
  const cancelPreview = useRef<(() => void) | undefined>(undefined);

  useEffect(() => () => cancelPreview.current?.(), []);

  function selectTab(next: typeof tab, event: React.MouseEvent<HTMLButtonElement>) {
    if (next !== tab) {
      cancelPreview.current?.();
      const group = preview.current;
      const previous = group?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
      if (event.detail > 0 && group && previous) {
        cancelPreview.current = playSakugaTab(group, previous, event.currentTarget);
      }
    }
    setTab(next);
    setPage(0);
  }

  const filteredMovies = movies.filter((m) => m.status === tab);
  const itemsPerPage = 4;
  const totalPages = Math.ceil(filteredMovies.length / itemsPerPage);
  const displayedMovies = filteredMovies.slice(page * itemsPerPage, (page + 1) * itemsPerPage);

  const handlePrev = () => {
    if (page > 0) setPage(page - 1);
  };

  const handleNext = () => {
    if (page < totalPages - 1) setPage(page + 1);
  };

  return (
    <section className={styles.gallerySection} id="movies" aria-label="Movie Gallery">
      {/* Controls Header */}
      <div className={styles.galleryControlsHeader} data-discovery-reveal>
        {/* Tabs: Đang chiếu / Sắp chiếu */}
        <div ref={preview} className={styles.tabsGroup} role="tablist" aria-label="Lịch phát hành phim">
          <span className={styles.sakugaIndicator} data-sakuga-indicator aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'showing'}
            className={`${styles.tabBtn} ${tab === 'showing' ? styles.tabActive : styles.tabInactive}`}
            onClick={(event) => selectTab('showing', event)}
          >
            <span>Đang chiếu</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'upcoming'}
            className={`${styles.tabBtn} ${tab === 'upcoming' ? styles.tabActive : styles.tabInactive}`}
            onClick={(event) => selectTab('upcoming', event)}
          >
            <span>Sắp chiếu</span>
          </button>
          <canvas className={styles.sakugaCanvas} width={0} height={0} data-sakuga-canvas aria-hidden="true" />
        </div>

        {/* Navigation Arrows: Trước / Tiếp */}
        <div className={styles.navArrowsGroup}>
          <button
            type="button"
            data-sakuga-button
            disabled={page === 0}
            onClick={handlePrev}
            className={styles.arrowBtn}
            aria-label="Xem trang trước"
          >
            <ChevronLeft size={16} className={styles.chevronIcon} aria-hidden="true" />
            <span>Trước</span>
          </button>
          <button
            type="button"
            data-sakuga-button
            disabled={page >= totalPages - 1}
            onClick={handleNext}
            className={styles.arrowBtn}
            aria-label="Xem trang tiếp"
          >
            <span>Tiếp</span>
            <ChevronRight size={16} className={styles.chevronIcon} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Cards Grid */}
      {displayedMovies.length === 0 ? (
        <div className={panelStyles.emptyPanelBoxTall}>
          {tab === 'showing'
            ? 'Hiện chưa có phim đang chiếu từ dịch vụ Catalog.'
            : 'Hiện chưa có phim sắp chiếu công khai.'}
        </div>
      ) : (
        <div className={styles.cardsGrid}>
          {displayedMovies.map((movie) => (
            <div key={movie.id} className={styles.movieCard} data-discovery-reveal="card">
              <div className={styles.posterContainer}>
                {movie.posterUrl ? (
                  <Image
                    src={movie.posterUrl}
                    alt={movie.title}
                    fill
                    sizes="(max-width: 768px) 100vw, 280px"
                    className={styles.posterImg}
                  />
                ) : (
                  <div className={panelStyles.mediaPlaceholder}>{movie.title}</div>
                )}
                <div className={styles.formatBadge}>[ {movie.format} ]</div>
              </div>

              <h3 className={styles.cardTitle} title={movie.title}>{movie.title}</h3>
              <p className={styles.cardMetadata}>
                {movie.ageRating} · {movie.durationMinutes} phút · {movie.genres.join(', ')}
              </p>

              <Link href={`/movies/${movie.slug}`} className={styles.bookBtn}>
                ĐẶT VÉ NGAY
              </Link>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
