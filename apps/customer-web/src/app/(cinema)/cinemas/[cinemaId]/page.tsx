import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CinemaDetailView } from '@/features/cinemas/components/CinemaDetailView.tsx';
import { mapCinemaDetailToViewProps } from '@/features/discovery/model/owner-mappers.ts';
import { DiscoveryStatusBanner } from '@/features/discovery/components/DiscoveryStatusBanner.tsx';
import panelStyles from '@/features/discovery/styles/discovery-panels.module.css';
import { loadCinemaDetailData, loadSignalPersonalization } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

interface CinemaDetailPageProps {
  params: Promise<{ cinemaId: string }>;
}

export async function generateMetadata({
  params,
}: CinemaDetailPageProps): Promise<Metadata> {
  const { cinemaId } = await params;
  const data = await loadCinemaDetailData(cinemaId);
  if (!data.cinema) {
    return { title: 'Chi tiết cụm rạp | Cinora' };
  }
  return {
    title: `${data.cinema.name} | Hệ thống rạp Cinora`,
    description: `Lịch chiếu và thông tin cụm rạp ${data.cinema.name} (${data.cinema.address}).`,
  };
}

export default async function CinemaDetailPage({ params }: CinemaDetailPageProps) {
  const { cinemaId } = await params;
  const [data, personalization] = await Promise.all([
    loadCinemaDetailData(cinemaId), loadSignalPersonalization(),
  ]);

  if (data.coreStatus === 'NOT_FOUND') {
    notFound();
  }

  const cinema = mapCinemaDetailToViewProps(data);
  if (!cinema) {
    return (
      <main className={panelStyles.pageContainer}>
        <DiscoveryStatusBanner
          issues={data.issues}
          title="Không thể tải dữ liệu cụm rạp"
        />
      </main>
    );
  }

  return (
    <>
      <DiscoveryStatusBanner issues={data.issues} />
      <CinemaDetailView cinema={cinema} personalization={personalization} />
    </>
  );
}
