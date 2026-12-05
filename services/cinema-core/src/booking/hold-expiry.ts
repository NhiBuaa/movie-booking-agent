import crypto from 'node:crypto';
import type pg from 'pg';
import type { Redis } from 'ioredis';

export const REDIS_SEAT_LEASE_MS = 1500;

interface RedisSeatAttempt {
  keys: string[];
  token: string;
  expiresAt: number;
}

type SeatCoordinationResult =
  | { kind: 'ACQUIRED'; attempt: RedisSeatAttempt }
  | { kind: 'BUSY' | 'RETRY' | 'UNAVAILABLE' | 'RECONCILED' };

const RELEASE_IF_OWNER = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

const READ_OWNER_TTL = `
  local owner = redis.call('GET', KEYS[1])
  if not owner then return 0 end
  if owner ~= ARGV[1] then return -1 end
  return math.max(0, redis.call('PTTL', KEYS[1]))
`;

export async function releaseRedisSeatFastLocks(redis: Redis, attempt: RedisSeatAttempt): Promise<void> {
  await Promise.allSettled(attempt.keys.map((key) => redis.eval(RELEASE_IF_OWNER, 1, key, attempt.token)));
}

// Probe one writer at a time. A fallback already admitted keeps its PostgreSQL path.
const recheckingWriters = new WeakMap<Redis, { probing: boolean; firstSuccessAt: number | null }>();

async function redisSeatWriterReady(redis: Redis, ttlMs: number): Promise<boolean> {
  if (redis.status !== 'ready') {
    recheckingWriters.set(redis, { probing: false, firstSuccessAt: null });
    return false;
  }

  const recovery = recheckingWriters.get(redis);
  if (!recovery) return true;
  if (recovery.probing) return false;

  recovery.probing = true;
  try {
    const token = crypto.randomUUID();
    const key = `booking:fastlock-probe:${token}`;
    const acquired = await redis.set(key, token, 'PX', ttlMs, 'NX');
    if (acquired !== 'OK' || await redis.eval(RELEASE_IF_OWNER, 1, key, token) !== 1) {
      recovery.firstSuccessAt = null;
      return false;
    }

    const now = performance.now();
    if (recheckingWriters.get(redis) !== recovery || redis.status !== 'ready') return false;
    if (recovery.firstSuccessAt !== null && now - recovery.firstSuccessAt < ttlMs) {
      recheckingWriters.delete(redis);
      return true;
    }
    recovery.firstSuccessAt = now;
    return false;
  } catch {
    recovery.firstSuccessAt = null;
    return false;
  } finally {
    recovery.probing = false;
  }
}

async function confirmSeatAttempt(
  redis: Redis,
  attempt: RedisSeatAttempt
): Promise<'OWNED' | 'BUSY' | 'RETRY' | 'UNAVAILABLE'> {
  const checks = await Promise.allSettled(attempt.keys.map(async (key) => {
    const started = performance.now();
    const ttl = await redis.eval(READ_OWNER_TTL, 1, key, attempt.token);
    if (typeof ttl !== 'number') throw new TypeError('Invalid Redis seat ownership reply.');
    return { ttl, expiresAt: started + ttl };
  }));
  if (checks.some((check) => check.status === 'fulfilled' && check.value.ttl === -1)) return 'BUSY';
  if (checks.some((check) => check.status === 'rejected')) return 'UNAVAILABLE';
  for (const check of checks) {
    if (check.status !== 'fulfilled' || check.value.ttl <= 0) return 'RETRY';
    attempt.expiresAt = Math.min(attempt.expiresAt, check.value.expiresAt);
  }
  return performance.now() < attempt.expiresAt ? 'OWNED' : 'RETRY';
}

