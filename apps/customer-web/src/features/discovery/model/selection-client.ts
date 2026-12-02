'use client';

import type { SelectionResult } from '@platform/contracts';

export interface SelectionNavigationInput {
  movieId: string;
  cinemaId: string;
  showtimeId: string;
  expectedBasePriceVnd?: number | null;
  seenOfferRevision?: number;
  seatHref?: string;
  activePersonalizationMode?: 'ON' | 'OFF';
  format?: string;
}

export type SelectionNavigationOutcome =
  | { ok: true; href: string; result: SelectionResult }
  | { ok: false; message: string };

export function buildSeatBoundaryHref(params: {
  movieId: string;
  cinemaId: string;
  showtimeId: string;
  expectedBasePriceVnd?: number | null;
  seenOfferRevision?: number;
}): string {
  const qs = new URLSearchParams({
    movieId: params.movieId,
    cinemaId: params.cinemaId,
  });
  if (
    params.expectedBasePriceVnd !== undefined &&
    params.expectedBasePriceVnd !== null &&
    Number.isFinite(params.expectedBasePriceVnd)
  ) {
    qs.set('expectedPrice', String(Math.trunc(params.expectedBasePriceVnd)));
  }
  if (params.seenOfferRevision !== undefined && Number.isFinite(params.seenOfferRevision)) {
    qs.set('offerRevision', String(Math.trunc(params.seenOfferRevision)));
  }
  return `/showtimes/${encodeURIComponent(params.showtimeId)}/seats?${qs.toString()}`;
}

export async function verifyShowtimeSelection(
  input: SelectionNavigationInput,
): Promise<SelectionNavigationOutcome> {
  try {
    if (input.activePersonalizationMode === 'ON') {
      void fetch('/api/discovery/signals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          signalType: 'SHOWTIME_SELECT',
          movieId: input.movieId,
          cinemaId: input.cinemaId,
          ...(input.format ? { format: input.format } : {}),
        }),
      }).catch(() => {});
    }

    const res = await fetch('/api/discovery/selection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        movieId: input.movieId,
        cinemaId: input.cinemaId,
        showtimeId: input.showtimeId,
        ...(input.expectedBasePriceVnd !== undefined && input.expectedBasePriceVnd !== null
          ? { expectedBasePriceVnd: input.expectedBasePriceVnd }
          : {}),
        ...(input.seenOfferRevision !== undefined
          ? { seenOfferRevision: input.seenOfferRevision }
          : {}),
      }),
    });

    const json = (await res.json().catch(() => null)) as {
      success?: boolean;
      data?: SelectionResult;
      error?: { message?: string; details?: SelectionResult };
    } | null;

    if (!res.ok || !json?.success || !json.data?.eligibleForBooking) {
      return {
        ok: false,
        message:
          json?.error?.details?.nextStep?.message ??
          json?.error?.message ??
          'Suất chiếu vừa thay đổi trạng thái hoặc không còn mở đặt.',
      };
    }

    const href =
      input.seatHref ??
      buildSeatBoundaryHref({
        movieId: input.movieId,
        cinemaId: input.cinemaId,
        showtimeId: input.showtimeId,
        expectedBasePriceVnd:
          json.data.showtime?.basePriceVnd ?? input.expectedBasePriceVnd,
        seenOfferRevision:
          json.data.offerRevision ?? input.seenOfferRevision,
      });

    return { ok: true, href, result: json.data };
  } catch {
    return {
      ok: false,
      message: 'Không thể xác minh suất chiếu ngay lúc này. Vui lòng thử lại.',
    };
  }
}
