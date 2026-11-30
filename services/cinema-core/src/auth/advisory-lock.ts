import type pg from 'pg';

export type DbQueryExecutor = Pick<pg.PoolClient, 'query'>;

/**
 * Shared PostgreSQL advisory transaction lock across Core revocation consumers, backfill workers,
 * AND booking/payment handlers (CREATE_HOLD / CREATE_ORDER / CREATE_PAYMENT_INTENT) per §9.14.15 & R5.
 * Serializes even the user's first-ever revocation row creation.
 */
export async function acquireUserRevocationAdvisoryLock(
  tx: DbQueryExecutor,
  userId: string
): Promise<void> {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('core_identity_revocations:' || $1::text, 0))`,
    [userId]
  );
}
