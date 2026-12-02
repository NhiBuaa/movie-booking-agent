import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GUEST_LEASE_COOKIE_NAME,
  buildClearGuestLeaseSetCookie,
  buildGuestLeaseSetCookie,
  callOwnerServiceJson,
  discoveryJsonSuccess,
  resolveDiscoveryScope,
  signGuestLeaseToken,
  validateMutationRequestCsrf,
  validatePostQueryRequestOrigin,
  verifyGuestLeaseToken,
} from '../src/server/discovery-client.ts';
import {
  clearEdgeDiagnosticsForTest,
  getEdgeDiagnosticsForTest,
} from '../src/server/discovery-diagnostics.ts';

const TEST_SECRET = 'test_only_discovery_lease_signing_secret_32_chars';

describe('T007 Discovery BFF Client — Auth Boundary, Guest Lease & Safe Degradation', () => {
  it('signs and verifies guest lease tokens cleanly without embedding raw queries or PII', () => {
    const token = signGuestLeaseToken('lease_abc_12345', TEST_SECRET);
    assert.equal(verifyGuestLeaseToken(token, TEST_SECRET), 'lease_abc_12345');
    assert.equal(verifyGuestLeaseToken(`${token}tampered`, TEST_SECRET), null);
    assert.equal(verifyGuestLeaseToken('no_sig', TEST_SECRET), null);

    const cookieStr = buildGuestLeaseSetCookie(
      'lease_abc_12345',
      new Request('https://cinora.local/api/discovery/personalization/state'),
      { secret: TEST_SECRET },
    );
    assert.match(cookieStr, /HttpOnly/i);
    assert.match(cookieStr, /SameSite=Lax/i);
    assert.match(cookieStr, /Secure/i);

    const clearStr = buildClearGuestLeaseSetCookie(
      new Request('https://cinora.local/api/discovery/personalization/reset'),
    );
    assert.match(clearStr, /Max-Age=0/);
  });

  it('falls back safely to PUBLIC scope with IDENTITY_UNCONFIRMED when Identity fails on discovery browse', async () => {
    const scope = await resolveDiscoveryScope(
      new Request('http://localhost:3000/api/discovery/search', {
        method: 'POST',
        headers: {
          cookie: 'better-auth.session_token=stale-session-token',
        },
      }),
      {
        identityBaseUrl: 'http://identity-service:4010',
        fetchImpl: async () => new Response(JSON.stringify({ error: 'down' }), { status: 503 }),
      },
    );

    assert.equal(scope.scopeType, 'PUBLIC');
    assert.equal(scope.identityUnconfirmed, true);
    assert.equal(scope.accountStatus, 'UNCONFIRMED');
    assert.deepEqual(scope.issues, ['IDENTITY_UNCONFIRMED']);
    assert.equal(scope.accountId, null);
  });

  it('blocks personalization learning for PENDING_CLOSURE and LOCKED accounts without leaking profile scope', async () => {
    const pendingScope = await resolveDiscoveryScope(
      new Request('http://localhost:3000/api/discovery/personalization', {
        headers: { cookie: 'better-auth.session_token=tok_pending' },
      }),
      {
        identityBaseUrl: 'http://identity-service:4010',
        fetchImpl: async () =>
          Response.json({
            session: {
              id: 'sess_1',
              mode: 'STANDARD',
              expiresAt: '2026-12-10T00:00:00Z',
              absoluteExpiresAt: '2026-12-11T00:00:00Z',
            },
            user: {
              id: 'usr_pending',
              email: 'pending@example.com',
              name: 'Pending User',
              emailVerified: true,
              accountStatus: 'PENDING_CLOSURE',
            },
          }),
      },
    );
    assert.equal(pendingScope.scopeType, 'PUBLIC');
    assert.equal(pendingScope.accountStatus, 'PENDING_CLOSURE');

    const lockedScope = await resolveDiscoveryScope(
      new Request('http://localhost:3000/api/discovery/personalization', {
        headers: { cookie: 'better-auth.session_token=tok_locked' },
      }),
      {
        identityBaseUrl: 'http://identity-service:4010',
        fetchImpl: async () =>
          Response.json({
            session: {
              id: 'sess_2',
              mode: 'STANDARD',
              expiresAt: '2026-12-10T00:00:00Z',
              absoluteExpiresAt: '2026-12-11T00:00:00Z',
            },
            user: {
              id: 'usr_locked',
              email: 'locked@example.com',
              name: 'Locked User',
              emailVerified: true,
              accountStatus: 'LOCKED',
            },
          }),
      },
    );
    assert.equal(lockedScope.scopeType, 'PUBLIC');
    assert.equal(lockedScope.accountId, null);
  });

  it('resolves verified GUEST lease scope only when valid signed cookie is presented', async () => {
    const token = signGuestLeaseToken('lease_guest_001', TEST_SECRET);
    const scope = await resolveDiscoveryScope(
      new Request('http://localhost:3000/api/discovery/search', {
        headers: { cookie: `${GUEST_LEASE_COOKIE_NAME}=${encodeURIComponent(token)}` },
      }),
      { leaseSigningSecret: TEST_SECRET },
    );

    assert.equal(scope.scopeType, 'GUEST');
    assert.equal(scope.guestLeaseId, 'lease_guest_001');
    assert.match(scope.scopeMarker, /^guest:[a-f0-9]{16}$/);
  });

  it('enforces CSRF/origin validation and emits no-store private security headers + sanitized edge diagnostics', async () => {
    assert.equal(
      validateMutationRequestCsrf(
        new Request('http://localhost:3000/api/discovery/personalization/state', {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            'content-type': 'application/json',
          },
        }),
        { trustedWebOrigins: ['http://localhost:3000'] },
      ),
      false,
    );

    assert.equal(
      validatePostQueryRequestOrigin(
        new Request('http://localhost:3000/api/discovery/search', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'cross-site' },
        }),
      ),
      false,
    );

    const res = discoveryJsonSuccess({ ok: true });
    assert.equal(res.headers.get('cache-control'), 'no-store, private');

    clearEdgeDiagnosticsForTest();
    const call = await callOwnerServiceJson(
      'http://cinema-core.invalid',
      '/internal/discovery/search',
      {
        method: 'POST',
        body: { query: 'nguyen van a' },
        diagnosticService: 'cinema-core',
        timeoutMs: 50,
      },
      {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    );
    assert.equal(call.ok, false);
    assert.equal(call.status, 503);
    const diags = getEdgeDiagnosticsForTest();
    assert.equal(diags.length, 1);
    assert.equal(JSON.stringify(diags).includes('nguyen van a'), false);
  });

  it('fails closed with IDENTITY_UNCONFIRMED when session cookie exists without identityBaseUrl and rejects missing origin', async () => {
    const scope = await resolveDiscoveryScope(
      new Request('http://localhost:3000/api/discovery/search', {
        method: 'POST',
        headers: { cookie: 'better-auth.session_token=tok_no_identity' },
      }),
      { identityBaseUrl: null },
    );
    assert.equal(scope.scopeType, 'PUBLIC');
    assert.equal(scope.identityUnconfirmed, true);
    assert.deepEqual(scope.issues, ['IDENTITY_UNCONFIRMED']);

    assert.equal(
      validatePostQueryRequestOrigin(
        new Request('http://localhost:3000/api/discovery/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        }),
      ),
      false,
    );

    const prevAllowedOrigins = process.env.WEB_ALLOWED_ORIGINS;
    delete process.env.WEB_ALLOWED_ORIGINS;
    try {
      assert.equal(
        validateMutationRequestCsrf(
          new Request('http://localhost:4305/api/discovery/selection', {
            method: 'POST',
            headers: {
              origin: 'http://127.0.0.1:4305',
              'content-type': 'application/json',
            },
          }),
        ),
        true,
      );
      assert.equal(
        validateMutationRequestCsrf(
          new Request('http://localhost:4305/api/discovery/selection', {
            method: 'POST',
            headers: {
              origin: 'http://127.0.0.1:9999',
              'content-type': 'application/json',
            },
          }),
        ),
        false,
      );
    } finally {
      if (prevAllowedOrigins !== undefined) {
        process.env.WEB_ALLOWED_ORIGINS = prevAllowedOrigins;
      }
    }
  });
});
