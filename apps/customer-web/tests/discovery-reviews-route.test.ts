import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { GET as getMovieReviews } from '../src/app/api/movies/[id]/reviews/route.ts';

describe('T029 GET /api/movies/[id]/reviews — Community Owner Proxy, 0-Review vs 503 Outage', () => {
  let communityServer: Server;
  let catalogServer: Server;
  let communityUrl = '';
  let catalogUrl = '';
  let failCommunity = false;

  const prevEnv = {
    COMMUNITY_SERVICE_URL: process.env.COMMUNITY_SERVICE_URL,
    CATALOG_SERVICE_URL: process.env.CATALOG_SERVICE_URL,
  };

  before(async () => {
    catalogServer = createServer((req, res) => {
      if (req.url === '/internal/public/movies/mov_catalog_down') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'CATALOG_DEGRADED' } }));
        return;
      }
      if (
        req.url === '/internal/public/movies/chuyen-tau-cuoi-he' ||
        req.url === '/internal/public/movies/mov_chuyen_tau_cuoi_he'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movie: {
              movieId: 'mov_chuyen_tau_cuoi_he',
              slug: 'chuyen-tau-cuoi-he',
              title: 'Chuyến tàu cuối hè',
              genres: ['Tâm lý'],
              durationMinutes: 118,
              ageRating: 'T13',
              releaseStatus: 'NOW_SHOWING',
              formats: ['2D'],
            },
          }),
        );
        return;
      }
      if (req.url === '/internal/public/movies/mov_soi_nang_cuoi_ngay') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movie: {
              movieId: 'mov_soi_nang_cuoi_ngay',
              slug: 'soi-nang-cuoi-ngay',
              title: 'Sợi nắng cuối ngày',
              genres: ['Tình cảm'],
              durationMinutes: 105,
              ageRating: 'T13',
              releaseStatus: 'NOW_SHOWING',
              formats: ['2D'],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    communityServer = createServer((req, res) => {
      if (failCommunity) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'COMMUNITY_DEGRADED' } }));
        return;
      }
      if (req.url?.startsWith('/internal/public/movies/mov_chuyen_tau_cuoi_he/reviews')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            movieId: 'mov_chuyen_tau_cuoi_he',
            ratingSummary: {
              averageScore: 4.7,
              totalReviews: 3,
              sourceStatus: 'AVAILABLE',
            },
            reviews: [
              {
                reviewId: 'rev_1',
                movieId: 'mov_chuyen_tau_cuoi_he',
                authorDisplayName: 'Hoàng Nam',
                rating: 5,
                body: 'Tuyệt vời',
                hasSpoiler: false,
                isVerifiedTicket: true,
                publishedAt: '2026-11-30T10:00:00.000Z',
              },
            ],
            nextCursor: null,
            sourceStatus: 'AVAILABLE',
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          movieId: 'mov_soi_nang_cuoi_ngay',
          ratingSummary: {
            averageScore: null,
            totalReviews: 0,
            sourceStatus: 'AVAILABLE',
          },
          reviews: [],
          nextCursor: null,
          sourceStatus: 'AVAILABLE',
        }),
      );
    });

    await new Promise<void>((r) =>
      catalogServer.listen(0, '127.0.0.1', () => {
        const a = catalogServer.address();
        if (a && typeof a === 'object') catalogUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );
    await new Promise<void>((r) =>
      communityServer.listen(0, '127.0.0.1', () => {
        const a = communityServer.address();
        if (a && typeof a === 'object') communityUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );

    process.env.CATALOG_SERVICE_URL = catalogUrl;
    process.env.COMMUNITY_SERVICE_URL = communityUrl;
  });

  after(async () => {
    process.env.CATALOG_SERVICE_URL = prevEnv.CATALOG_SERVICE_URL;
    process.env.COMMUNITY_SERVICE_URL = prevEnv.COMMUNITY_SERVICE_URL;
    await new Promise<void>((r) => catalogServer.close(() => r()));
    await new Promise<void>((r) => communityServer.close(() => r()));
  });

  it('resolves slug to canonical movieId and returns verified 1-decimal rating summary + reviews', async () => {
    const res = await getMovieReviews(
      new Request('http://localhost:3000/api/movies/chuyen-tau-cuoi-he/reviews'),
      { params: Promise.resolve({ id: 'chuyen-tau-cuoi-he' }) },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    const json = (await res.json()) as {
      data: { ratingSummary: { averageScore: number; totalReviews: number } };
    };
    assert.equal(json.data.ratingSummary.averageScore, 4.7);
    assert.equal(json.data.ratingSummary.totalReviews, 3);
  });

  it('distinguishes 200 with 0 reviews from 503 COMMUNITY_DEGRADED on upstream outage', async () => {
    const zeroRes = await getMovieReviews(
      new Request('http://localhost:3000/api/movies/mov_soi_nang_cuoi_ngay/reviews'),
      { params: Promise.resolve({ id: 'mov_soi_nang_cuoi_ngay' }) },
    );
    assert.equal(zeroRes.status, 200);
    const zeroBody = (await zeroRes.json()) as {
      data: { ratingSummary: { averageScore: null; totalReviews: number } };
    };
    assert.equal(zeroBody.data.ratingSummary.totalReviews, 0);
    assert.equal(zeroBody.data.ratingSummary.averageScore, null);

    failCommunity = true;
    const errRes = await getMovieReviews(
      new Request('http://localhost:3000/api/movies/mov_soi_nang_cuoi_ngay/reviews'),
      { params: Promise.resolve({ id: 'mov_soi_nang_cuoi_ngay' }) },
    );
    failCommunity = false;
    assert.equal(errRes.status, 503);
  });

  it('rejects unpublished mov_* movie IDs with 404 and fails closed with 503 on Catalog outage', async () => {
    const unpublished = await getMovieReviews(
      new Request('http://localhost:3000/api/movies/mov_unpublished_secret/reviews'),
      { params: Promise.resolve({ id: 'mov_unpublished_secret' }) },
    );
    assert.equal(unpublished.status, 404);

    const catalogDown = await getMovieReviews(
      new Request('http://localhost:3000/api/movies/mov_catalog_down/reviews'),
      { params: Promise.resolve({ id: 'mov_catalog_down' }) },
    );
    assert.equal(catalogDown.status, 503);
  });
});
