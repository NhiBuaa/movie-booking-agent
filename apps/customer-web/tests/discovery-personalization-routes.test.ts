import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { GET as getPersonalization } from '../src/app/api/discovery/personalization/route.ts';
import { POST as postPersonalizationState } from '../src/app/api/discovery/personalization/state/route.ts';
import { POST as postPersonalizationReset } from '../src/app/api/discovery/personalization/reset/route.ts';
import { POST as postDiscoverySignal } from '../src/app/api/discovery/signals/route.ts';
import { shouldAcceptDiscoveryResponse } from '../src/features/discovery/model/personalization-context.ts';

describe('T038/T039 Personalization BFF Routes & Late-Response Guard', () => {
  let coreServer: Server;
  let coreUrl = '';
  const prevUrl = process.env.CINEMA_CORE_URL;

  before(async () => {
    coreServer = createServer((req, res) => {
      if (req.url === '/internal/discovery/personalization' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            scopeType: 'PUBLIC',
            scopeMarker: 'public:default',
            stateRevision: 0,
            mode: 'OFF',
            status: 'OFF',
            guestLease: null,
            learnedSummary: {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
            },
            issues: [],
          }),
        );
        return;
      }
      if (req.url === '/internal/discovery/personalization/state' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            scopeType: 'GUEST',
            scopeMarker: 'guest:abcd1234',
            stateRevision: 1,
            mode: 'ON',
            status: 'ACTIVE',
            leaseId: 'lease_guest_test_01',
            guestLease: {
              active: true,
              firstEnabledAt: '2026-12-01T10:00:00.000Z',
              idleExpiresAt: '2026-12-01T10:30:00.000Z',
              absoluteExpiresAt: '2026-12-02T10:00:00.000Z',
            },
            learnedSummary: {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
            },
            issues: [],
          }),
        );
        return;
      }
      if (req.url === '/internal/discovery/personalization/reset' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            scopeType: 'PUBLIC',
            scopeMarker: 'public:default',
            stateRevision: 2,
            mode: 'OFF',
            status: 'RESET',
            guestLease: null,
            learnedSummary: {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
            },
            issues: [],
          }),
        );
        return;
      }
      if (req.url === '/internal/discovery/signals' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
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

  it('issues signed HttpOnly SameSite=Lax guest lease cookie on guest opt-in and clears it on reset', async () => {
    const initial = await getPersonalization(
      new Request('http://localhost:3000/api/discovery/personalization'),
    );
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get('cache-control'), 'no-store, private');

    const optIn = await postPersonalizationState(
      new Request('http://localhost:3000/api/discovery/personalization/state', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'ON' }),
      }),
    );
    assert.equal(optIn.status, 200);
    const setCookie = optIn.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /d01_guest_lease=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);

    const reset = await postPersonalizationReset(
      new Request('http://localhost:3000/api/discovery/personalization/reset', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ expectedRevision: 1 }),
      }),
    );
    assert.equal(reset.status, 200);
    assert.match(reset.headers.get('set-cookie') ?? '', /Max-Age=0/);
  });

  it('ignores signals safely when public personalization is OFF and enforces CSRF on state/signal mutations', async () => {
    const csrfBlocked = await postPersonalizationState(
      new Request('http://localhost:3000/api/discovery/personalization/state', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'ON' }),
      }),
    );
    assert.equal(csrfBlocked.status, 403);

    const ignoredPublic = await postDiscoverySignal(
      new Request('http://localhost:3000/api/discovery/signals', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ signalType: 'MOVIE_VIEW', movieId: 'mov_1' }),
      }),
    );
    assert.equal(ignoredPublic.status, 200);
    const body = (await ignoredPublic.json()) as { data: { accepted: boolean } };
    assert.equal(body.data.accepted, false);
  });

  it('rejects late personalized responses arriving after opt-out, reset, or scope change', () => {
    assert.equal(
      shouldAcceptDiscoveryResponse({
        active: { scopeMarker: 'public:default', stateRevision: 3, mode: 'OFF' },
        response: {
          scopeMarker: 'guest:abcd1234',
          stateRevision: 2,
          personalizationApplied: true,
        },
      }),
      false,
    );

    assert.equal(
      shouldAcceptDiscoveryResponse({
        active: { scopeMarker: 'account:user1', stateRevision: 5, mode: 'ON' },
        response: {
          scopeMarker: 'account:user1',
          stateRevision: 5,
          personalizationApplied: true,
        },
      }),
      true,
    );
  });
});
