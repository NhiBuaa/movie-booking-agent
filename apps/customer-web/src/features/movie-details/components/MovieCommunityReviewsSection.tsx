'use client';

import React, { useState } from 'react';
import type { MovieReviewItem } from '../model/types.ts';
import styles from '../../discovery/styles/discovery-panels.module.css';

interface MovieCommunityReviewsSectionProps {
  reviews: MovieReviewItem[];
  cineScore: number;
  reviewsCount: number;
  communityStatus?: 'OK' | 'UNCONFIGURED' | 'DEGRADED';
}

export function MovieCommunityReviewsSection({
  reviews,
  cineScore,
  reviewsCount,
  communityStatus = 'OK',
}: MovieCommunityReviewsSectionProps) {
  const [revealedSpoilerIds, setRevealedSpoilerIds] = useState<Set<string>>(
    () => new Set(),
  );

  const toggleSpoiler = (reviewId: string) => {
    setRevealedSpoilerIds((prev) => {
      const next = new Set(prev);
      if (next.has(reviewId)) next.delete(reviewId);
      else next.add(reviewId);
      return next;
    });
  };

  return (
    <section
      id="reviews"
      aria-label="Đánh giá từ cộng đồng"
      className={styles.reviewsSection}
    >
      <div className={styles.reviewsHeader}>
        <div>
          <p className={styles.eyebrowDanger}>Đánh giá công khai</p>
          <h2 className={styles.reviewsHeading}>ĐÁNH GIÁ TỪ KHÁN GIẢ</h2>
        </div>

        <div className={styles.reviewsSummaryBox}>
          {communityStatus !== 'OK' ? (
            <p className={styles.reviewsSummaryError} data-testid="community-outage-status">
              Tạm chưa tải được đánh giá cộng đồng
            </p>
          ) : reviewsCount === 0 ? (
            <p className={styles.reviewsSummarySub} data-testid="community-zero-reviews">
              Chưa có đánh giá công khai
            </p>
          ) : (
            <p className={styles.reviewsSummaryScore} data-testid="community-rating-score">
              {cineScore.toFixed(1)} / 5 ·{' '}
              <span className={styles.reviewsSummarySub}>
                {reviewsCount} đánh giá
              </span>
            </p>
          )}
        </div>
      </div>

      {communityStatus !== 'OK' ? (
        <div className={styles.emptyPanelBox}>
          Dịch vụ bình luận cộng đồng đang gián đoạn tạm thời. Thông tin phim và lịch chiếu vẫn sẵn sàng phục vụ.
        </div>
      ) : reviewsCount === 0 ? (
        <div className={styles.emptyPanelBox}>
          Chưa có đánh giá công khai nào cho phim này.
        </div>
      ) : (
        <div className={styles.reviewsGrid}>
          {reviews.map((rev) => {
            const isRevealed = revealedSpoilerIds.has(rev.id);
            return (
              <article key={rev.id} className={styles.reviewCard}>
                <div>
                  <div className={styles.reviewMetaRow}>
                    <span className={styles.reviewAuthor}>{rev.author}</span>
                    <span className={styles.reviewRating}>{rev.rating} / 5</span>
                  </div>
                  <p className={styles.reviewDateBadge}>
                    {rev.badge} · {rev.date}
                  </p>

                  {rev.hasSpoiler && !isRevealed ? (
                    <div className={styles.spoilerGuardBox}>
                      <p className={styles.spoilerGuardTitle}>
                        Cảnh báo spoiler: {rev.spoilerLabel ?? 'Có tiết lộ nội dung phim'}
                      </p>
                      <button
                        type="button"
                        aria-expanded="false"
                        onClick={() => toggleSpoiler(rev.id)}
                        className={styles.spoilerToggleBtn}
                      >
                        Hiện nội dung spoiler
                      </button>
                    </div>
                  ) : (
                    <div className={styles.spoilerBodyWrap}>
                      {rev.hasSpoiler && (
                        <button
                          type="button"
                          aria-expanded="true"
                          onClick={() => toggleSpoiler(rev.id)}
                          className={styles.spoilerHideBtn}
                        >
                          Ẩn nội dung spoiler
                        </button>
                      )}
                      <p className={styles.reviewBody}>{rev.comment}</p>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
