import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { mapMovieDetailToViewProps } from '@/features/discovery/model/owner-mappers';
import { WriteReviewView } from '@/features/movie-details/components/WriteReviewView';
import { resolveDiscoveryScope } from '@/server/discovery-client';
import { loadMovieDetailData } from '@/server/discovery-public';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Viết đánh giá & Cảm nhận phim | CINORAGENT',
  description:
    'Đánh giá số sao và chia sẻ cảm nhận về bộ phim với cộng đồng điện ảnh CineMember.',
};

interface MovieReviewPageProps {
  params: Promise<{
    movieId: string;
  }>;
}

export default async function MovieReviewPage({ params }: MovieReviewPageProps) {
  const { movieId } = await params;
  const h = await headers();
  const cookie = h.get('cookie');
  const host = h.get('host') ?? '127.0.0.1:3000';
  const proto = h.get('x-forwarded-proto') ?? 'http';
  const req = new Request(
    `${proto}://${host}/movies/${encodeURIComponent(movieId)}/review`,
    { headers: cookie ? { cookie } : undefined },
  );

  const scope = await resolveDiscoveryScope(req);
  const data = await loadMovieDetailData(movieId, scope);

  if (data.catalogStatus === 'NOT_FOUND') {
    notFound();
  }

  const mapped = mapMovieDetailToViewProps(data);
  if (!mapped.movie) {
    return (
      <main className={panelStyles.pageContainerNarrow}>
        <div className={panelStyles.panelCardDanger}>
          <p className={panelStyles.eyebrowDanger}>Catalog tạm thời gián đoạn</p>
          <h1 className={panelStyles.panelTitle}>
            Chưa thể xác minh thông tin phim để viết đánh giá
          </h1>
          <p className={panelStyles.bodyCopy}>
            Hệ thống không dùng dữ liệu mẫu thay thế khi dịch vụ Catalog chưa sẵn sàng.
          </p>
          <div className={panelStyles.actionRow}>
            <Link href="/" className={panelStyles.btnPrimary}>
              Về trang khám phá phim
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return <WriteReviewView movie={mapped.movie} />;
}
