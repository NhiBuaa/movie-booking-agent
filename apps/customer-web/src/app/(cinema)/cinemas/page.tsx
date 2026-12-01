import React from 'react';
import type { Metadata } from 'next';
import { CinemaDirectoryView } from '@/features/cinemas/components/CinemaDirectoryView.tsx';
import { mapCinemaDirectoryToViewProps } from '@/features/discovery/model/owner-mappers.ts';
import { DiscoveryStatusBanner } from '@/features/discovery/components/DiscoveryStatusBanner.tsx';
import { loadCinemaDirectoryData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Hệ thống cụm rạp Cinora | Khám phá rạp chiếu',
  description: 'Danh sách cụm rạp chiếu phim và định dạng phòng chiếu trực tuyến.',
};

export default async function CinemasDirectoryPage() {
  const data = await loadCinemaDirectoryData();
  const initialCinemas = mapCinemaDirectoryToViewProps(data);

  return (
    <>
      <DiscoveryStatusBanner issues={data.issues} />
      <CinemaDirectoryView initialCinemas={initialCinemas} />
    </>
  );
}
