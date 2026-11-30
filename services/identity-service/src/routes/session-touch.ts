import { AuthErrorCode } from '@platform/contracts';
import type pg from 'pg';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRouteContext } from '../server.ts';
import { touchSessionByToken, verifySignedSessionCookieToken } from '../session-policy.ts';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function isAllowedEmptyBody(buffer: Buffer): boolean {
  if (buffer.byteLength === 0) return true;
  const trimmed = buffer.toString('utf8').trim();
  if (trimmed.length === 0) return true;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed as Record<string, unknown>).length === 0
    );
  } catch {
    return false;
  }
}

export interface SessionTouchHandlerDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
}

export function createSessionTouchHandler(deps: SessionTouchHandlerDeps) {
  const { config, pool } = deps;
  const now = deps.now ?? (() => new Date());
  const useSecureCookies = config.baseUrl.startsWith('https://');

  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();

    if (!isAllowedEmptyBody(ctx.bodyBuffer)) {
      ctx.logStep('session_touch_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.BAD_REQUEST, message: 'Session touch expects an empty request body.' },
        400
      );
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );

    if (!token) {
      ctx.logStep('session_touch_no_cred', performance.now() - started, AuthErrorCode.UNAUTHENTICATED, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.UNAUTHENTICATED, message: 'Authentication required.' },
        401
      );
    }

    try {
      const updated = await touchSessionByToken(pool, token, now());
      if (!updated) {
        ctx.logStep('session_touch_expired', performance.now() - started, AuthErrorCode.UNAUTHENTICATED, 'rejected');
        return jsonResponse(
          { code: AuthErrorCode.UNAUTHENTICATED, message: 'Session is expired or inactive.' },
          401
        );
      }

      ctx.logStep('session_touch_ok', performance.now() - started, 'SESSION_TOUCHED', 'ok');
      return jsonResponse(updated.snapshot, 200);
    } catch {
      ctx.logStep('session_touch_error', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Unable to update session lifetime.' },
        503
      );
    }
  };
}
