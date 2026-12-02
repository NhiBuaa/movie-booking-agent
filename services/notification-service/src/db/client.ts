import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';

export type NotificationDb = ReturnType<typeof drizzle<typeof schema>>;

export function createNotificationDb(databaseUrl: string, maxConnections = 10): {
  pool: pg.Pool;
  db: NotificationDb;
} {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: maxConnections,
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}
