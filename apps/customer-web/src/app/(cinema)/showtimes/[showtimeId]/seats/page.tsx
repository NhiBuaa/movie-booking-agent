import React from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { normalizeSeatRouteQueryValue } from '@platform/contracts';
import { SeatSelectionView } from '@/features/booking/components/SeatSelectionView';
import { isBookingCoreFeatureEnabled } from '@/server/booking-core-client.ts';
import { VerifiedSelectionGateView } from '@/features/discovery/components/VerifiedSelectionGateView.tsx';
import { requiresOwnerBackedSeatSelection, resolveDiscoveryScope } from '@/server/discovery-client.ts';
import { loadSeatBoundaryData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Chọn ghế theo suất chiếu | CINORAGENT',
  description: 'Chọn ghế xem phim phòng chiếu IMAX Laser, giữ chỗ 300 giây trực tiếp từ Cinema Core API.',
};

interface ShowtimeSeatsPageProps {
  params: Promise<{ showtimeId: string }>;
  searchParams: Promise<{
    movieId?: string | string[];
    cinemaId?: string | string[];
    expectedPrice?: string | string[];
    offerRevision?: string | string[];
    movie?: string | string[];
    cinema?: string | string[];
    time?: string | string[];
  }>;
}

export default async function ShowtimeSeatsBoundaryPage({
  params,
  searchParams,
}: ShowtimeSeatsPageProps) {
  const { showtimeId } = await params;
  const sp = await searchParams;
  if (!normalizeSeatRouteQueryValue('showtimeId', showtimeId)) notFound();
  const requiresDiscovery = requiresOwnerBackedSeatSelection()
    || sp.expectedPrice !== undefined || sp.offerRevision !== undefined || sp.movieId !== undefined || sp.cinemaId !== undefined;
  if (!requiresDiscovery) {
    return (
      <SeatSelectionView
        initialMovieId={normalizeSeatRouteQueryValue('movie', sp.movie)}
        initialShowtimeId={showtimeId}
        coreBookingEnabled={isBookingCoreFeatureEnabled()}
      />
    );
  }
  const movieId = normalizeSeatRouteQueryValue('movieId', sp.movieId);
  const cinemaId = normalizeSeatRouteQueryValue('cinemaId', sp.cinemaId);
  if ((sp.movieId !== undefined && !movieId) || (sp.cinemaId !== undefined && !cinemaId)) notFound();
  const { expectedPrice, offerRevision } = sp;
  const parsedPrice =
    typeof expectedPrice === 'string' && /^\d+$/.test(expectedPrice) ? Number.parseInt(expectedPrice, 10) : undefined;
  const parsedRev =
    typeof offerRevision === 'string' && /^\d+$/.test(offerRevision) ? Number.parseInt(offerRevision, 10) : undefined;

  const qs = new URLSearchParams();
  if (movieId) qs.set('movieId', movieId);
  if (cinemaId) qs.set('cinemaId', cinemaId);
  const returnToPath = `/showtimes/${encodeURIComponent(showtimeId)}/seats${qs.toString() ? `?${qs.toString()}` : ''}`;

  const incomingHeaders = await headers();
  const req = new Request(new URL(returnToPath, 'http://localhost'), { headers: incomingHeaders });

  const scope = await resolveDiscoveryScope(req);
  const data = await loadSeatBoundaryData({
    showtimeId,
    movieId,
    cinemaId,
    expectedBasePriceVnd: parsedPrice,
    seenOfferRevision: parsedRev,
    returnToPath,
    scope,
  });

  return <VerifiedSelectionGateView data={data} />;
}
