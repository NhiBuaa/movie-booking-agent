import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { MovieGalleryView } from '@/features/movie-details/components/MovieGalleryView.tsx';
import { mapMovieDetailToViewProps } from '@/features/discovery/model/owner-mappers.ts';
import { DiscoveryStatusBanner } from '@/features/discovery/components/DiscoveryStatusBanner.tsx';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';
import { loadMovieDetailData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

interface MovieGalleryPageProps {
  params: Promise<{ movieId: string }>;
}

export async function generateMetadata({
  params,
}: MovieGalleryPageProps): Promise<Metadata> {
  const { movieId } = await params;
  const data = await loadMovieDetailData(movieId);
  if (!data.movie) return { title: 'Thư viện ảnh | Cinora' };
  return {
    title: `${data.movie.title} — Thư viện hình ảnh | Cinora`,
  };
}

export default async function MovieGalleryPage({ params }: MovieGalleryPageProps) {
  const { movieId } = await params;
  const data = await loadMovieDetailData(movieId);
  if (data.catalogStatus === 'NOT_FOUND') {
    notFound();
  }
  const { movie, photos } = mapMovieDetailToViewProps(data);
  if (!movie) {
    return (
      <main className={panelStyles.pageContainer}>
        <DiscoveryStatusBanner
          issues={data.issues}
          title="Không thể tải thư viện ảnh từ Catalog"
        />
      </main>
    );
  }

  return (
    <>
      <DiscoveryStatusBanner issues={data.issues} />
      <MovieGalleryView movie={movie} photos={photos} />
    </>
  );
}
