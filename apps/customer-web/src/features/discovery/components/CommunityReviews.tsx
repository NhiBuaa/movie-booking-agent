import React from 'react';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import type { ReviewItem } from '../model/types.ts';
import panelStyles from '../styles/discovery-panels.module.css';
import styles from '../styles/reviews.module.css';

interface CommunityReviewsProps {
  reviews: ReviewItem[];
  spotlightMovieSlug?: string | null;
  communityStatus?: 'OK' | 'UNCONFIGURED' | 'DEGRADED';
}

export const CommunityReviews: React.FC<CommunityReviewsProps> = ({
  reviews,
  spotlightMovieSlug = null,
  communityStatus = 'OK',
}) => {
  const detailHref = spotlightMovieSlug
    ? `/movies/${encodeURIComponent(spotlightMovieSlug)}`
    : '/search';
  const statusCopy =
    communityStatus !== 'OK'
      ? 'TẠM CHƯA TẢI ĐƯỢC ĐÁNH GIÁ TỪ DỊCH VỤ CỘNG ĐỒNG'
      : reviews.length === 0
        ? 'CHƯA CÓ ĐÁNH GIÁ CÔNG KHAI'
        : `DỰA TRÊN ${reviews.length} ĐÁNH GIÁ CÔNG KHAI`;

  return (
    <section className={styles.reviewsSection} aria-label="Community Reviews">
      <div className={styles.sectionHeader} data-discovery-reveal>
        <div>
          <h2 className={styles.heading}>ĐÁNH GIÁ TỪ CỘNG ĐỒNG</h2>
          <p className={styles.scoreSubtitle}>{statusCopy}</p>
        </div>
        <Link href="/search" className={styles.writeReviewLink}>
          <span>KHÁM PHÁ PHIM</span>
          <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>

      {reviews.length === 0 ? (
        <div className={panelStyles.emptyPanelBox}>
          {communityStatus !== 'OK'
            ? 'Không thể tải bình luận cộng đồng lúc này; danh mục phim và lịch chiếu vẫn hoạt động bình thường.'
            : 'Chưa có đánh giá công khai cho các phim đang hiển thị.'}
        </div>
      ) : (
        <div className={styles.reviewsGrid}>
          {reviews.map((rev) => (
            <div key={rev.id} className={styles.reviewCard} data-discovery-reveal="card">
              <div className={styles.authorLine}>
                {rev.author} · [{rev.badge}]
              </div>
              <div className={styles.ratingLine}>
                Đánh giá: {rev.rating} · {rev.sentiment}
              </div>
              <blockquote className={styles.quoteText}>{rev.quote}</blockquote>
            </div>
          ))}
        </div>
      )}

      <div className={styles.allReviewsCenter} data-discovery-reveal>
        <Link href={detailHref} className={styles.allReviewsBtn}>
          <span>XEM CHI TIẾT PHIM VÀ ĐÁNH GIÁ</span>
          <ArrowRight size={14} className={styles.arrowIcon} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
};
