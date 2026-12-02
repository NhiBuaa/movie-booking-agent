import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { GET as getMovies } from '../src/app/api/movies/route.ts';
import { GET as getMovieDetail } from '../src/app/api/movies/[id]/route.ts';
import { GET as getCinemas } from '../src/app/api/cinemas/route.ts';
import { GET as getCinemaDetail } from '../src/app/api/cinemas/[id]/route.ts';
import { GET as getShowtimes } from '../src/app/api/showtimes/route.ts';
import { GET as getDiagnostics } from '../src/app/api/discovery/diagnostics/route.ts';
import { POST as postSelection } from '../src/app/api/discovery/selection/route.ts';

describe('T010 Web BFF Public Discovery & Selection Routes — Strict Owner Integration', () => {
  let catalogServer: Server;
  let coreServer: Server;
  let catalogUrl = '';
  let coreUrl = '';
  let failCatalog = false;
  let failCore = false;

  const prevEnv = {
    CATALOG_SERVICE_URL: process.env.CATALOG_SERVICE_URL,
    CINEMA_CORE_URL: process.env.CINEMA_CORE_URL,
    DISCOVERY_STRICT_OWNERS: process.env.DISCOVERY_STRICT_OWNERS,
  };

  before(async () => {
    catalogServer = createServer((req, res) => {
      if (failCatalog) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'CATALOG_DOWN', message: 'Catalog outage' } }));
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/public/movies') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movies: [
              {
                movieId: 'mov_owner_1',
                slug: 'phim-owner-chuan',
                title: 'Phim Owner Chuẩn',
                genres: ['Tâm lý'],
                durationMinutes: 110,
                ageRating: 'T13',
                releaseStatus: 'NOW_SHOWING',
                formats: ['2D', 'IMAX Laser'],
                catalogVersion: 3,
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/internal/public/movies/phim-owner-chuan') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movie: {
              movieId: 'mov_owner_1',
              slug: 'phim-owner-chuan',
              title: 'Phim Owner Chuẩn',
              genres: ['Tâm lý'],
              durationMinutes: 110,
              ageRating: 'T13',
              releaseStatus: 'NOW_SHOWING',
              formats: ['2D'],
              catalogVersion: 3,
              media: [],
            },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'MOVIE_NOT_PUBLISHED', message: 'Not found' } }));
    });

    coreServer = createServer((req, res) => {
      if (failCore) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'CORE_DOWN', message: 'Core outage' } }));
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/public/cinemas') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            cinemas: [
              {
                cinemaId: 'cin_owner_1',
                slug: 'cgv-owner-1',
                name: 'CGV Owner Quận 1',
                city: 'TP.HCM',
                address: '72 Lê Thánh Tôn',
                timezone: 'Asia/Ho_Chi_Minh',
                amenities: ['IMAX Laser'],
                formats: ['IMAX Laser'],
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/internal/public/cinemas/cgv-owner-1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            cinema: {
              cinemaId: 'cin_owner_1',
              slug: 'cgv-owner-1',
              name: 'CGV Owner Quận 1',
              city: 'TP.HCM',
              address: '72 Lê Thánh Tôn',
              timezone: 'Asia/Ho_Chi_Minh',
              amenities: ['IMAX Laser'],
              formats: ['IMAX Laser'],
              showtimes: [],
            },
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/internal/public/showtimes') {
        if ((reqUrl.searchParams.has('timeFrom') || reqUrl.searchParams.has('timeTo')) && !reqUrl.searchParams.get('localDate')) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'localDate required', path: ['localDate'] } }));
          return;
        }
        if (reqUrl.searchParams.get('movieId') === 'mov_catalog_degraded') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ showtimes: [], issues: ['CATALOG_DEGRADED'] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            showtimes: [
              {
                showtimeId: 'st_owner_1',
                movieId: 'mov_owner_1',
                cinemaId: 'cin_owner_1',
                cinemaName: 'CGV Owner Quận 1',
                startTime: '2026-12-05T12:30:00.000Z',
                localDate: '2026-12-05',
                localTime: '19:30',
                format: 'IMAX Laser',
                basePriceVnd: 185000,
                priceConfirmed: true,
                availableSeatsCount: 22,
                availabilityState: 'AVAILABLE',
                salesState: 'OPEN',
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/internal/public/selection/check' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            eligibleForBooking: true,
            status: 'VERIFIED_READY',
            handoffBoundary: 'BEFORE_SEAT_HOLD',
            nextStep: {
              b01SeatMapAvailable: false,
              seatRoute: '/showtimes/st_owner_1/seats',
              missingDependencies: ['B-01'],
              message: 'Verified before seat hold',
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      catalogServer.listen(0, '127.0.0.1', () => {
        const addr = catalogServer.address();
        if (addr && typeof addr === 'object') catalogUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      coreServer.listen(0, '127.0.0.1', () => {
        const addr = coreServer.address();
        if (addr && typeof addr === 'object') coreUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    process.env.CATALOG_SERVICE_URL = catalogUrl;
    process.env.CINEMA_CORE_URL = coreUrl;
    process.env.DISCOVERY_STRICT_OWNERS = 'true';
  });

  after(async () => {
    process.env.CATALOG_SERVICE_URL = prevEnv.CATALOG_SERVICE_URL;
    process.env.CINEMA_CORE_URL = prevEnv.CINEMA_CORE_URL;
    process.env.DISCOVERY_STRICT_OWNERS = prevEnv.DISCOVERY_STRICT_OWNERS;
    await new Promise<void>((resolve) => catalogServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  });

  it('proxies movies, cinemas, and showtimes from real owner services without fixture leakage', async () => {
    const moviesRes = await getMovies(new Request('http://localhost:3000/api/movies'));
    assert.equal(moviesRes.status, 200);
    const moviesBody = (await moviesRes.json()) as { data: Array<{ slug: string }> };
    assert.equal(moviesBody.data[0]?.slug, 'phim-owner-chuan');

    const movieRes = await getMovieDetail(
      new Request('http://localhost:3000/api/movies/phim-owner-chuan'),
      { params: Promise.resolve({ id: 'phim-owner-chuan' }) },
    );
    assert.equal(movieRes.status, 200);

    const cinemasRes = await getCinemas(new Request('http://localhost:3000/api/cinemas'));
    assert.equal(cinemasRes.status, 200);

    const cinemaRes = await getCinemaDetail(
      new Request('http://localhost:3000/api/cinemas/cgv-owner-1'),
      { params: Promise.resolve({ id: 'cgv-owner-1' }) },
    );
    assert.equal(cinemaRes.status, 200);

    const showtimesRes = await getShowtimes(
      new Request('http://localhost:3000/api/showtimes?movieId=mov_owner_1&localDate=2026-12-05'),
    );
    assert.equal(showtimesRes.status, 200);
    const stBody = (await showtimesRes.json()) as { data: Array<{ id: string }> };
    assert.equal(stBody.data[0]?.id, 'st_owner_1');
  });

  it('returns 503 instead of silently falling back to fixtures when an owner service fails', async () => {
    failCatalog = true;
    const moviesErr = await getMovies(new Request('http://localhost:3000/api/movies'));
    failCatalog = false;
    assert.equal(moviesErr.status, 503);

    failCore = true;
    const stErr = await getShowtimes(
      new Request('http://localhost:3000/api/showtimes?movieId=mov_owner_1'),
    );
    failCore = false;
    assert.equal(stErr.status, 503);
  });

  it('verifies CheckSelection via POST /api/discovery/selection with CSRF + no-store headers', async () => {
    const res = await postSelection(
      new Request('http://localhost:3000/api/discovery/selection', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          movieId: 'mov_owner_1',
          cinemaId: 'cin_owner_1',
          showtimeId: 'st_owner_1',
        }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    const json = (await res.json()) as { data: { eligibleForBooking: boolean; handoffBoundary: string } };
    assert.equal(json.data.eligibleForBooking, true);
    assert.equal(json.data.handoffBoundary, 'BEFORE_SEAT_HOLD');
  });

  it('propagates CATALOG_DEGRADED on /api/showtimes as 503 and enforces PROJECT_OWNER RBAC on /api/discovery/diagnostics', async () => {
    const degradedShowtimes = await getShowtimes(
      new Request('http://localhost:3000/api/showtimes?movieId=mov_catalog_degraded'),
    );
    assert.equal(degradedShowtimes.status, 503);

    const prevToken = process.env.DISCOVERY_DIAGNOSTIC_EXPORT_TOKEN;
    process.env.DISCOVERY_DIAGNOSTIC_EXPORT_TOKEN = 'diag_owner_token_32_chars_testing';
    try {
      const guestRes = await getDiagnostics(
        new Request('http://localhost:3000/api/discovery/diagnostics'),
      );
      assert.equal(guestRes.status, 401);

      const customerRes = await getDiagnostics(
        new Request('http://localhost:3000/api/discovery/diagnostics', {
          headers: { 'x-diagnostic-actor-role': 'CUSTOMER' },
        }),
      );
      assert.equal(customerRes.status, 403);

      const ownerRes = await getDiagnostics(
        new Request('http://localhost:3000/api/discovery/diagnostics', {
          headers: {
            'x-diagnostic-actor-role': 'PROJECT_OWNER',
            'x-diagnostic-export-token': 'diag_owner_token_32_chars_testing',
          },
        }),
      );
      assert.equal(ownerRes.status, 200);
      assert.equal(ownerRes.headers.get('cache-control'), 'no-store, private');
    } finally {
      process.env.DISCOVERY_DIAGNOSTIC_EXPORT_TOKEN = prevToken;
    }

    const rejectedUrlQueryRes = await getMovies(
      new Request('http://localhost:3000/api/movies?q=secret'),
    );
    assert.equal(rejectedUrlQueryRes.status, 400);
    assert.equal(rejectedUrlQueryRes.headers.get('cache-control'), 'no-store, private');
  });
});
