import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { MovieDetailsView } from '@/features/movie-details/components/MovieDetailsView.tsx';
import { mapMovieDetailToViewProps } from '@/features/discovery/model/owner-mappers.ts';
import { DiscoveryStatusBanner } from '@/features/discovery/components/DiscoveryStatusBanner.tsx';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';
import { loadMovieDetailData, loadSignalPersonalization } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

interface MovieDetailsPageProps {
  params: Promise<{ movieId: string }>;
}

export async function generateMetadata({
  params,
}: MovieDetailsPageProps): Promise<Metadata> {
  const { movieId } = await params;
  const data = await loadMovieDetailData(movieId);
  if (!data.movie) {
    return { title: 'Thông tin phim | Cinora' };
  }
  return {
    title: `${data.movie.title} | Cinora`,
    description: data.movie.synopsis ?? `Khám phá lịch chiếu và thông tin phim ${data.movie.title}.`,
  };
}

export default async function MovieDetailsPage({ params }: MovieDetailsPageProps) {
  const { movieId } = await params;
  const [data, personalization] = await Promise.all([
    loadMovieDetailData(movieId), loadSignalPersonalization(),
  ]);

  if (data.catalogStatus === 'NOT_FOUND') {
    notFound();
  }

  const { movie } = mapMovieDetailToViewProps(data);
  if (!movie) {
    return (
      <main className={panelStyles.pageContainer}>
        <DiscoveryStatusBanner
          issues={data.issues}
          title="Không thể tải chi tiết phim từ Catalog"
        />
      </main>
    );
  }

  return (
    <>
      <DiscoveryStatusBanner issues={data.issues} />
      <MovieDetailsView
        movie={movie}
        personalization={personalization}
        communityStatus={
          data.communityStatus === 'NOT_FOUND' ? 'DEGRADED' : data.communityStatus
        }
      />
    </>
  );
}