/** Redis coordinates one attempt only. PostgreSQL owns allocations and the write fence. */
export async function tryAcquireRedisSeatFastLocks(
  redis: Redis,
  showtimeId: string,
  seatIds: readonly string[],
  ttlMs = REDIS_SEAT_LEASE_MS,
  reconcileOperation?: () => Promise<boolean>,
  deadline = Infinity
): Promise<SeatCoordinationResult> {
  if (performance.now() >= deadline) return { kind: 'RETRY' };
  if (!await redisSeatWriterReady(redis, ttlMs)) return { kind: 'UNAVAILABLE' };

  const sorted = [...seatIds].sort((a, b) => a.localeCompare(b));
  const attempt = {
    keys: [] as string[],
    token: crypto.randomUUID(),
    expiresAt: Math.min(performance.now() + ttlMs, deadline),
  };
  let acquired = false;
  try {
    for (const seatId of sorted) {
      if (performance.now() >= attempt.expiresAt) return { kind: 'RETRY' };
      const key = `booking:fastlock:${showtimeId}:${seatId}`;
      attempt.keys.push(key);
      let reply: string | null;
      try {
        reply = await redis.set(key, attempt.token, 'PX', ttlMs, 'NX');
      } catch {
        // A lost reply can hide a successful SET. Check the operation before touching the next seat.
        if (!reconcileOperation) return { kind: 'RETRY' };
        if (await reconcileOperation()) return { kind: 'RECONCILED' };
        if (performance.now() >= attempt.expiresAt) return { kind: 'RETRY' };
        const ownership = await confirmSeatAttempt(redis, attempt);
        if (ownership === 'UNAVAILABLE') {
          recheckingWriters.set(redis, { probing: false, firstSuccessAt: null });
        }
        if (ownership !== 'OWNED') return { kind: ownership };
        continue;
      }
      if (reply !== 'OK') {
        attempt.keys.pop();
        return { kind: 'BUSY' };
      }
    }
    if (performance.now() >= attempt.expiresAt) return { kind: 'RETRY' };
    acquired = true;
    return { kind: 'ACQUIRED', attempt };
  } finally {
    if (!acquired) await releaseRedisSeatFastLocks(redis, attempt);
  }
}

/**
 * Transitions already-expired ACTIVE holds belonging to a subject inside an active write tx
 * before checking the 1-ACTIVE-hold-per-account invariant or reclaiming seats.
 */
