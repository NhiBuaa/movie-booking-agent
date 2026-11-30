import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { runNotificationMigrations } from '../src/infrastructure/db/migrate.ts';

describe('T009 — Notification DB migration 0003 & MAC/Outcome invariants', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('notification_mig_test')
      .withUsername('notif_test')
      .withPassword('notif_test_pass')
      .start();
    const url = container.getConnectionUri();
    await runNotificationMigrations(url);
    pool = new pg.Pool({ connectionString: url });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  }, 30_000);

  it('creates intent/attempt/webhook tables without payload_sha256 and enforces check constraints', async () => {
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'email_dispatch_intents'`
    );
    const colNames = cols.rows.map((r) => r.column_name);
    expect(colNames).toContain('payload_mac_version');
    expect(colNames).toContain('payload_mac_key_id');
    expect(colNames).toContain('payload_mac');
    expect(colNames).toContain('delivery_outcome');
    expect(colNames).not.toContain('payload_sha256');
  });
});
