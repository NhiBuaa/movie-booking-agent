import React from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { VerifiedSelectionGateView } from '@/features/discovery/components/VerifiedSelectionGateView.tsx';
import { resolveDiscoveryScope } from '@/server/discovery-client.ts';
import { loadSeatBoundaryData } from '@/server/discovery-public.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Xác minh phim và suất chiếu | Cinora',
};

interface BookingMovieSeatsPageProps {
  params: Promise<{ movieId: string }>;
  searchParams: Promise<{ showtimeId?: string; cinemaId?: string }>;
}

export default async function BookingMovieSeatsBoundaryPage({
  params,
  searchParams,
}: BookingMovieSeatsPageProps) {
  const { movieId } = await params;
  const { showtimeId, cinemaId } = await searchParams;

  const h = await headers();
  const cookie = h.get('cookie');
  const host = h.get('host') ?? '127.0.0.1:3000';
  const proto = h.get('x-forwarded-proto') ?? 'http';
  const req = new Request(`${proto}://${host}/booking/${encodeURIComponent(movieId)}/seats`, {
    headers: cookie ? { cookie } : undefined,
  });

  const scope = await resolveDiscoveryScope(req);
  const data = await loadSeatBoundaryData({
    showtimeId,
    movieId,
    cinemaId,
    scope,
  });

  return <VerifiedSelectionGateView data={data} />;
}
