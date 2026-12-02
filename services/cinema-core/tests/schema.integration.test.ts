import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { runCinemaCoreMigrations } from '../src/infrastructure/migrate.ts';

describe('T010 — Cinema Core DB migration 0004 & initial DEGRADED_SYNCING singleton', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('core_mig_test')
      .withUsername('core_test')
      .withPassword('core_test_pass')
      .start();
    const url = container.getConnectionUri();
    await runCinemaCoreMigrations(url);
    pool = new pg.Pool({ connectionString: url });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  }, 30_000);

  it('initializes core_revocation_sync_state singleton at DEGRADED_SYNCING', async () => {
    const res = await pool.query(
      `SELECT singleton_id, sync_health, last_applied_source_seq, last_acked_to_identity_seq
       FROM core_revocation_sync_state WHERE singleton_id = 1`
    );
    expect(res.rows[0]).toEqual({
      singleton_id: 1,
      sync_health: 'DEGRADED_SYNCING',
      last_applied_source_seq: '0',
      last_acked_to_identity_seq: '0',
    });
  });
});
