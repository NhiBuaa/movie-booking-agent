import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { MovieTrailersView } from '@/features/movie-details/components/MovieTrailersView.tsx';
import { mapMovieDetailToViewProps } from '@/features/discovery/model/owner-mappers.ts';
import { DiscoveryStatusBanner } from '@/features/discovery/components/DiscoveryStatusBanner.tsx';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';
import { loadMovieDetailData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

interface MovieTrailersPageProps {
  params: Promise<{ movieId: string }>;
}

export async function generateMetadata({
  params,
}: MovieTrailersPageProps): Promise<Metadata> {
  const { movieId } = await params;
  const data = await loadMovieDetailData(movieId);
  if (!data.movie) return { title: 'Trailer & Clip | Cinora' };
  return {
    title: `${data.movie.title} — Trailer & Teaser | Cinora`,
  };
}

export default async function MovieTrailersPage({ params }: MovieTrailersPageProps) {
  const { movieId } = await params;
  const data = await loadMovieDetailData(movieId);
  if (data.catalogStatus === 'NOT_FOUND') {
    notFound();
  }
  const { movie, videos } = mapMovieDetailToViewProps(data);
  if (!movie) {
    return (
      <main className={panelStyles.pageContainer}>
        <DiscoveryStatusBanner
          issues={data.issues}
          title="Không thể tải trailer từ Catalog"
        />
      </main>
    );
  }

  return (
    <>
      <DiscoveryStatusBanner issues={data.issues} />
      <MovieTrailersView movie={movie} videos={videos} />
    </>
  );
}
