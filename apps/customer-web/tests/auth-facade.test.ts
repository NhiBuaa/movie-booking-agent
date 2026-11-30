// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccountStatus,
  AuthErrorCode,
  LogoutState,
  SessionMode,
} from '@platform/contracts';
import { describe, expect, it, vi } from 'vitest';
import { GET as routeGet, POST as routePost } from '../src/app/api/auth/[...path]/route.ts';
import { authClient, AuthClientError } from '../src/lib/auth-client.ts';
import { createAuthFacadeHandler } from '../src/server/identity-client.ts';

describe('T015 Web Auth BFF facade & client', () => {
  const sampleSnapshot = {
    user: {
      id: '01955000-0000-7000-8000-000000000001',
      email: 'verified@test.cinora.local',
      name: 'Minh Anh',
      emailVerified: true,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: '01955000-0000-7000-8000-000000000010',
      mode: SessionMode.STANDARD,
      expiresAt: '2026-11-29T07:30:00.000Z',
      absoluteExpiresAt: '2026-11-29T19:00:00.000Z',
    },
  };

  it('rejects non-allowlisted paths/methods and untrusted origins before proxying upstream', async () => {
    const fetchMock = vi.fn();
    const handler = createAuthFacadeHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    for (const badPath of [['sign-up', 'email'], ['sign-out'], ['reset-password'], ['..', 'admin'], ['get-session', 'extra']]) {
      const res = await handler(
        new Request('http://127.0.0.1:3000/api/auth/' + badPath.join('/'), {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
          body: '{}',
        }),
        badPath
      );
      expect(res.status, badPath.join('/')).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    }

    // Wrong HTTP method on allowlisted path
    const wrongMethod = await handler(
      new Request('http://127.0.0.1:3000/api/auth/get-session', {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      ['get-session']
    );
    expect(wrongMethod.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();

    // Cross-site / untrusted Origin rejected with 403
    const badOrigin = await handler(
      new Request('http://127.0.0.1:3000/api/auth/logout-current', {
        method: 'POST',
        headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      ['logout-current']
    );
    expect(badOrigin.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards multiple Set-Cookie headers individually, normalizes to BFF ApiResponse<AuthSnapshot>, and strips any leaked token', async () => {
    const upstreamHeaders = new Headers({ 'content-type': 'application/json' });
    upstreamHeaders.append(
      'set-cookie',
      'better-auth.session_token=tok123.sig; Path=/; HttpOnly; SameSite=Lax'
    );
    upstreamHeaders.append(
      'set-cookie',
      'better-auth.dont_remember=true.sig; Path=/; HttpOnly; SameSite=Lax'
    );

    let capturedUrl = '';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          ...sampleSnapshot,
          token: 'must-never-reach-web-js',
          redirect: false,
        }),
        { status: 200, headers: upstreamHeaders }
      );
    });

    const handler = createAuthFacadeHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await handler(
      new Request('http://127.0.0.1:3000/api/auth/sign-in/email', {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'verified@test.cinora.local',
          password: 'correct horse battery staple',
          rememberMe: false,
        }),
      }),
      ['sign-in', 'email']
    );

    expect(capturedUrl).toBe('http://127.0.0.1:4010/api/auth/sign-in/email');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, private');

    // Individual Set-Cookie headers preserved without joining
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain('better-auth.session_token=tok123.sig');
    expect(cookies[1]).toContain('better-auth.dont_remember=true.sig');

    const jsonText = await res.text();
    expect(jsonText).not.toContain('must-never-reach-web-js');
    const json = JSON.parse(jsonText) as { success: boolean; data: typeof sampleSnapshot };
    expect(json.success).toBe(true);
    expect(json.data).toEqual(sampleSnapshot);
  });

  it('distinguishes get-session unauthenticated null from 503 outage and never fakes login or ENDED', async () => {
    // 1. Unauthenticated raw null -> { success: true, data: null }
    const nullHandler = createAuthFacadeHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      fetchImpl: (async () =>
        new Response('null', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    const unauthRes = await nullHandler(
      new Request('http://127.0.0.1:3000/api/auth/get-session'),
      ['get-session']
    );
    expect(unauthRes.status).toBe(200);
    expect((await unauthRes.json()) as { success: boolean; data: null }).toMatchObject({
      success: true,
      data: null,
    });

    // 2. Network error on get-session -> MUST be 503 AUTH_UNAVAILABLE, NEVER null
    const downHandler = createAuthFacadeHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    const outageGet = await downHandler(
      new Request('http://127.0.0.1:3000/api/auth/get-session'),
      ['get-session']
    );
    expect(outageGet.status).toBe(503);
    expect((await outageGet.json()) as { success: false; error: { code: string } }).toMatchObject({
      success: false,
      error: { code: AuthErrorCode.AUTH_UNAVAILABLE },
    });

    // 3. Logout outage -> MUST return 503 LOGOUT_UNCONFIRMED and NEVER pass fake ENDED
    const outageLogout = await downHandler(
      new Request('http://127.0.0.1:3000/api/auth/logout-current', {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
      }),
      ['logout-current']
    );
    expect(outageLogout.status).toBe(503);
    expect((await outageLogout.json()) as { success: false; error: { code: string } }).toMatchObject({
      success: false,
      error: { code: AuthErrorCode.LOGOUT_UNCONFIRMED },
    });

    // 4. Client rejects error envelope via AuthClientError without returning fake success
    await expect(
      authClient.signInEmail(
        { email: 'a@b.com', password: 'pw', rememberMe: false },
        {
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                success: false,
                error: { code: AuthErrorCode.AUTH_RATE_LIMITED, message: 'Too fast' },
                timestamp: '2026-11-29T07:00:00.000Z',
              }),
              {
                status: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '900' },
              }
            )) as unknown as typeof fetch,
        }
      )
    ).rejects.toMatchObject<Partial<AuthClientError>>({
      status: 429,
      code: AuthErrorCode.AUTH_RATE_LIMITED,
      retryAfterSeconds: 900,
    });

    // 5. Client validates Logout ENDED cleanly
    const okLogout = await authClient.logoutCurrent({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: { state: LogoutState.ENDED },
            timestamp: '2026-11-29T07:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch,
    });
    expect(okLogout.state).toBe('ENDED');
  });

  it('round-trips sign-in/identifier, sign-in/email, get-session, session/touch, and logout-current through Next route over HTTP', async () => {
    const capturedBodies: Array<{ url: string; body: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        capturedBodies.push({ url: req.url ?? '', body: bodyText });
        if ((req.url === '/api/auth/sign-in/email' || req.url === '/api/auth/sign-in/identifier') && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': [
              'better-auth.session_token=http_tok.sig; Path=/; HttpOnly; SameSite=Lax',
              'better-auth.dont_remember=true.sig; Path=/; HttpOnly; SameSite=Lax',
            ],
          });
          res.end(JSON.stringify({ ...sampleSnapshot, token: 'raw-token-must-strip' }));
          return;
        }
        if (req.url === '/api/auth/get-session' && req.method === 'GET') {
          const hasCookie = (req.headers.cookie ?? '').includes('http_tok.sig');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(hasCookie ? { ...sampleSnapshot, token: 'raw-token-must-strip' } : null));
          return;
        }
        if (req.url === '/api/auth/session/touch' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(sampleSnapshot));
          return;
        }
        if (req.url === '/api/auth/logout-current' && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
          });
          res.end(JSON.stringify({ state: LogoutState.ENDED }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const prevIdentityUrl = process.env.IDENTITY_SERVICE_URL;
    process.env.IDENTITY_SERVICE_URL = `http://127.0.0.1:${port}`;

    try {
      const signInIdRes = await routePost(
        new Request('http://127.0.0.1:3000/api/auth/sign-in/identifier', {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: ' 0912 345 678 ',
            password: 'correct horse battery staple',
            rememberMe: false,
          }),
        }),
        { params: Promise.resolve({ path: ['sign-in', 'identifier'] }) }
      );
      expect(signInIdRes.status).toBe(200);
      expect(JSON.parse(capturedBodies[0]!.body)).toEqual({
        identifier: '+84912345678',
        password: 'correct horse battery staple',
        rememberMe: false,
      });

      const signInRes = await routePost(
        new Request('http://127.0.0.1:3000/api/auth/sign-in/email', {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'VERIFIED@TEST.CINORA.LOCAL',
            password: 'correct horse battery staple',
            rememberMe: false,
          }),
        }),
        { params: Promise.resolve({ path: ['sign-in', 'email'] }) }
      );
      expect(signInRes.status).toBe(200);
      expect(signInRes.headers.getSetCookie()).toHaveLength(2);
      const signInBody = await signInRes.text();
      expect(signInBody).not.toContain('raw-token-must-strip');

      const badIdentifier = await routePost(
        new Request('http://127.0.0.1:3000/api/auth/sign-in/identifier', {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: 'invalid-phone-123',
            password: 'secret',
            rememberMe: false,
          }),
        }),
        { params: Promise.resolve({ path: ['sign-in', 'identifier'] }) }
      );
      expect(badIdentifier.status).toBe(400);

      const getRes = await routeGet(
        new Request('http://127.0.0.1:3000/api/auth/get-session', {
          headers: { Cookie: 'better-auth.session_token=http_tok.sig' },
        }),
        { params: Promise.resolve({ path: ['get-session'] }) }
      );
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { success: boolean; data: typeof sampleSnapshot };
      expect(getJson.data.user.email).toBe('verified@test.cinora.local');

      const touchRes = await routePost(
        new Request('http://127.0.0.1:3000/api/auth/session/touch', {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'Content-Type': 'application/json',
            Cookie: 'better-auth.session_token=http_tok.sig',
          },
          body: '{}',
        }),
        { params: Promise.resolve({ path: ['session', 'touch'] }) }
      );
      expect(touchRes.status).toBe(200);

      const logoutRes = await routePost(
        new Request('http://127.0.0.1:3000/api/auth/logout-current', {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:3000',
            'Content-Type': 'application/json',
            Cookie: 'better-auth.session_token=http_tok.sig',
          },
          body: '{}',
        }),
        { params: Promise.resolve({ path: ['logout-current'] }) }
      );
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.getSetCookie()[0]).toContain('Max-Age=0');
    } finally {
      if (prevIdentityUrl === undefined) {
        delete process.env.IDENTITY_SERVICE_URL;
      } else {
        process.env.IDENTITY_SERVICE_URL = prevIdentityUrl;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
