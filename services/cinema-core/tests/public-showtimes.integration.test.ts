import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { runCinemaCoreMigrations } from '../src/infrastructure/migrate.ts';
import { seedCinemaCoreDiscoveryFixtures } from '../src/db/seed.ts';
import { createCinemaCoreApp } from '../src/main.ts';

describe('T009 Cinema Core — Public Showtimes, Timezone Window & CheckSelection Boundary', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;
  let app: NestFastifyApplication;
  let mockCatalogServer: Server;
  let mockCatalogUrl = '';
  let catalogState: Record<string, { published: boolean; version: number; down?: boolean }> = {
    mov_chuyen_tau_cuoi_he: { published: true, version: 1 },
    mov_phim_tam_ngung: { published: false, version: 1 },
  };
  let simulateCatalogOutage = false;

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
    await runCinemaCoreMigrations(pool);
    await seedCinemaCoreDiscoveryFixtures(pool);

    mockCatalogServer = createServer((req, res) => {
      if (simulateCatalogOutage) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'CATALOG_UNAVAILABLE' }));
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/public/movies') {
        const list = Object.entries(catalogState)
          .filter(([, v]) => v.published)
          .map(([movieId, v]) => ({
            movieId,
            slug:
              movieId === 'mov_chuyen_tau_cuoi_he'
                ? 'chuyen-tau-cuoi-he'
                : 'rung-dem-im-lang',
            title:
              movieId === 'mov_chuyen_tau_cuoi_he'
                ? 'Chuyến tàu cuối hè'
                : 'Rừng Đêm Im Lặng',
            genres: ['Tâm lý'],
            durationMinutes: 118,
            ageRating: 'T13',
            releaseStatus: 'NOW_SHOWING',
            formats: ['2D', 'IMAX Laser'],
            catalogVersion: v.version,
          }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ movies: list }));
        return;
      }
      const match = reqUrl.pathname.match(/^\/internal\/public\/movies\/([^/]+)$/);
      if (match) {
        const key = decodeURIComponent(match[1]);
        const resolvedId =
          key === 'chuyen-tau-cuoi-he'
            ? 'mov_chuyen_tau_cuoi_he'
            : key === 'phim-tam-ngung'
              ? 'mov_phim_tam_ngung'
              : key;
        const entry = catalogState[resolvedId];
        if (!entry || !entry.published) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'MOVIE_NOT_PUBLISHED', message: 'Not published' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movie: {
              movieId: resolvedId,
              slug: 'chuyen-tau-cuoi-he',
              title: 'Chuyến tàu cuối hè',
              genres: ['Tâm lý'],
              durationMinutes: 118,
              ageRating: 'T13',
              releaseStatus: 'NOW_SHOWING',
              formats: ['2D', 'IMAX Laser'],
              catalogVersion: entry.version,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockCatalogServer.listen(0, '127.0.0.1', () => {
        const addr = mockCatalogServer.address();
        if (addr && typeof addr === 'object') {
          mockCatalogUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    app = await createCinemaCoreApp({
      pool,
      catalogServiceUrl: mockCatalogUrl,
      internalServiceKey: 'test_internal_key',
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await pgContainer?.stop();
    await new Promise<void>((resolve) => mockCatalogServer?.close(() => resolve()));
  });

  it('requires localDate before timeFrom/timeTo and evaluates day+time on a single showtime in cinema timezone', async () => {
    const missingDate = await app.inject({
      method: 'GET',
      url: '/internal/public/showtimes?timeFrom=00:30&timeTo=02:00',
      headers: { 'x-internal-service-key': 'test_internal_key' },
    });
    expect(missingDate.statusCode).toBe(400);
    expect(missingDate.json().error.path).toContain('localDate');

    // Cross-midnight test in Asia/Ho_Chi_Minh:
    // st_late_night_1206 is 2026-12-06 01:00+07:00, st_evening_1205 is 2026-12-05 19:30+07:00.
    // Querying localDate=2026-12-05 with 00:30..02:00 must return ONLY a showtime that falls on 2026-12-05 AT 00:30..02:00 (not splitting date & time!).
    const dec05Early = await app.inject({
      method: 'GET',
      url: '/internal/public/showtimes?movieId=mov_chuyen_tau_cuoi_he&localDate=2026-12-05&timeFrom=00:30&timeTo=02:00',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T00:00:00+07:00',
      },
    });
    expect(dec05Early.statusCode).toBe(200);
    const itemsDec05Early = dec05Early.json().showtimes;
    expect(
      itemsDec05Early.every(
        (s: { localDate: string; localTime: string }) =>
          s.localDate === '2026-12-05' && s.localTime >= '00:30' && s.localTime <= '02:00',
      ),
    ).toBe(true);
    expect(itemsDec05Early.some((s: { showtimeId: string }) => s.showtimeId === 'st_late_1206')).toBe(
      false,
    );
  });

  it('marks showtimes within T-5 booking cutoff as CLOSED / SALES_STOPPED', async () => {
    // st_evening_1205 starts at 2026-12-05T19:30:00+07:00 -> T-4m is 19:26+07:00 (stopped)
    const stoppedRes = await app.inject({
      method: 'GET',
      url: '/internal/public/showtimes?movieId=mov_chuyen_tau_cuoi_he&localDate=2026-12-05',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T19:26:00+07:00',
      },
    });
    expect(stoppedRes.statusCode).toBe(200);
    const eveningShow = stoppedRes
      .json()
      .showtimes.find((s: { showtimeId: string }) => s.showtimeId === 'st_evening_1205');
    expect(eveningShow.salesState).toBe('CLOSED');
    expect(eveningShow.availabilityState).toBe('SALES_STOPPED');
  });

  it('CheckSelection verifies Catalog publication + Core showtime + T-5 and stops BEFORE seat hold', async () => {
    const okRes = await app.inject({
      method: 'POST',
      url: '/internal/public/selection/check',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T12:00:00+07:00',
      },
      payload: {
        movieId: 'chuyen-tau-cuoi-he',
        cinemaId: 'cgv-vincom-dong-khoi',
        showtimeId: 'st_evening_1205',
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().eligibleForBooking).toBe(true);
    expect(okRes.json().handoffBoundary).toBe('BEFORE_SEAT_HOLD');

    // Catalog unpublishes movie => CheckSelection MUST block even if Core still has showtime row!
    catalogState.mov_chuyen_tau_cuoi_he = { published: false, version: 2 };
    const unpubRes = await app.inject({
      method: 'POST',
      url: '/internal/public/selection/check',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T12:00:00+07:00',
      },
      payload: {
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cgv-vincom-dong-khoi',
        showtimeId: 'st_evening_1205',
      },
    });
    expect(unpubRes.statusCode).toBe(409);
    expect(unpubRes.json().status).toBe('MOVIE_UNPUBLISHED');
    expect(unpubRes.json().eligibleForBooking).toBe(false);

    // Restore movie but simulate Catalog outage => 503 SOURCE_UNAVAILABLE (never assumes published!)
    catalogState.mov_chuyen_tau_cuoi_he = { published: true, version: 2 };
    simulateCatalogOutage = true;
    const outageRes = await app.inject({
      method: 'POST',
      url: '/internal/public/selection/check',
      headers: {
        'x-internal-service-key': 'test_internal_key',
        'x-test-clock-iso': '2026-12-05T12:00:00+07:00',
      },
      payload: {
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cgv-vincom-dong-khoi',
        showtimeId: 'st_evening_1205',
      },
    });
    simulateCatalogOutage = false;
    expect(outageRes.statusCode).toBe(503);
    expect(outageRes.json().status).toBe('SOURCE_UNAVAILABLE');
  });
});