export async function reclaimExpiredSubjectHoldTx(
  tx: pg.PoolClient,
  subjectUserId: string
): Promise<{ reclaimedHoldIds: string[]; preservedAmbiguousOrders: number }> {
  const expiredHolds = await tx.query<{ hold_id: string }>(
    `SELECT hold_id
     FROM booking_seat_holds
     WHERE subject_user_id = $1::uuid
       AND status = 'ACTIVE'
       AND expires_at <= clock_timestamp()
     FOR UPDATE`,
    [subjectUserId]
  );

  const reclaimedHoldIds: string[] = [];
  let preservedAmbiguousOrders = 0;

  for (const row of expiredHolds.rows) {
    await tx.query(
      `UPDATE booking_seat_holds
       SET status = 'EXPIRED'
       WHERE hold_id = $1 AND status = 'ACTIVE'`,
      [row.hold_id]
    );

    await tx.query(
      `DELETE FROM booking_showtime_seat_allocations
       WHERE hold_id = $1 AND allocation_type = 'HOLD'`,
      [row.hold_id]
    );

    const ambigCheck = await tx.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
       FROM booking_order_purchase_operations p
       JOIN booking_orders o ON o.order_id = p.order_id
       WHERE o.hold_id = $1
         AND p.branch = 'POSITIVE'
         AND p.status IN ('PROCESSING', 'AMBIGUOUS')`,
      [row.hold_id]
    );
    const hasPositiveAmbiguous = Number(ambigCheck.rows[0]?.cnt ?? '0') > 0;
    if (hasPositiveAmbiguous) {
      preservedAmbiguousOrders += 1;
    } else {
      await tx.query(
        `UPDATE booking_orders o
         SET order_status = 'EXPIRED', updated_at = clock_timestamp()
         WHERE o.hold_id = $1
           AND o.order_status = 'OPEN'
           AND NOT EXISTS (
             SELECT 1 FROM booking_order_purchase_operations p
             WHERE p.order_id = o.order_id
               AND p.status IN ('PROCESSING', 'AMBIGUOUS')
           )`,
        [row.hold_id]
      );

      const relVouchers = await tx.query<{ voucher_id: string }>(
        `UPDATE booking_order_voucher_reservations r
         SET status = 'EXPIRED', updated_at = clock_timestamp()
         FROM booking_orders o
         WHERE o.hold_id = $1
           AND r.order_id = o.order_id
           AND r.status = 'RESERVED'
         RETURNING r.voucher_id`,
        [row.hold_id]
      );
      for (const v of relVouchers.rows) {
        await tx.query(
          `UPDATE booking_vouchers
           SET reserved_count = GREATEST(0, reserved_count - 1)
           WHERE voucher_id = $1`,
          [v.voucher_id]
        );
      }
    }

    reclaimedHoldIds.push(row.hold_id);
  }

  return { reclaimedHoldIds, preservedAmbiguousOrders };
}

/**
 * Background expiry sweep obeying the exact same DB invariants as inline reclamation:
 * expires stale ACTIVE quotes/holds, deletes expired HOLD allocations only (never TICKET),
 * and preserves orders with in-flight or AMBIGUOUS POSITIVE purchase operations for reconciliation.
 */
export async function sweepExpiredHoldsAndQuotes(
  pool: pg.Pool,
  batchLimit = 100
): Promise<{
  expiredHoldsCount: number;
  expiredQuotesCount: number;
  preservedAmbiguousOrders: number;
}> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const quoteRes = await client.query<{ quote_id: string }>(
      `UPDATE booking_quotes
       SET status = 'EXPIRED'
       WHERE quote_id IN (
         SELECT quote_id FROM booking_quotes
         WHERE status = 'ACTIVE' AND expires_at <= clock_timestamp()
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING quote_id`,
      [batchLimit]
    );

    const holdRows = await client.query<{ hold_id: string }>(
      `SELECT hold_id
       FROM booking_seat_holds
       WHERE status = 'ACTIVE' AND expires_at <= clock_timestamp()
       ORDER BY expires_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchLimit]
    );

    let expiredHoldsCount = 0;
    let preservedAmbiguousOrders = 0;

    for (const row of holdRows.rows) {
      await client.query(
        `UPDATE booking_seat_holds
         SET status = 'EXPIRED'
         WHERE hold_id = $1 AND status = 'ACTIVE'`,
        [row.hold_id]
      );
      await client.query(
        `DELETE FROM booking_showtime_seat_allocations
         WHERE hold_id = $1 AND allocation_type = 'HOLD'`,
        [row.hold_id]
      );

      const ambig = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM booking_order_purchase_operations p
         JOIN booking_orders o ON o.order_id = p.order_id
         WHERE o.hold_id = $1
           AND p.branch = 'POSITIVE'
           AND p.status IN ('PROCESSING', 'AMBIGUOUS')`,
        [row.hold_id]
      );
      if (Number(ambig.rows[0]?.cnt ?? '0') > 0) {
        preservedAmbiguousOrders += 1;
      } else {
        await client.query(
          `UPDATE booking_orders o
           SET order_status = 'EXPIRED', updated_at = clock_timestamp()
           WHERE o.hold_id = $1
             AND o.order_status = 'OPEN'
             AND NOT EXISTS (
               SELECT 1 FROM booking_order_purchase_operations p
               WHERE p.order_id = o.order_id
                 AND p.status IN ('PROCESSING', 'AMBIGUOUS')
             )`,
          [row.hold_id]
        );
      }
      expiredHoldsCount += 1;
    }

    await client.query('COMMIT');
    return {
      expiredHoldsCount,
      expiredQuotesCount: quoteRes.rowCount ?? 0,
      preservedAmbiguousOrders,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
