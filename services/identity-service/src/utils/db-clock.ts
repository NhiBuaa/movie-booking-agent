import type pg from 'pg';

export interface SessionDeadlineRow {
  expires_at: Date;
  idle_expires_at: Date;
  absolute_expires_at: Date;
}

/**
 * Samples authoritative verification/commit time on the active DB client AFTER locks have been acquired.
 * When a test clock callback is supplied, evaluates `now()` at this exact stage instead of reusing a frozen request-entry timestamp.
 */
export async function sampleAuthoritativeNow(
  client: Pick<pg.PoolClient, 'query'>,
  now?: () => Date
): Promise<Date> {
  if (now) {
    return now();
  }
  const res = await client.query<{ tx_now: Date }>('SELECT clock_timestamp() AS "tx_now"');
  return res.rows[0]!.tx_now;
}

/**
 * Checks whether a locked session row has expired at the authoritative post-lock timestamp.
 * Boundary semantics: valid strictly before (`at < deadline`), expired at exact boundary and after (`at >= deadline`).
 */
export function isSessionExpiredAt(session: SessionDeadlineRow, at: Date): boolean {
  const atMs = at.getTime();
  return (
    atMs >= session.expires_at.getTime() ||
    atMs >= session.idle_expires_at.getTime() ||
    atMs >= session.absolute_expires_at.getTime()
  );
}
