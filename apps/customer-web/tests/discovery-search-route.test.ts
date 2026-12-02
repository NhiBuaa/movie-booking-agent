import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { POST as postSearch } from '../src/app/api/discovery/search/route.ts';

describe('T018 POST /api/discovery/search — Query Privacy, Date-First Guard, Rate Limit & No-Store', () => {
  let coreServer: Server;
  let coreUrl = '';
  let upstreamSearchCalls = 0;
  const prevUrl = process.env.CINEMA_CORE_URL;

  before(async () => {
    coreServer = createServer((req, res) => {
      if (req.url === '/internal/discovery/search' && req.method === 'POST') {
        upstreamSearchCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                movieId: 'mov_chuyen_tau_cuoi_he',
                slug: 'chuyen-tau-cuoi-he',
                title: 'Chuyến tàu cuối hè',
                genres: ['Tâm lý'],
                durationMinutes: 118,
                ageRating: 'T13',
                releaseStatus: 'NOW_SHOWING',
                formats: ['IMAX'],
              },
            ],
            executionMode: 'LEXICAL',
            completeness: 'COMPLETE',
            issues: [],
            nextCursor: null,
            scopeMarker: 'public:default',
            stateRevision: 0,
            personalizationApplied: false,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) =>
      coreServer.listen(0, '127.0.0.1', () => {
        const a = coreServer.address();
        if (a && typeof a === 'object') coreUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );
    process.env.CINEMA_CORE_URL = coreUrl;
  });

  after(async () => {
    process.env.CINEMA_CORE_URL = prevUrl;
    await new Promise<void>((r) => coreServer.close(() => r()));
  });

  it('rejects timeFrom/timeTo when localDate is absent with 400 VALIDATION_ERROR', async () => {
    const res = await postSearch(
      new Request('http://localhost:3000/api/discovery/search', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ timeFrom: '18:00' }),
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
  });

  it('rejects cross-site search requests and enforces no-store private responses', async () => {
    const blocked = await postSearch(
      new Request('http://localhost:3000/api/discovery/search', {
        method: 'POST',
        headers: {
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: 'chuyến tàu' }),
      }),
    );
    assert.equal(blocked.status, 403);

    const ok = await postSearch(
      new Request('http://localhost:3000/api/discovery/search', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: 'chuyến tàu' }),
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store, private');
  });

  it('enforces BFF rate limiting (429) before calling Cinema Core with zero upstream calls on rejection', async () => {
    let lastStatus = 200;
    let callsBefore429 = 0;
    let callsAfter429 = 0;
    let retryAfterHeader = '';
    for (let i = 0; i < 45; i++) {
      const before = upstreamSearchCalls;
      const res = await postSearch(
        new Request('http://localhost:3000/api/discovery/search', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.77',
          },
          body: JSON.stringify({ limit: 5 }),
        }),
      );
      lastStatus = res.status;
      if (lastStatus === 429) {
        callsBefore429 = before;
        callsAfter429 = upstreamSearchCalls;
        retryAfterHeader = res.headers.get('retry-after') ?? '';
        break;
      }
    }
    assert.equal(lastStatus, 429);
    assert.equal(callsAfter429, callsBefore429);
    assert.ok(Number(retryAfterHeader) >= 1);
  });
});
