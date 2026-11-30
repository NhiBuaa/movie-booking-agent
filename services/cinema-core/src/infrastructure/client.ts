import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './revocations.schema.ts';

export type CinemaCoreDb = ReturnType<typeof drizzle<typeof schema>>;

export function createCinemaCoreDb(databaseUrl: string, maxConnections = 10): {
  pool: pg.Pool;
  db: CinemaCoreDb;
} {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: maxConnections,
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}
