import type pg from 'pg';

export interface ClaimSeatsResult {
  claimedAll: boolean;
  claimedSeatIds: string[];
  missingSeatIds: string[];
}

/**
 * Atomically claims all requested physical seats for a showtime in canonical sorted order.
 * Reclaims expired HOLD allocations safely via ON CONFLICT WHERE without overwriting TICKET rows.
 */
export async function claimSeatsAtomicForHoldTx(
  tx: pg.PoolClient,
  params: {
    showtimeId: string;
    holdId: string;
    seatIds: readonly string[];
    holdExpiresAt: Date;
  }
): Promise<ClaimSeatsResult> {
  const sortedSeats = [...params.seatIds].sort((a, b) => a.localeCompare(b));
  const res = await tx.query<{ seat_id: string }>(
    `INSERT INTO booking_showtime_seat_allocations (
       showtime_id, seat_id, allocation_type, hold_id, ticket_id, expires_at, updated_at
     )
     SELECT $1, s.seat_id, 'HOLD', $2, NULL, $3, clock_timestamp()
     FROM unnest($4::varchar[]) AS s(seat_id)
     ORDER BY s.seat_id ASC
     ON CONFLICT (showtime_id, seat_id) DO UPDATE
       SET allocation_type = 'HOLD',
           hold_id = EXCLUDED.hold_id,
           ticket_id = NULL,
           expires_at = EXCLUDED.expires_at,
           updated_at = clock_timestamp()
     WHERE booking_showtime_seat_allocations.allocation_type = 'HOLD'
       AND booking_showtime_seat_allocations.expires_at <= clock_timestamp()
     RETURNING seat_id`,
    [params.showtimeId, params.holdId, params.holdExpiresAt, sortedSeats]
  );

  const claimedSet = new Set(res.rows.map((r) => r.seat_id));
  const missingSeatIds = sortedSeats.filter((s) => !claimedSet.has(s));

  return {
    claimedAll: missingSeatIds.length === 0,
    claimedSeatIds: res.rows.map((r) => r.seat_id),
    missingSeatIds,
  };
}

export async function releaseHoldAllocationsTx(
  tx: pg.PoolClient,
  holdId: string
): Promise<number> {
  const res = await tx.query(
    `DELETE FROM booking_showtime_seat_allocations
     WHERE hold_id = $1 AND allocation_type = 'HOLD'`,
    [holdId]
  );
  return res.rowCount ?? 0;
}
