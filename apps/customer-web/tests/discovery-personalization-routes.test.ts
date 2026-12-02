import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { GET as getPersonalization } from '../src/app/api/discovery/personalization/route.ts';
import { POST as postPersonalizationState } from '../src/app/api/discovery/personalization/state/route.ts';
import { POST as postPersonalizationReset } from '../src/app/api/discovery/personalization/reset/route.ts';
import { POST as postDiscoverySignal } from '../src/app/api/discovery/signals/route.ts';
import { shouldAcceptDiscoveryResponse } from '../src/features/discovery/model/personalization-context.ts';
import { signGuestLeaseToken } from '../src/server/discovery-client.ts';

describe('T038/T039 Personalization BFF Routes & Late-Response Guard', () => {
  let coreServer: Server;
  let coreUrl = '';
  const forwardedSignals: Array<{ scope: string | string[] | undefined; body: unknown }> = [];
  const prevUrl = process.env.CINEMA_CORE_URL;
  const accountId = '01955000-0000-7000-8000-000000000002';

  before(async () => {
    coreServer = createServer((req, res) => {
      if (req.url === '/api/auth/get-session' && req.headers.cookie === 'auth_session=active') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          user: { id: accountId, email: 'fixture@example.com', name: 'Fixture User', emailVerified: true, accountStatus: 'ACTIVE' },
          session: {
            id: 'sess-fixture', mode: 'STANDARD', expiresAt: '2026-12-05T00:00:00.000Z',
            absoluteExpiresAt: '2026-12-05T01:00:00.000Z',
          },
        }));
        return;
      }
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
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          forwardedSignals.push({ scope: req.headers['x-discovery-scope-marker'], body: JSON.parse(raw) });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accepted: true }));
        });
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
        body: JSON.stringify({
          signalType: 'MOVIE_VIEW', movieId: 'mov_1',
          snapshot: { scopeMarker: 'public:default', stateRevision: 1 },
        }),
      }),
    );
    assert.equal(ignoredPublic.status, 200);
    const body = (await ignoredPublic.json()) as { data: { accepted: boolean } };
    assert.equal(body.data.accepted, false);
  });

  it('PR-28-R02 preserves the observed revision and drops signals for a previous scope', async () => {
    const leaseId = 'lease_r02_guest';
    const scopeMarker = `guest:${createHash('sha256').update(leaseId).digest('hex').slice(0, 16)}`;
    const send = (marker: string, extra?: object) => postDiscoverySignal(new Request(
      'http://localhost:3000/api/discovery/signals',
      {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          cookie: `d01_guest_lease=${signGuestLeaseToken(leaseId)}`,
          'x-discovery-scope-marker': 'account:forged',
        },
        body: JSON.stringify({
          snapshot: { scopeMarker: marker, stateRevision: 5 },
          signalType: 'MOVIE_VIEW', movieId: 'mov_1', ...extra,
        }),
      },
    ));
    const before = forwardedSignals.length;
    const stale = await send('guest:old');
    assert.equal((await stale.json()).data.accepted, false);
    assert.equal((await send(scopeMarker, { accountId: 'usr_other' })).status, 400);
    assert.equal(forwardedSignals.length, before);
    const ok = await send(scopeMarker);
    assert.equal((await ok.json()).data.accepted, true);
    assert.deepEqual(forwardedSignals.at(-1), {
      scope: scopeMarker,
      body: { snapshot: { scopeMarker, stateRevision: 5 }, signalType: 'MOVIE_VIEW', movieId: 'mov_1' },
    });
  });

  it('PR-28-R02 requires the observed account epoch and forwards it unchanged', async () => {
    const originalIdentity = process.env.IDENTITY_SERVICE_URL;
    process.env.IDENTITY_SERVICE_URL = coreUrl;
    const scopeMarker = `account:${createHash('sha256').update(accountId).digest('hex').slice(0, 16)}`;
    const send = (resetEpoch?: number) => postDiscoverySignal(new Request(
      'http://localhost:3000/api/discovery/signals',
      {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000', 'content-type': 'application/json', cookie: 'auth_session=active',
        },
        body: JSON.stringify({
          snapshot: { scopeMarker, stateRevision: 4, resetEpoch },
          signalType: 'MOVIE_VIEW', movieId: 'mov_1',
        }),
      },
    ));
    try {
      const before = forwardedSignals.length;
      assert.equal((await (await send()).json()).data.accepted, false);
      assert.equal(forwardedSignals.length, before);
      assert.equal((await (await send(2)).json()).data.accepted, true);
      assert.deepEqual(forwardedSignals.at(-1), {
        scope: scopeMarker,
        body: { snapshot: { scopeMarker, stateRevision: 4, resetEpoch: 2 }, signalType: 'MOVIE_VIEW', movieId: 'mov_1' },
      });
    } finally {
      if (originalIdentity === undefined) delete process.env.IDENTITY_SERVICE_URL;
      else process.env.IDENTITY_SERVICE_URL = originalIdentity;
    }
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

  it('PR-28-R04 accepts unranked fallback results while personalization is on', () => {
    const active = { scopeMarker: 'account:current', stateRevision: 5, mode: 'ON' as const };
    const response = {
      executionMode: 'SOURCE_FALLBACK' as const,
      scopeMarker: active.scopeMarker, stateRevision: 0, personalizationApplied: false,
    };
    assert.equal(shouldAcceptDiscoveryResponse({ active, response }), true);
    assert.equal(shouldAcceptDiscoveryResponse({ active, response: { ...response, personalizationApplied: true } }), false);
    assert.equal(shouldAcceptDiscoveryResponse({ active, response: { ...response, scopeMarker: 'account:previous' } }), false);
  });
});
