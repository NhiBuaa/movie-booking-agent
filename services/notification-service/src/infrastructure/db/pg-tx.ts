import type pg from 'pg';

/**
 * Executes `fn` inside a single PostgreSQL transaction using one pool client:
 * - Always rolls back on any thrown error BEFORE releasing.
 * - If `ROLLBACK` itself fails, passes the error to `client.release(rbErr)` so
 *   `pg.Pool` destroys the corrupted connection instead of returning it to idle.
 */
export async function runInPgTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let rollbackErr: Error | boolean | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : true;
    }
    throw err;
  } finally {
    client.release(rollbackErr);
  }
}
