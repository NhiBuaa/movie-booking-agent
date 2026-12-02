import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as revocationsSchema from './revocations.schema.ts';
import * as bookingSchema from './booking.schema.ts';

const schema = {
  ...revocationsSchema,
  ...bookingSchema,
};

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
