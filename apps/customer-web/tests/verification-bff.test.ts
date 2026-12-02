import { describe, expect, it, vi } from 'vitest';
import {
  UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
  UNIFIED_VERIFICATION_REJECTED_MESSAGE,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
  VERIFICATION_USER_MISMATCH_MESSAGE,
} from '@platform/contracts';
import {
  handleAuthenticatedSendVerificationBff,
  handleVerificationRequestBff,
  handleVerifyEmailOtpBff,
} from '../src/server/verification-bff.ts';

describe('A-02 Customer Web BFF Verification routes', () => {
  it('public /request validates email syntax locally, enforces CSRF & trusted proxy IP rules, generates fresh correlation ID, and never returns Set-Cookie', async () => {
    const invalidRes = await handleVerificationRequestBff(
      new Request('http://localhost:3000/api/auth/verification/request', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: '0912345678' }),
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
      }
    );
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await invalidRes.json()).error.code).toBe('INVALID_INPUT');

    const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const okRes = await handleVerificationRequestBff(
      new Request('http://localhost:3000/api/auth/verification/request', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-forwarded-for': '198.51.100.9, 203.0.113.10, 10.0.0.1',
          'x-real-ip': '192.0.2.100',
          'x-verification-ingress-key': 'synthetic-verification-ingress-key-01',
          'x-correlation-id': 'spoofed-client-correlation-id',
          cookie: 'ignored-guest-cookie=abc',
        },
        body: JSON.stringify({ email: '  An.Nguyen@Example.COM  ' }),
      }),
      {
        identityServiceUrl: 'http://identity.local:4010',
        trustedWebOrigins: ['http://localhost:3000'],
        trustProxy: true,
        ingressKey: 'synthetic-verification-ingress-key-01',
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
        fetchImpl: async (url, init) => {
          captured.push({
            url: String(url),
            headers: init?.headers as Record<string, string>,
            body: String(init?.body),
          });
          return new Response(
            JSON.stringify({
              accepted: true,
              message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
              cooldownSeconds: 60,
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Set-Cookie': 'rogue=should-not-leak',
              },
            }
          );
        },
      }
    );

    expect(okRes.status).toBe(200);
    expect(okRes.headers.getSetCookie()).toEqual([]);
    expect(okRes.headers.get('vary')).toBe('Cookie, Origin');
    expect(captured[0]!.url).toBe('http://identity.local:4010/api/v1/identity/email-verification/request');
    expect(captured[0]!.headers['X-Original-Client-IP']).toBe('192.0.2.100');
    expect(captured[0]!.headers['X-Verification-Ingress-Key']).toBeUndefined();
    expect(captured[0]!.headers['X-Correlation-Id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(captured[0]!.headers['X-Correlation-Id']).not.toBe('spoofed-client-correlation-id');
    expect(captured[0]!.headers['Cookie']).toBeUndefined();
    expect(JSON.parse(captured[0]!.body)).toEqual({ email: 'an.nguyen@example.com' });
  });

  it.each([
    { key: undefined, ip: '192.0.2.101' },
    { key: 'untrusted-verification-ingress-key-01', ip: '192.0.2.101' },
    { key: 'synthetic-verification-ingress-key-01', ip: '192.0.2.101, 192.0.2.102' },
  ])('rejects an unverified ingress or ambiguous IP before contacting Identity', async ({ key, ip }) => {
    let contactedIdentity = false;
    const response = await handleVerificationRequestBff(
      new Request('http://localhost:3000/api/auth/verification/request', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'X-Real-IP': ip,
          ...(key ? { 'X-Verification-Ingress-Key': key } : {}),
        },
        body: JSON.stringify({ email: 'customer@example.com' }),
      }),
      {
        identityServiceUrl: 'http://identity.local:4010',
        trustedWebOrigins: ['http://localhost:3000'],
        trustProxy: true,
        ingressKey: 'synthetic-verification-ingress-key-01',
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
        fetchImpl: async () => {
          contactedIdentity = true;
          return new Response(JSON.stringify({ accepted: true }));
        },
      }
    );
    expect(response.status).toBe(403);
    expect(contactedIdentity).toBe(false);
  });

  it('passes distinct authenticated ingress addresses to Identity for rate limiting', async () => {
    const ingressKey = 'synthetic-verification-ingress-key-01';
    const forwarded: Array<string | null> = [];
    for (const ip of ['192.0.2.101', '192.0.2.102']) {
      const response = await handleVerificationRequestBff(
        new Request('http://localhost:3000/api/auth/verification/request', {
          method: 'POST',
          headers: {
            Origin: 'http://localhost:3000',
            'Content-Type': 'application/json',
            'X-Real-IP': ip,
            'X-Verification-Ingress-Key': ingressKey,
          },
          body: JSON.stringify({ email: 'customer@example.com' }),
        }),
        {
          identityServiceUrl: 'http://identity.local:4010',
          trustedWebOrigins: ['http://localhost:3000'],
          trustProxy: true,
          ingressKey,
          internalServiceKey: 'test-internal-service-key-min-32-chars!!',
          fetchImpl: async (_url, init) => {
            forwarded.push(new Headers(init?.headers).get('X-Original-Client-IP'));
            return Response.json({
              accepted: true,
              message: UNIFIED_VERIFICATION_RESEND_MESSAGE,
              cooldownSeconds: 60,
            });
          },
        }
      );
      expect(response.status).toBe(200);
    }
    expect(forwarded).toEqual(['192.0.2.101', '192.0.2.102']);
  });

  it('authenticated /send rejects missing session cookie with 401 and forwards valid session cookie', async () => {
    const unauth = await handleAuthenticatedSendVerificationBff(
      new Request('http://localhost:3000/api/auth/verification/send', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
      }
    );
    expect(unauth.status).toBe(401);
    expect((await unauth.json()).error.code).toBe('AUTH_REQUIRED');

    const sent = await handleAuthenticatedSendVerificationBff(
      new Request('http://localhost:3000/api/auth/verification/send', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          cookie: 'better-auth.session_token=sig123',
        },
        body: '{}',
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              sent: true,
              alreadyVerified: false,
              message: 'Sent',
              cooldownSeconds: 60,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ),
      }
    );
    expect(sent.status).toBe(200);
    expect((await sent.json()).sent).toBe(true);
  });

  it('forwards only a valid displayed resend email and preserves the session mismatch response', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false,
      error: { code: 'USER_MISMATCH', message: 'From Identity' },
    }, { status: 403 }));
    const deps = {
      fetchImpl,
      trustedWebOrigins: ['http://localhost:3000'],
      internalServiceKey: 'test-internal-service-key-min-32-chars!!',
    };
    const request = (body: unknown) => new Request('http://localhost:3000/api/auth/verification/send', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/json',
        cookie: 'session=current-customer',
      },
      body: JSON.stringify(body),
    });
    const invalid = await handleAuthenticatedSendVerificationBff(request({ email: 'invalid' }), deps);
    expect(invalid.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const mismatch = await handleAuthenticatedSendVerificationBff(request({ email: ' Displayed.User@Example.COM ' }), deps);
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toMatchObject({
      error: { code: 'USER_MISMATCH', message: VERIFICATION_USER_MISMATCH_MESSAGE },
    });
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('cookie')).toBe('session=current-customer');
    expect(JSON.parse(String(init?.body))).toEqual({ email: 'displayed.user@example.com' });
  });

  it('dual-mode /verify preserves leading zeros, enforces email in unauthenticated mode, and enforces BFF boundary guards (#12, #14)', async () => {
    // Missing email while unauthenticated -> 400 INVALID_INPUT before hitting Identity
    const missingEmail = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ otp: '042-819' }),
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
      }
    );
    expect(missingEmail.status).toBe(400);

    // Unauthenticated valid submit -> forwards normalized OTP `007420`, strips Set-Cookie, ignores spoofed IP when trustProxy=false
    let forwardedBody = '';
    let capturedHeaders: Record<string, string> = {};
    const guestOk = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.55',
        },
        body: JSON.stringify({ email: 'USER@Example.COM', otp: ' 007-420 ' }),
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        trustProxy: false,
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
        fetchImpl: async (_url, init) => {
          forwardedBody = String(init?.body);
          capturedHeaders = init?.headers as Record<string, string>;
          return new Response(
            JSON.stringify({
              verified: true,
              sessionMode: 'unauthenticated',
              nextAction: 'login',
              message: 'Verified',
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'should-strip=1' },
            }
          );
        },
      }
    );
    expect(guestOk.status).toBe(200);
    expect(guestOk.headers.getSetCookie()).toEqual([]);
    expect(capturedHeaders['X-Original-Client-IP']).toBeUndefined();
    expect(JSON.parse(forwardedBody)).toEqual({ email: 'user@example.com', otp: '007420' });

    // Boundary checks (#12): GET -> 405, query params -> 400, bad Origin -> 403, Sec-Fetch-Site -> 403, chunked >16KiB -> 413, redirect -> 503
    const bffDeps = {
      trustedWebOrigins: ['http://localhost:3000'],
      internalServiceKey: 'test-internal-service-key-min-32-chars!!',
    };

    expect(
      (await handleVerificationRequestBff(new Request('http://localhost:3000/api/auth/verification/request', { method: 'GET' }), bffDeps)).status
    ).toBe(405);

    expect(
      (
        await handleVerificationRequestBff(
          new Request('http://localhost:3000/api/auth/verification/request?bypass=1', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
            body: '{}',
          }),
          bffDeps
        )
      ).status
    ).toBe(400);

    expect(
      (
        await handleVerificationRequestBff(
          new Request('http://localhost:3000/api/auth/verification/request', {
            method: 'POST',
            headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'u@example.com' }),
          }),
          bffDeps
        )
      ).status
    ).toBe(403);

    expect(
      (
        await handleVerificationRequestBff(
          new Request('http://localhost:3000/api/auth/verification/request', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'u@example.com' }),
          }),
          bffDeps
        )
      ).status
    ).toBe(403);

    const streamTooLarge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(17 * 1024).fill(97));
        controller.close();
      },
    });
    expect(
      (
        await handleVerificationRequestBff(
          new Request('http://localhost:3000/api/auth/verification/request', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
            body: streamTooLarge,
            duplex: 'half',
          } as RequestInit),
          bffDeps
        )
      ).status
    ).toBe(413);

    // Upstream redirect (`302`) must NOT be followed -> returns safe 503
    const redirectBlocked = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'user@example.com', otp: '111111' }),
      }),
      {
        ...bffDeps,
        fetchImpl: async (_url, init) => {
          expect(init?.redirect).toBe('manual');
          return new Response(null, { status: 302, headers: { Location: 'http://evil' } });
        },
      }
    );
    expect(redirectBlocked.status).toBe(503);

    // Upstream rejection preserves exact unified shape
    const upstreamReject = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'user@example.com', otp: '111111' }),
      }),
      {
        ...bffDeps,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              success: false,
              error: {
                code: 'EMAIL_VERIFICATION_REJECTED',
                message: UNIFIED_VERIFICATION_REJECTED_MESSAGE,
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          ),
      }
    );
    expect(upstreamReject.status).toBe(400);
    expect((await upstreamReject.json()).error.code).toBe('EMAIL_VERIFICATION_REJECTED');
  });

  it('emits only the documented public response fields and builds Retry-After from validated cooldown', async () => {
    async function forward(status: number, body: unknown) {
      return handleVerificationRequestBff(
        new Request('http://localhost:3000/api/auth/verification/request', {
          method: 'POST',
          headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'customer@example.com' }),
        }),
        {
          trustedWebOrigins: ['http://localhost:3000'],
          internalServiceKey: 'test-internal-service-key-min-32-chars!!',
          fetchImpl: async () => Response.json(body, {
            status,
            headers: { 'Retry-After': '9999', 'Set-Cookie': 'dummy=fixture' },
          }),
        }
      );
    }

    const expected = { accepted: true, message: UNIFIED_VERIFICATION_RESEND_MESSAGE, cooldownSeconds: 60 };
    const accepted = await forward(200, { ...expected, debugHint: 'synthetic fixture' });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get('Retry-After')).toBeNull();
    expect(accepted.headers.getSetCookie()).toEqual([]);
    expect(await accepted.json()).toEqual(expected);

    const limited = await forward(429, {
      success: false,
      error: { code: 'RATE_LIMITED', message: 'synthetic upstream text', retryAfterSeconds: 30 },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('30');
    expect(await limited.json()).toEqual({
      success: false,
      error: { code: 'RATE_LIMITED', message: UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE, retryAfterSeconds: 30 },
    });

    for (const invalid of [
      await forward(201, expected),
      await forward(200, { ...expected, cooldownSeconds: '60' }),
      await forward(400, { success: false, error: { code: 'USER_MISMATCH', message: 'invalid public envelope' } }),
      await forward(429, { success: false, error: { code: 'RATE_LIMITED', message: 'missing cooldown' } }),
    ]) {
      expect(invalid.status).toBe(503);
      expect(invalid.headers.get('Retry-After')).toBeNull();
      expect((await invalid.json()).error.code).toBe('SERVICE_DEGRADED');
    }
  });

  it('forwards the displayed email for verification against the current authenticated session', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(
      { success: false, error: { code: 'USER_MISMATCH', message: 'From Identity' } },
      { status: 403 }
    ));
    const response = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          cookie: 'session=current-customer',
        },
        body: JSON.stringify({
          email: ' Displayed.Customer@Example.com ',
          otp: '012-345',
          sessionMode: 'authenticated',
        }),
      }),
      {
        fetchImpl,
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
      }
    );
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('cookie')).toBe('session=current-customer');
    expect(JSON.parse(String(init?.body))).toEqual({
      email: 'displayed.customer@example.com',
      otp: '012345',
      sessionMode: 'authenticated',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'USER_MISMATCH', message: VERIFICATION_USER_MISMATCH_MESSAGE },
    });
  });

  it('preserves authenticated verification intent if the cookie is absent or expires upstream', async () => {
    const body = { sessionMode: 'authenticated', email: 'customer@example.com', otp: '001234' };
    const request = (cookie?: string) => new Request('http://localhost:3000/api/auth/verification/verify', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(
      { success: false, error: { code: 'AUTH_REQUIRED', message: 'From Identity' } },
      { status: 401 }
    ));
    const deps = {
      fetchImpl,
      trustedWebOrigins: ['http://localhost:3000'],
      internalServiceKey: 'test-internal-service-key-min-32-chars!!',
    };

    const missing = await handleVerifyEmailOtpBff(request(), deps);
    expect(missing.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();

    const expired = await handleVerifyEmailOtpBff(request('session=expired'), deps);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual(body);

    fetchImpl.mockResolvedValueOnce(Response.json({
      verified: true,
      sessionMode: 'unauthenticated',
      nextAction: 'login',
      message: 'Verified',
    }));
    const wrongMode = await handleVerifyEmailOtpBff(request('session=expired'), deps);
    expect(wrongMode.status).toBe(503);
  });

  it('rejects a verification success with inconsistent mode and next action', async () => {
    const response = await handleVerifyEmailOtpBff(
      new Request('http://localhost:3000/api/auth/verification/verify', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'customer@example.com', otp: '001234' }),
      }),
      {
        trustedWebOrigins: ['http://localhost:3000'],
        internalServiceKey: 'test-internal-service-key-min-32-chars!!',
        fetchImpl: async () => Response.json({
          verified: true,
          sessionMode: 'unauthenticated',
          nextAction: 'continue',
          message: 'invalid next action',
        }),
      }
    );
    expect(response.status).toBe(503);
  });
});
