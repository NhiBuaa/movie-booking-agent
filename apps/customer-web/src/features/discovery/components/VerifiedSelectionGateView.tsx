'use client';

import Link from 'next/link';
import type { SeatBoundaryPageData } from '../../../server/discovery-public.ts';
import { ShowtimeSelectionAction } from './ShowtimeSelectionAction.tsx';
import styles from '../styles/discovery-panels.module.css';

interface VerifiedSelectionGateViewProps {
  data: SeatBoundaryPageData;
}

export function VerifiedSelectionGateView({ data }: VerifiedSelectionGateViewProps) {
  if (data.mode === 'SELECT_SHOWTIME_FIRST' && data.movie) {
    const openShowtimes = data.showtimes.filter(
      (s) => s.salesState === 'OPEN' && s.availabilityState !== 'SALES_STOPPED',
    );
    const scheduleNotice = data.scheduleStatus === 'UNAVAILABLE'
      ? 'Chưa thể xác nhận lịch chiếu của phim này. Vui lòng thử lại sau.'
      : data.scheduleStatus === 'PARTIAL'
        ? 'Lịch chiếu mới xác nhận được một phần.'
        : null;
    return (
      <div className={styles.pageContainer}>
        <div className={styles.panelCard}>
          <p className={styles.eyebrowDanger}>Xác minh trước bước chọn ghế B-01</p>
          <h1 className={styles.panelTitle}>
            Chọn rạp và suất chiếu cho {data.movie.title}
          </h1>
          {data.scheduleStatus !== 'UNAVAILABLE' && <p className={styles.bodyCopy}>{data.message}</p>}
          {scheduleNotice && (
            <p role="status" className={styles.searchNotice}>{scheduleNotice}</p>
          )}

          {openShowtimes.length === 0 ? (
            <div className={styles.innerBox}>
              {data.scheduleStatus === 'CONFIRMED' && (
                <p>Hiện chưa có suất chiếu mở bán nào cho phim này.</p>
              )}
              <div className={styles.actionRow}>
                <Link
                  href={`/movies/${encodeURIComponent(data.movie.slug)}`}
                  className={styles.btnSecondary}
                >
                  Quay lại chi tiết phim
                </Link>
              </div>
            </div>
          ) : (
            <div className={styles.showtimeGrid}>
              {openShowtimes.map((st) => (
                <div key={st.showtimeId} className={styles.showtimeGridCard}>
                  <p className={styles.showtimeCardMeta}>
                    {st.cinemaName} · {st.localDate}
                  </p>
                  <ShowtimeSelectionAction movieId={data.movie!.movieId} showtime={st} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const verificationHref = data.returnToPath
    ? `/auth/verify-email?returnTo=${encodeURIComponent(data.returnToPath)}`
    : '/auth/verify-email';
  const sel = data.selectionResult;
  if (data.mode === 'VERIFIED_HANDOFF' && sel?.eligibleForBooking) {
    return (
      <div className={styles.pageContainerNarrow}>
        <div
          data-testid="d01-selection-verified-boundary"
          className={styles.panelCardSuccess}
        >
          <p className={styles.eyebrowSuccess}>
            D-01 Đã xác minh hợp lệ · Trước bước giữ ghế (B-01)
          </p>
          <h1 className={styles.panelTitle}>Sẵn sàng bàn giao sang chọn ghế</h1>
          <p className={styles.bodyCopy}>{data.message}</p>

          <dl className={styles.definitionGrid}>
            <div>
              <dt className={styles.definitionLabel}>Phim</dt>
              <dd className={styles.definitionValue}>
                {sel.movie?.title} ({sel.movie?.ageRating})
              </dd>
            </div>
            <div>
              <dt className={styles.definitionLabel}>Rạp</dt>
              <dd className={styles.definitionValue}>
                {sel.cinema?.name} · {sel.cinema?.city}
              </dd>
            </div>
            <div>
              <dt className={styles.definitionLabel}>Suất chiếu</dt>
              <dd className={styles.definitionValue}>
                {sel.showtime?.localDate} lúc {sel.showtime?.localTime} ({sel.showtime?.format})
              </dd>
            </div>
            <div>
              <dt className={styles.definitionLabel}>Giá vé xác nhận</dt>
              <dd className={styles.definitionValue}>
                {sel.showtime && sel.showtime.basePriceVnd !== null
                  ? `${sel.showtime.basePriceVnd.toLocaleString('vi-VN')} ${sel.showtime.currency}${sel.showtime.priceConfirmed === false ? ' (chưa xác nhận giá cuối)' : ''}`
                  : 'Chưa xác nhận công bố'}
              </dd>
            </div>
          </dl>

          <div className={styles.innerBox}>
            <p className={styles.personalizationStatus}>
              Trạng thái bàn giao: {sel.handoffBoundary} (chưa giữ ghế, chưa tạo đơn hoặc vé)
            </p>
            {sel.nextStep?.missingDependencies && sel.nextStep.missingDependencies.length > 0 && (
              <ul className={styles.bulletList}>
                {sel.nextStep.missingDependencies.map((dep) => (
                  <li key={dep}>{dep}</li>
                ))}
              </ul>
            )}
          </div>

          <div className={styles.actionRow}>
            {data.requiresEmailVerification && (
              <Link href={verificationHref} className={styles.btnSecondary}>
                Xác minh email
              </Link>
            )}
            {sel.movie && (
              <Link
                href={`/movies/${encodeURIComponent(sel.movie.slug)}`}
                className={styles.btnSecondary}
              >
                Đổi suất chiếu khác
              </Link>
            )}
            <Link href="/search" className={styles.btnPrimary}>
              Tiếp tục khám phá phim
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const needsAuthOrVerification = data.issues.some((issue) =>
    [
      'BOOKING_PREREQUISITE_REQUIRED',
      'EMAIL_VERIFICATION_REQUIRED',
      'IDENTITY_UNCONFIRMED',
      'LOGIN_REQUIRED',
    ].includes(issue),
  );
  const loginHref = data.returnToPath
    ? `/auth/login?next=${encodeURIComponent(data.returnToPath)}`
    : '/auth/login';
  const needsVerification = data.issues.includes('EMAIL_VERIFICATION_REQUIRED');

  return (
    <div className={styles.pageContainerNarrow}>
      <div
        data-testid="d01-selection-blocked-boundary"
        className={styles.panelCardDanger}
      >
        <p className={styles.eyebrowDanger}>Dừng trước bước chọn ghế B-01</p>
        <h1 className={styles.panelTitle}>Không thể mở giữ ghế cho lựa chọn này</h1>
        <p className={styles.bodyCopy}>{data.message}</p>
        {data.issues.length > 0 && (
          <p className={styles.mutedCaption}>
            Mã trạng thái: {data.issues.join(', ')}
          </p>
        )}
        <div className={styles.actionRow}>
          {needsAuthOrVerification && (
            <Link href={needsVerification ? verificationHref : loginHref} className={styles.btnPrimary}>
              {needsVerification ? 'Xác minh email' : 'Đăng nhập'}
            </Link>
          )}
          <Link href="/" className={needsAuthOrVerification ? styles.btnSecondary : styles.btnPrimary}>
            Về trang khám phá phim
          </Link>
          <Link href="/cinemas" className={styles.btnSecondary}>
            Xem danh sách rạp
          </Link>
        </div>
      </div>
    </div>
  );
}
