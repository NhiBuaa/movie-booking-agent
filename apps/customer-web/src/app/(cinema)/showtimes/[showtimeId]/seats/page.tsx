import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { normalizeSeatRouteQueryValue } from '@platform/contracts';
import { SeatSelectionView } from '@/features/booking/components/SeatSelectionView';
import { isBookingCoreFeatureEnabled } from '@/server/booking-core-client.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Chọn ghế theo suất chiếu | CINORAGENT',
  description: 'Chọn ghế xem phim phòng chiếu IMAX Laser, giữ chỗ 300 giây trực tiếp từ Cinema Core API.',
};

interface ShowtimeSeatsPageProps {
  params: Promise<{
    showtimeId: string;
  }>;
  searchParams: Promise<{
    movie?: string | string[];
    cinema?: string | string[];
    time?: string | string[];
  }>;
}

export default async function ShowtimeSeatsPage({ params, searchParams }: ShowtimeSeatsPageProps) {
  const { showtimeId } = await params;
  const sp = await searchParams;
  if (!normalizeSeatRouteQueryValue('showtimeId', showtimeId)) notFound();

  return (
    <SeatSelectionView
      initialMovieId={normalizeSeatRouteQueryValue('movie', sp.movie)}
      initialShowtimeId={showtimeId}
      coreBookingEnabled={isBookingCoreFeatureEnabled()}
    />
  );
}
