// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CustomerRegistrationErrorCode,
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
} from '@platform/contracts';
import { describe, expect, it, vi } from 'vitest';
import { POST as registerRoutePost } from '../src/app/api/auth/register/route.ts';
import { authClient, RegistrationClientError } from '../src/lib/auth-client.ts';
import { createRegisterBffHandler } from '../src/server/register-bff.ts';

function buildValidRequest(
  overrides: {
    headers?: Record<string, string>;
    body?: unknown;
    url?: string;
    method?: string;
  } = {}
): Request {
  return new Request(overrides.url ?? 'http://127.0.0.1:3000/api/auth/register', {
    method: overrides.method ?? 'POST',
    headers: {
      Origin: 'http://127.0.0.1:3000',
      'Content-Type': 'application/json',
      ...overrides.headers,
    },
    body:
      overrides.method === 'GET'
        ? undefined
        : typeof overrides.body === 'string'
          ? overrides.body
          : JSON.stringify(
              overrides.body ?? {
                fullName: 'Nguyễn Minh Anh',
                email: 'minhanh@example.com',
                password: 'CinoraAgentPassphrase2026!',
                phone: '0912345678',
              }
            ),
  });
}

describe('A-01 (007) Web BFF Registration Route & Error Classification', () => {
  it('enforces CSRF, query-param, body size (16 KiB), and malformed JSON boundaries before upstream call', async () => {
    const fetchMock = vi.fn();
    const handler = createRegisterBffHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      internalServiceKey: 'dev_only_internal_service_key_32_characters_ok',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const getRes = await handler(buildValidRequest({ method: 'GET' }));
    expect(getRes.status).toBe(405);

    const queryRes = await handler(
      buildValidRequest({ url: 'http://127.0.0.1:3000/api/auth/register?debug=1' })
    );
    expect(queryRes.status).toBe(400);

    const badOrigin = await handler(
      buildValidRequest({ headers: { Origin: 'https://evil.example' } })
    );
    expect(badOrigin.status).toBe(403);

    const crossSite = await handler(
      buildValidRequest({ headers: { 'Sec-Fetch-Site': 'cross-site' } })
    );
    expect(crossSite.status).toBe(403);

    const hugeBody = await handler(
      buildValidRequest({
        body: JSON.stringify({
          fullName: 'A'.repeat(20 * 1024),
          email: 'minhanh@example.com',
          password: 'CinoraAgentPassphrase2026!',
        }),
      })
    );
    expect(hugeBody.status).toBe(413);

    const badJson = await handler(buildValidRequest({ body: '{invalid-json' }));
    expect(badJson.status).toBe(400);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards internal service key + valid single client IP and strips any upstream Set-Cookie on 200', async () => {
    let capturedHeaders: Headers | null = null;
    let capturedUrl = '';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          success: true,
          message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'better-auth.session_token=must_never_leak; Path=/',
          },
        }
      );
    });

    const handler = createRegisterBffHandler({
      identityBaseUrl: 'http://127.0.0.1:4010',
      trustedWebOrigins: ['http://127.0.0.1:3000'],
      internalServiceKey: 'internal_service_key_minimum_32_characters_value',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await handler(
      buildValidRequest({
        headers: {
          'X-Forwarded-For': '203.0.113.55, 10.0.0.2',
        },
      })
    );

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe('http://127.0.0.1:4010/api/v1/identity/register');
    expect(capturedHeaders!.get('x-internal-service-key')).toBe(
      'internal_service_key_minimum_32_characters_value'
    );
    expect(capturedHeaders!.get('x-original-client-ip')).toBe('203.0.113.55');
    expect(res.headers.getSetCookie()).toEqual([]);

    const json = await res.json();
    expect(json).toEqual({
      success: true,
      message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
    });
  });

  it('handles all 7 upstream failure & malformed response classifications accurately', async () => {
    const loggedLines: string[] = [];
    const makeHandler = (mockFetch: typeof fetch, baseUrl: string | undefined = 'http://127.0.0.1:4010') =>
      createRegisterBffHandler({
        identityBaseUrl: baseUrl,
        trustedWebOrigins: ['http://127.0.0.1:3000'],
        internalServiceKey: 'SENTINEL_SERVICE_KEY_32_CHARACTERS_MINIMUM_OK',
        fetchImpl: mockFetch,
        logger: (line) => loggedLines.push(line),
      });

    // 1. Upstream 401 UNAUTHORIZED_INTERNAL_CALL -> 500 INTERNAL_ERROR (internal logged)
    const h1 = makeHandler(async () =>
      Response.json(
        {
          success: false,
          code: CustomerRegistrationErrorCode.UNAUTHORIZED_INTERNAL_CALL,
          message: 'Internal secret mismatch detail',
        },
        { status: 401 }
      )
    );
    const r1 = await h1(buildValidRequest());
    expect(r1.status).toBe(500);
    const j1 = await r1.json();
    expect(j1.code).toBe(CustomerRegistrationErrorCode.INTERNAL_ERROR);
    expect(j1.message).not.toContain('Internal secret mismatch');

    // 2. Upstream 400 MALFORMED_FORWARDED_IP -> 500 INTERNAL_ERROR (internal logged)
    const h2 = makeHandler(async () =>
      Response.json(
        {
          success: false,
          code: CustomerRegistrationErrorCode.MALFORMED_FORWARDED_IP,
          message: 'Proxy header malformed detail',
        },
        { status: 400 }
      )
    );
    const r2 = await h2(buildValidRequest());
    expect(r2.status).toBe(500);
    const j2 = await r2.json();
    expect(j2.code).toBe(CustomerRegistrationErrorCode.INTERNAL_ERROR);
    expect(j2.message).not.toContain('Proxy header malformed');

    // 3. Upstream 400 PASSWORD_IN_BLOCKLIST -> pass-through 400 + fieldErrors
    const h3 = makeHandler(async () =>
      Response.json(
        {
          success: false,
          code: CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST,
          message: 'Mật khẩu quá phổ biến.',
          fieldErrors: { password: 'Mật khẩu quá phổ biến.' },
        },
        { status: 400 }
      )
    );
    const r3 = await h3(buildValidRequest());
    expect(r3.status).toBe(400);
    const j3 = await r3.json();
    expect(j3.code).toBe(CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST);
    expect(j3.fieldErrors?.password).toBe('Mật khẩu quá phổ biến.');

    // 4. Upstream 429 RATE_LIMIT_EXCEEDED -> pass-through 429 + Retry-After header
    const h4 = makeHandler(async () =>
      Response.json(
        {
          success: false,
          code: CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
          message: 'Quá nhiều yêu cầu.',
        },
        { status: 429, headers: { 'Retry-After': '900' } }
      )
    );
    const r4 = await h4(buildValidRequest());
    expect(r4.status).toBe(429);
    expect(r4.headers.get('retry-after')).toBe('900');

    // 5. Upstream 503 SERVICE_UNAVAILABLE -> pass-through 503
    const h5 = makeHandler(async () =>
      Response.json(
        {
          success: false,
          code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
          message: 'Bảo trì.',
        },
        { status: 503 }
      )
    );
    const r5 = await h5(buildValidRequest());
    expect(r5.status).toBe(503);

    // 6. Network outage / fetch throws -> 503 SERVICE_UNAVAILABLE
    const h6 = makeHandler(async () => {
      throw new Error('ECONNREFUSED');
    });
    const r6 = await h6(buildValidRequest());
    expect(r6.status).toBe(503);
    expect((await r6.json()).code).toBe(CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE);

    // 7. Malformed JSON on upstream 200 -> 500 INTERNAL_ERROR
    const h7 = makeHandler(async () => new Response('not-json', { status: 200 }));
    const r7 = await h7(buildValidRequest());
    expect(r7.status).toBe(500);
    expect((await r7.json()).code).toBe(CustomerRegistrationErrorCode.INTERNAL_ERROR);

    // Sentinel zero-leak check across all emitted BFF logs & responses (PWD-006)
    const sentinelHandler = makeHandler(async () => {
      throw new Error('sentinel timeout');
    });
    await sentinelHandler(
      buildValidRequest({
        body: {
          fullName: 'Sentinel Name',
          email: 'sentinel-leak@test.local',
          password: 'SENTINEL_PWD_SECRET_2026_ULTRA_UNIQUE_XYZ',
          phone: '0987654321',
        },
      })
    );

    const joinedLogs = loggedLines.join('\n');
    expect(joinedLogs).not.toContain('SENTINEL_PWD_SECRET_2026_ULTRA_UNIQUE_XYZ');
    expect(joinedLogs).not.toContain('SENTINEL_SERVICE_KEY_32_CHARACTERS_MINIMUM_OK');
    expect(joinedLogs).not.toContain('sentinel-leak@test.local');
    expect(joinedLogs).not.toContain('0987654321');
  });

  it('wires Next.js route POST /api/auth/register with authClient.registerCustomer end-to-end', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/v1/identity/register' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const prevUrl = process.env.IDENTITY_SERVICE_URL;
    process.env.IDENTITY_SERVICE_URL = `http://127.0.0.1:${port}`;

    try {
      const result = await authClient.registerCustomer(
        {
          fullName: 'Nguyễn Văn A',
          email: 'nguyenvana@example.com',
          password: 'CinoraAgentPassphrase2026!',
        },
        {
          fetchImpl: async (input, init) => {
            return registerRoutePost(
              new Request(`http://127.0.0.1:3000${String(input)}`, {
                method: init?.method,
                headers: {
                  Origin: 'http://127.0.0.1:3000',
                  'Content-Type': 'application/json',
                },
                body: init?.body,
              })
            );
          },
        }
      );

      expect(result.success).toBe(true);
      expect(result.message).toBe(UNIFIED_REGISTRATION_SUCCESS_MESSAGE);

      // Verify client error mapping on 429
      await expect(
        authClient.registerCustomer(
          {
            fullName: 'Nguyễn Văn A',
            email: 'nguyenvana@example.com',
            password: 'CinoraAgentPassphrase2026!',
          },
          {
            fetchImpl: async () =>
              Response.json(
                {
                  success: false,
                  code: CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
                  message: 'Quá giới hạn.',
                },
                { status: 429, headers: { 'Retry-After': '120' } }
              ),
          }
        )
      ).rejects.toMatchObject({
        name: 'RegistrationClientError',
        code: CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
        status: 429,
        retryAfterSeconds: 120,
      } satisfies Partial<RegistrationClientError>);
    } finally {
      if (prevUrl === undefined) {
        delete process.env.IDENTITY_SERVICE_URL;
      } else {
        process.env.IDENTITY_SERVICE_URL = prevUrl;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
