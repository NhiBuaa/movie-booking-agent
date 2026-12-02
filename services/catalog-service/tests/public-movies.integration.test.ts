import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { runCatalogMigrations } from '../src/db/migrate.ts';
import { seedCatalogDiscoveryFixtures } from '../src/db/seed.ts';
import { buildCatalogServer } from '../src/main.ts';

describe('T009 Catalog Service — Public Movies & Same-Commit Outbox Integration', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;
  let app: FastifyInstance;

  beforeAll(async () => {
    const externalUrl = process.env.CATALOG_DATABASE_URL;
    let connectionString: string;
    if (externalUrl) {
      connectionString = externalUrl;
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      connectionString = pgContainer.getConnectionUri();
    }

    pool = new Pool({ connectionString });
    await runCatalogMigrations(pool);
    await seedCatalogDiscoveryFixtures(pool);
    app = buildCatalogServer({ pool, internalServiceKey: 'test_internal_key' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await pgContainer?.stop();
  });

  it('reports /healthz and /readyz healthy once migrations and seed succeed', async () => {
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().ready).toBe(true);
  });

  it('serves only active published movies and excludes UNPUBLISHED movies from public reads', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/public/movies',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const slugs = body.movies.map((m: { slug: string }) => m.slug);
    expect(slugs).toContain('chuyen-tau-cuoi-he');
    expect(slugs).not.toContain('phim-tam-ngung');

    const unpub = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/phim-tam-ngung',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(unpub.statusCode).toBe(404);
  });

  it('returns approved media separation (trailers vs gallery stills) on movie detail', async () => {
    const detail = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/chuyen-tau-cuoi-he',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(detail.statusCode).toBe(200);
    const movie = detail.json().movie;
    expect(movie.title).toBe('Chuyến tàu cuối hè');
    expect(Array.isArray(movie.media)).toBe(true);
    expect(movie.media.some((m: { mediaType: string }) => m.mediaType === 'TRAILER')).toBe(true);
    expect(movie.media.some((m: { mediaType: string }) => m.mediaType === 'STILL')).toBe(true);
  });

  it('records outbox_events in the same database commit on publication update', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/public/movies/mov_chuyen_tau_cuoi_he/publication',
      headers: { 'x-internal-service-key': 'test_internal_key' },
      payload: {
        isPublished: true,
        releaseStatus: 'NOW_SHOWING',
        synopsis: 'Cập nhật nội dung công chiếu đợt đặc biệt.',
        targetGeneration: 1,
      },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json();
    expect(updated.catalogVersion).toBeGreaterThanOrEqual(2);

    const outboxRows = await pool.query(
      `SELECT event_type, aggregate_id, payload_json
       FROM outbox_events
       WHERE aggregate_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      ['mov_chuyen_tau_cuoi_he'],
    );
    expect(outboxRows.rowCount).toBe(1);
    expect(outboxRows.rows[0].event_type).toBe('MOVIE_PUBLICATION_UPSERT');
    expect(outboxRows.rows[0].payload_json.catalogVersion).toBe(updated.catalogVersion);
  });

  it('PR-28-R04 limits fallback candidates to titles and aliases while keeping normal metadata matches', async () => {
    const candidates = async (query: string, matchScope?: 'NAME') => {
      const response = await app.inject({
        method: 'POST', url: '/internal/public/movies/resolve-candidates',
        headers: { 'x-internal-service-key': 'test_internal_key' },
        payload: { query, matchScope },
      });
      expect(response.statusCode).toBe(200);
      return response.json().candidates;
    };
    expect(await candidates('thợ sửa đồng hồ')).toEqual(
      expect.arrayContaining([expect.objectContaining({ movieId: 'mov_thanh_pho_khong_ngu' })]),
    );
    expect(await candidates('thợ sửa đồng hồ', 'NAME')).toEqual([]);
    expect(await candidates('chuyen tau cuoi he', 'NAME')).toEqual(
      expect.arrayContaining([expect.objectContaining({
        movieId: 'mov_chuyen_tau_cuoi_he', exactMatchKind: 'EXACT_TITLE',
      })]),
    );
  });

  it('covers alias lookup, no-media movie separation, invalid ID 404, and catalog fault 503 (T009)', async () => {
    const aliasRes = await app.inject({
      method: 'POST',
      url: '/internal/public/movies/resolve-candidates',
      headers: { 'x-internal-service-key': 'test_internal_key' },
      payload: { query: 'chuyen tau cuoi he' },
    });
    expect(aliasRes.statusCode).toBe(200);
    expect(aliasRes.json().candidates.some((c: { movieId: string }) => c.movieId === 'mov_chuyen_tau_cuoi_he')).toBe(true);

    const noMedia = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/mov_soi_nang_cuoi_ngay',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(noMedia.statusCode).toBe(200);
    expect(noMedia.json().movie.media).toEqual([]);
    expect(noMedia.json().movie.trailerUrl).toBeUndefined();

    const missing = await app.inject({
      method: 'GET',
      url: '/internal/public/movies/mov_does_not_exist_999',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(missing.statusCode).toBe(404);

    const fault = await app.inject({
      method: 'GET',
      url: '/internal/public/movies',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-fault-inject': 'catalog',
      },
    });
    expect(fault.statusCode).toBe(503);
    expect(fault.json().error.code).toBe('CATALOG_DEGRADED');
  });
});
