'use client';

import React from 'react';
import Link from 'next/link';
import type { MovieItem } from '../model/types.ts';
import styles from '../styles/hero-banner.module.css';

interface HeroBannerProps {
  movie: MovieItem;
}

export const HeroBanner: React.FC<HeroBannerProps> = ({ movie }) => {
  const genres = movie.genres.join(', ');
  const duration = `${movie.durationMinutes} phút`;

  return (
    <section className={styles.heroSection} aria-label="Hero Spotlight">
      <img
        src={movie.backdropUrl || movie.posterUrl}
        alt=""
        className={styles.backdrop}
        fetchPriority="high"
      />

      <div className={styles.container}>
        <h1 className={styles.title}>{movie.title}</h1>
        <p className={styles.metadataDesktop}>
          {movie.ageRating}<span> / </span>{genres}
          <span> / </span>{duration}<span> / </span>{movie.format}
        </p>
        <p className={styles.metadataMobile}>
          {movie.ageRating} · {duration} · {movie.format}<br />
          {genres}
        </p>

        <div className={styles.ctaGroup}>
          <Link href={`/movies/${movie.slug}`} className={`${styles.cta} ${styles.btnPrimary}`}>
            Đặt vé ngay
          </Link>
          <button
            type="button"
            className={`${styles.cta} ${styles.btnSecondary}`}
            onClick={() => {
              alert(`Mở video trailer của phim: ${movie.title}`);
            }}
          >
            Xem trailer
          </button>
        </div>
      </div>
    </section>
  );
};
