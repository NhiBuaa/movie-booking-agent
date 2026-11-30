'use client';

import React from 'react';
import Link from 'next/link';
import titleMotion from '@/components/motion/title-reveal.module.css';
import type { MovieItem } from '../model/types.ts';
import styles from '../styles/hero-banner.module.css';

interface HeroBannerProps {
  movie: MovieItem;
}

export const HeroBanner: React.FC<HeroBannerProps> = ({ movie }) => {
  const genres = movie.genres.join(', ');
  const duration = `${movie.durationMinutes} phút`;

  return (
    <section className={styles.heroSection} aria-label="Hero Spotlight" data-discovery-hero>
      <img
        src={movie.backdropUrl || movie.posterUrl}
        alt=""
        className={styles.backdrop}
        fetchPriority="high"
      />

      <div className={styles.container}>
        <h1 className={`${styles.title} ${titleMotion.heading}`} data-discovery-opening-text>
          {movie.title}
          <span className={titleMotion.layer} aria-hidden="true" data-title-reveal-layer />
        </h1>
        <p className={styles.metadataDesktop} data-discovery-opening-text>
          {movie.ageRating}<span> / </span>{genres}
          <span> / </span>{duration}<span> / </span>{movie.format}
        </p>
        <p className={styles.metadataMobile} data-discovery-opening-text>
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
