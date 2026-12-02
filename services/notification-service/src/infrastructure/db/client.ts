import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';

export type NotificationDb = ReturnType<typeof drizzle<typeof schema>>;

export function createNotificationDb(databaseUrl: string, maxConnections = 10): {
  pool: pg.Pool;
  db: NotificationDb;
} {
  const connectionUrl = new URL(databaseUrl);
  const existingOptions = connectionUrl.searchParams.get('options');
  connectionUrl.searchParams.set(
    'options',
    [existingOptions, '-c search_path=password_recovery'].filter(Boolean).join(' ')
  );
  const pool = new pg.Pool({
    connectionString: connectionUrl.toString(),
    max: maxConnections,
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}
