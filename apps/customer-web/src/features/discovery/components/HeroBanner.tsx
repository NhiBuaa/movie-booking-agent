'use client';

import React from 'react';
import Link from 'next/link';
import Image from 'next/image';
import titleMotion from '@/components/motion/title-reveal.module.css';
import type { MovieItem } from '../model/types.ts';
import panelStyles from '../styles/discovery-panels.module.css';
import styles from '../styles/hero-banner.module.css';

interface HeroBannerProps {
  movie: MovieItem;
}

export const HeroBanner: React.FC<HeroBannerProps> = ({ movie }) => {
  const genres = movie.genres.join(', ');
  const duration = `${movie.durationMinutes} phút`;
  const heroImgSrc = movie.backdropUrl || movie.posterUrl;

  return (
    <section className={styles.heroSection} aria-label="Hero Spotlight" data-discovery-hero>
      {heroImgSrc ? (
        <Image
          src={heroImgSrc}
          alt=""
          fill
          priority
          sizes="100vw"
          className={styles.backdrop}
        />
      ) : (
        <div className={panelStyles.heroFallbackBg} aria-hidden="true" />
      )}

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
          <Link
            href={`/movies/${movie.slug}/trailers`}
            className={`${styles.cta} ${styles.btnSecondary}`}
          >
            Xem trailer
          </Link>
        </div>
      </div>
    </section>
  );
};
