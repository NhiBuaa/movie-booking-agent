import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CinemaDetailView } from '@/features/cinemas/components/CinemaDetailView.tsx';
import { getCinemaSchedule, getCinemaVenue } from '@/server/catalog-adapter.ts';

interface CinemaDetailPageProps {
  params: Promise<{
    cinemaId: string;
  }>;
}

export async function generateMetadata({ params }: CinemaDetailPageProps): Promise<Metadata> {
  const { cinemaId } = await params;
  const cinema = getCinemaVenue(cinemaId);

  if (!cinema) {
    return {
      title: 'Không tìm thấy rạp chiếu | CINORAGENT',
    };
  }

  return {
    title: `${cinema.name} — Chi tiết rạp & Lịch chiếu | CINORAGENT`,
    description: `Thông tin rạp và lịch chiếu được công bố tại ${cinema.name}.`,
  };
}

export default async function CinemaDetailPage({ params }: CinemaDetailPageProps) {
  const { cinemaId } = await params;
  const cinema = getCinemaVenue(cinemaId);

  if (!cinema) {
    notFound();
  }

  return <CinemaDetailView cinema={cinema} schedule={getCinemaSchedule(cinema.id)} />;
}
