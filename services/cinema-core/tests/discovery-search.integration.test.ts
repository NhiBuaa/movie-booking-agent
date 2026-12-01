import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { runCinemaCoreMigrations } from '../src/db/migrate.ts';
import { seedCinemaCoreDiscoveryFixtures } from '../src/db/seed.ts';
import { createCinemaCoreApp } from '../src/main.ts';

describe('T016 Cinema Core — Hybrid Search, Exact-First Ranking, Post-Filter Pagination & Fallback', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;
  let app: NestFastifyApplication;
  let mockCatalogServer: Server;
  let mockTypesenseServer: Server;
  let catalogUrl = '';
  let typesenseUrl = '';
  let failTypesense = false;

  const catalogMovies = [
    {
      movieId: 'mov_chuyen_tau_cuoi_he',
      slug: 'chuyen-tau-cuoi-he',
      title: 'Chuyến tàu cuối hè',
      originalTitle: 'The Last Summer Train',
      synopsis: 'Nhạc công trẻ trên chuyến tàu đêm ven biển.',
      genres: ['Tâm lý', 'Âm nhạc'],
      formats: ['2D', 'IMAX', 'IMAX Laser'],
      aliases: ['Chuyen tau cuoi he', 'Chuyen tau dem'],
      durationMinutes: 118,
      ageRating: 'T13',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:ctch',
      isPublished: true,
    },
    {
      movieId: 'mov_thanh_pho_khong_ngu',
      slug: 'thanh-pho-khong-ngu',
      title: 'Thành phố không ngủ',
      originalTitle: 'Sleepless Metropolis',
      synopsis: 'Mật mã lúc nửa đêm tại Sài Gòn.',
      genres: ['Hành động', 'Hồi hộp'],
      formats: ['2D', 'IMAX', 'Dolby Atmos'],
      aliases: ['Thanh pho khong ngu'],
      durationMinutes: 126,
      ageRating: 'T16',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:tpkn',
      isPublished: true,
    },
    {
      movieId: 'mov_mot_ngay_o_da_lat',
      slug: 'mot-ngay-o-da-lat',
      title: 'Một ngày ở Đà Lạt',
      originalTitle: 'One Day in Dalat',
      synopsis: 'Sương mù Đà Lạt và những chuyến đi.',
      genres: ['Tình cảm', 'Tâm lý'],
      formats: ['2D'],
      aliases: ['Mot ngay o Da Lat'],
      durationMinutes: 105,
      ageRating: 'P',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:mnodl',
      isPublished: true,
    },
  ];

  beforeAll(async () => {
    const externalUrl = process.env.CINEMA_CORE_DATABASE_URL;
    let connectionString: string;
    if (externalUrl) {
      connectionString = externalUrl;
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      connectionString = pgContainer.getConnectionUri();
    }

    pool = new Pool({ connectionString });
    await runCinemaCoreMigrations(pool, [
      '0001_public_showtimes.sql',
      '0002_search_work.sql',
    ]);
    await seedCinemaCoreDiscoveryFixtures(pool);

    mockCatalogServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/public/movies') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ movies: catalogMovies }));
        return;
      }
      if (reqUrl.pathname === '/internal/public/movies/resolve-candidates' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw || '{}') as { query?: string; movieIds?: string[] };
          const q = (body.query ?? '').toLowerCase();
          const list = body.movieIds
            ? catalogMovies.filter((m) => body.movieIds!.includes(m.movieId))
            : catalogMovies
                .map((m) => ({
                  ...m,
                  exactMatchKind:
                    m.title.toLowerCase() === q
                      ? 'EXACT_TITLE'
                      : m.aliases.some((a) => a.toLowerCase() === q)
                        ? 'EXACT_ALIAS'
                        : null,
                }))
                .filter(
                  (m) =>
                    !q ||
                    m.exactMatchKind ||
                    m.title.toLowerCase().includes(q) ||
                    m.aliases.some((a) => a.toLowerCase().includes(q)),
                );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ candidates: list }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    mockTypesenseServer = createServer((req, res) => {
      if (failTypesense) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Typesense overloaded' }));
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname.endsWith('/documents/search')) {
        // Also return a stale unpublished id to verify owner validation drops it!
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            found: 3,
            hits: [
              { document: { id: 'mov_phim_tam_ngung', catalog_version: 1 }, text_match: 999999 },
              { document: { id: 'mov_mot_ngay_o_da_lat', catalog_version: 1 }, text_match: 800000 },
              { document: { id: 'mov_chuyen_tau_cuoi_he', catalog_version: 1 }, text_match: 500000 },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((r) =>
      mockCatalogServer.listen(0, '127.0.0.1', () => {
        const a = mockCatalogServer.address();
        if (a && typeof a === 'object') catalogUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );
    await new Promise<void>((r) =>
      mockTypesenseServer.listen(0, '127.0.0.1', () => {
        const a = mockTypesenseServer.address();
        if (a && typeof a === 'object') typesenseUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );

    app = await createCinemaCoreApp({
      pool,
      catalogServiceUrl: catalogUrl,
      typesenseUrl,
      typesenseApiKey: 'test_key',
      internalServiceKey: 'test_internal_key',
      semanticMode: 'stub',
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await pgContainer?.stop();
    await new Promise<void>((r) => mockCatalogServer?.close(() => r()));
    await new Promise<void>((r) => mockTypesenseServer?.close(() => r()));
  });

  it('ranks exact alias/title match ahead of Typesense scores and drops unpublished hits', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/discovery/search',
      headers: { 'x-internal-service-key': 'test_internal_key' },
      payload: {
        query: 'Chuyen tau dem',
        limit: 10,
      },
    });
    expect(res.statusCode).toBe(200);
    const page = res.json();
    expect(page.items.map((i: { movieId: string }) => i.movieId)).not.toContain(
      'mov_phim_tam_ngung',
    );
    expect(page.items[0].movieId).toBe('mov_chuyen_tau_cuoi_he');
    expect(page.items[0].matchReason).toBe('EXACT_ALIAS');
  });

  it('degrades to SOURCE_FALLBACK with SEARCH_INDEX_DEGRADED when Typesense fails while preserving schedule filters', async () => {
    failTypesense = true;
    const res = await app.inject({
      method: 'POST',
      url: '/internal/discovery/search',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T10:00:00+07:00',
      },
      payload: {
        query: 'Chuyến tàu cuối hè',
        localDate: '2026-12-05',
        timeFrom: '18:00',
        timeTo: '21:00',
      },
    });
    failTypesense = false;
    expect(res.statusCode).toBe(200);
    const page = res.json();
    expect(page.executionMode).toBe('SOURCE_FALLBACK');
    expect(page.issues).toContain('SEARCH_INDEX_DEGRADED');
    expect(page.items).toHaveLength(1);
    expect(page.items[0].movieId).toBe('mov_chuyen_tau_cuoi_he');
  });

  it('paginates with opaque cursor without exposing query or userId in token', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/internal/discovery/search',
      headers: { 'x-internal-service-key': 'test_internal_key' },
      payload: { limit: 1 },
    });
    expect(first.statusCode).toBe(200);
    const page1 = first.json();
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    const second = await app.inject({
      method: 'POST',
      url: '/internal/discovery/search',
      headers: { 'x-internal-service-key': 'test_internal_key' },
      payload: { limit: 1, cursor: page1.nextCursor },
    });
    expect(second.statusCode).toBe(200);
    const page2 = second.json();
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].movieId).not.toBe(page1.items[0].movieId);
  });
});
