import React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { normalizeSeatRouteQueryValue } from '@platform/contracts';
import { SeatSelectionView } from '@/features/booking/components/SeatSelectionView';
import { getMovieByIdOrSlug, getShowtimes } from '@/server/catalog-adapter.ts';
import { isBookingCoreFeatureEnabled } from '@/server/booking-core-client.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Chọn ghế xem phim | CINORAGENT',
  description: 'Chọn ghế xem phim phòng chiếu IMAX Laser, giữ chỗ 300 giây trực tiếp từ Cinema Core API.',
};

interface BookingSeatsPageProps {
  params: Promise<{
    movieId: string;
  }>;
  searchParams: Promise<{
    showtimeId?: string | string[];
    cinema?: string | string[];
    cinemaId?: string | string[];
    time?: string | string[];
  }>;
}

export default async function BookingSeatsPage({ params, searchParams }: BookingSeatsPageProps) {
  const { movieId } = await params;
  const sp = await searchParams;
  const showtimeId = normalizeSeatRouteQueryValue('showtimeId', sp.showtimeId);
  if (sp.showtimeId !== undefined && !showtimeId) notFound();
  const movieSlug = getMovieByIdOrSlug(movieId)?.slug ?? movieId;
  const cinema = normalizeSeatRouteQueryValue('cinema', sp.cinema) ??
    normalizeSeatRouteQueryValue('cinemaId', sp.cinemaId);
  const defaultSlot = showtimeId ? undefined : getShowtimes({ movieId: movieSlug, cinemaId: cinema })
    .flatMap((day) => day.cinemas.flatMap((group) => group.slots))
    .find((slot) => slot.status !== 'sold_out');
  if (!showtimeId && !defaultSlot) notFound();

  return (
    <SeatSelectionView
      initialMovieId={movieSlug}
      initialShowtimeId={showtimeId ?? defaultSlot?.showtimeId}
      coreBookingEnabled={isBookingCoreFeatureEnabled()}
    />
  );
}
