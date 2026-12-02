import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { runCommunityMigrations } from '../src/db/migrate.ts';
import { seedCommunityDiscoveryFixtures } from '../src/db/seed.ts';
import { buildCommunityServer } from '../src/main.ts';

describe('T027 Community Service — Public Reviews, Spoiler Inclusion in Mean & 0-Review vs Outage', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;
  let app: FastifyInstance;

  beforeAll(async () => {
    const externalUrl = process.env.COMMUNITY_DATABASE_URL;
    let connectionString: string;
    if (externalUrl) {
      connectionString = externalUrl;
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      connectionString = pgContainer.getConnectionUri();
    }
    pool = new Pool({ connectionString });
    await runCommunityMigrations(pool);
    await seedCommunityDiscoveryFixtures(pool);
    app = buildCommunityServer({ pool, internalServiceKey: 'test_internal_key' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await pgContainer?.stop();
  });

  it('calculates 1-decimal average across PUBLISHED non-deleted reviews INCLUDING spoilers, while excluding HIDDEN/DELETED', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/mov_chuyen_tau_cuoi_he/reviews',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sourceStatus).toBe('AVAILABLE');
    // Seeded reviews for mov_chuyen_tau_cuoi_he: 5, 4, and 5 (spoiler) -> mean = 14 / 3 = 4.7 (1 decimal)
    // Plus 1 HIDDEN (rating 1) and 1 soft-deleted (rating 1) that MUST be excluded.
    expect(body.ratingSummary.totalReviews).toBe(3);
    expect(body.ratingSummary.averageScore).toBe(4.7);
    expect(body.reviews.some((r: { hasSpoiler: boolean }) => r.hasSpoiler)).toBe(true);
    expect(body.reviews.some((r: { body: string }) => r.body.includes('HIDDEN'))).toBe(false);
  });

  it('distinguishes valid 0-review movies (null mean, totalReviews 0) cleanly', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/mov_soi_nang_cuoi_ngay/reviews',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sourceStatus).toBe('AVAILABLE');
    expect(body.ratingSummary.totalReviews).toBe(0);
    expect(body.ratingSummary.averageScore).toBeNull();
    expect(body.reviews).toEqual([]);
  });

  it('serves batch rating summaries cleanly', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/public/ratings/summary?movieIds=mov_chuyen_tau_cuoi_he,mov_soi_nang_cuoi_ngay',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(res.statusCode).toBe(200);
    const summaries = res.json().summaries;
    expect(summaries.mov_chuyen_tau_cuoi_he.averageScore).toBe(4.7);
    expect(summaries.mov_soi_nang_cuoi_ngay.totalReviews).toBe(0);
    expect(summaries.mov_soi_nang_cuoi_ngay.averageScore).toBeNull();
  });

  it('recomputes rating average from restored PUBLISHED reviews and returns 503 on outage (T027/T028)', async () => {
    await pool.query(
      `UPDATE reviews SET status = 'PUBLISHED' WHERE review_id = 'rev_ctch_hidden_04'`,
    );
    try {
      const restored = await app.inject({
        method: 'GET',
        url: '/internal/public/movies/mov_chuyen_tau_cuoi_he/reviews',
        headers: { 'x-internal-service-key': 'test_internal_key' },
      });
      expect(restored.statusCode).toBe(200);
      // After restoring rating=1 alongside 5, 4, 5 -> 15 / 4 = 3.8
      expect(restored.json().ratingSummary.totalReviews).toBe(4);
      expect(restored.json().ratingSummary.averageScore).toBe(3.8);
    } finally {
      await pool.query(
        `UPDATE reviews SET status = 'HIDDEN' WHERE review_id = 'rev_ctch_hidden_04'`,
      );
    }

    const outage = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/mov_chuyen_tau_cuoi_he/reviews',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-fault-inject': 'community',
      },
    });
    expect(outage.statusCode).toBe(503);
    expect(outage.json().error.code).toBe('COMMUNITY_DEGRADED');
  });
});
