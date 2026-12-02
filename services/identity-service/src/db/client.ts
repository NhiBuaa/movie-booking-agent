import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';

export type IdentityDb = ReturnType<typeof drizzle<typeof schema>>;

const trackedPoolClients = new WeakMap<pg.Pool, Set<pg.PoolClient>>();

/**
 * Registers `connect` / `remove` listeners so `closePoolAndWait` can wait until
 * all tracked client sockets actually finish closing on PostgreSQL.
 */
export function trackPoolClients(pool: pg.Pool): pg.Pool {
  if (trackedPoolClients.has(pool)) {
    return pool;
  }
  const clients = new Set<pg.PoolClient>();
  trackedPoolClients.set(pool, clients);
  pool.on('connect', (client) => {
    clients.add(client);
  });
  pool.on('remove', (client) => {
    clients.delete(client);
  });
  return pool;
}

/**
 * Waits for `pool.end()` AND every tracked client's `remove` event (emitted once
 * the underlying TCP stream closes) because `pg-pool.end()` resolves early.
 */
export async function closePoolAndWait(pool: pg.Pool): Promise<void> {
  const clients = trackedPoolClients.get(pool);
  if (!clients || clients.size === 0) {
    await pool.end();
    return;
  }

  let onRemove: (() => void) | undefined;
  const waitUntilDrained = new Promise<void>((resolve) => {
    onRemove = () => {
      if (clients.size === 0) {
        resolve();
      }
    };
    pool.on('remove', onRemove);
  });

  try {
    await pool.end();
    if (clients.size > 0) {
      await waitUntilDrained;
    }
  } finally {
    if (onRemove) {
      pool.off('remove', onRemove);
    }
  }
}

export function createIdentityDb(databaseUrl: string, maxConnections = 10): {
  pool: pg.Pool;
  db: IdentityDb;
} {
  const pool = trackPoolClients(
    new pg.Pool({
      connectionString: databaseUrl,
      max: maxConnections,
    })
  );

  const db = drizzle(pool, { schema });
  return { pool, db };
}
