import React from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { normalizeSeatRouteQueryValue } from '@platform/contracts';
import { SeatSelectionView } from '@/features/booking/components/SeatSelectionView';
import { getMovieByIdOrSlug, getShowtimes } from '@/server/catalog-adapter.ts';
import { isBookingCoreFeatureEnabled } from '@/server/booking-core-client.ts';
import { VerifiedSelectionGateView } from '@/features/discovery/components/VerifiedSelectionGateView.tsx';
import { requiresOwnerBackedSeatSelection, resolveDiscoveryScope } from '@/server/discovery-client.ts';
import { loadSeatBoundaryData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Chọn ghế xem phim | CINORAGENT',
  description: 'Chọn ghế xem phim phòng chiếu IMAX Laser, giữ chỗ 300 giây trực tiếp từ Cinema Core API.',
};

interface BookingMovieSeatsPageProps {
  params: Promise<{ movieId: string }>;
  searchParams: Promise<{
    showtimeId?: string | string[];
    cinemaId?: string | string[];
    expectedPrice?: string | string[];
    offerRevision?: string | string[];
    cinema?: string | string[];
    time?: string | string[];
  }>;
}

export default async function BookingMovieSeatsBoundaryPage({
  params,
  searchParams,
}: BookingMovieSeatsPageProps) {
  const { movieId } = await params;
  const sp = await searchParams;
  const showtimeId = normalizeSeatRouteQueryValue('showtimeId', sp.showtimeId);
  if (sp.showtimeId !== undefined && !showtimeId) notFound();
  const cinemaId = normalizeSeatRouteQueryValue('cinemaId', sp.cinemaId);
  const legacyCinema = normalizeSeatRouteQueryValue('cinema', sp.cinema);
  const requiresDiscovery = requiresOwnerBackedSeatSelection()
    || sp.expectedPrice !== undefined || sp.offerRevision !== undefined;
  if (!requiresDiscovery) {
    const movieSlug = getMovieByIdOrSlug(movieId)?.slug ?? movieId;
    const defaultSlot = showtimeId ? undefined : getShowtimes({ movieId: movieSlug, cinemaId: legacyCinema ?? cinemaId })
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
  if (sp.cinemaId !== undefined && !cinemaId) notFound();
  const { expectedPrice, offerRevision } = sp;
  const parsedPrice =
    typeof expectedPrice === 'string' && /^\d+$/.test(expectedPrice) ? Number.parseInt(expectedPrice, 10) : undefined;
  const parsedRev =
    typeof offerRevision === 'string' && /^\d+$/.test(offerRevision) ? Number.parseInt(offerRevision, 10) : undefined;

  const qs = new URLSearchParams();
  if (showtimeId) qs.set('showtimeId', showtimeId);
  if (cinemaId) qs.set('cinemaId', cinemaId);
  const returnToPath = `/booking/${encodeURIComponent(movieId)}/seats${qs.toString() ? `?${qs.toString()}` : ''}`;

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
