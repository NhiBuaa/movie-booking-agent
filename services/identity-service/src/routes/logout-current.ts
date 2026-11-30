import { AuthErrorCode, LogoutCurrentResultSchema, LogoutState } from '@platform/contracts';
import type pg from 'pg';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRouteContext } from '../server.ts';
import { verifySignedSessionCookieToken } from '../session-policy.ts';

function jsonResponse(body: unknown, status: number, setCookies: string[] = []): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  for (const cookieHeader of setCookies) {
    headers.append('set-cookie', cookieHeader);
  }
  return new Response(JSON.stringify(body), { status, headers });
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

function buildExpiredAuthCookies(useSecureCookies: boolean): string[] {
  const prefix = useSecureCookies ? '__Secure-' : '';
  const secureFlag = useSecureCookies ? '; Secure' : '';
  const baseAttrs = `; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly${secureFlag}; SameSite=Lax`;
  return [
    `${prefix}better-auth.session_token=${baseAttrs}`,
    `${prefix}better-auth.dont_remember=${baseAttrs}`,
  ];
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export interface LogoutCurrentHandlerDeps {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
}

interface SessionPostconditionRow {
  id: string;
  expires_at: Date | string;
  idle_expires_at: Date | string;
  absolute_expires_at: Date | string;
}

function isStillActiveAtTime(row: SessionPostconditionRow, nowMs: number): boolean {
  return (
    nowMs < toDate(row.expires_at).getTime() &&
    nowMs < toDate(row.idle_expires_at).getTime() &&
    nowMs < toDate(row.absolute_expires_at).getTime()
  );
}

/**
 * Authoritative single-session revocation endpoint:
 * - Never trusts client-supplied target sessionId/token.
 * - Directly queries and deletes from PostgreSQL using signed cookie token from server context.
 * - Verifies postcondition BEFORE emitting cookie expiration headers or returning `ENDED`.
 * - Returns 503 `LOGOUT_UNCONFIRMED` without deleting cookies if any DB stage fails.
 */
export function createLogoutCurrentHandler(deps: LogoutCurrentHandlerDeps) {
  const { config, pool } = deps;
  const now = deps.now ?? (() => new Date());
  const useSecureCookies = config.baseUrl.startsWith('https://');

  return async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();

    if (!isAllowedEmptyBody(ctx.bodyBuffer)) {
      ctx.logStep('logout_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.BAD_REQUEST, message: 'Logout does not accept target identifiers or body fields.' },
        400
      );
    }

    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );

    if (!token) {
      ctx.logStep('logout_no_local_cred', performance.now() - started, LogoutState.NO_VALID_LOCAL_CREDENTIAL, 'ok');
      const payload = LogoutCurrentResultSchema.parse({ state: LogoutState.NO_VALID_LOCAL_CREDENTIAL });
      return jsonResponse(payload, 200);
    }

    // Step 1: Authoritative pre-read (exceptions NEVER swallowed)
    try {
      await pool.query<SessionPostconditionRow>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
    } catch {
      ctx.logStep('logout_read_failed', performance.now() - started, AuthErrorCode.LOGOUT_UNCONFIRMED, 'error');
      return jsonResponse(
        { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Unable to confirm session status on server.' },
        503
      );
    }

    // Step 2: Authoritative idempotent delete of exact session token only
    try {
      await pool.query('DELETE FROM "sessions" WHERE "token" = $1', [token]);
    } catch {
      ctx.logStep('logout_delete_failed', performance.now() - started, AuthErrorCode.LOGOUT_UNCONFIRMED, 'error');
      return jsonResponse(
        { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Unable to revoke session on server.' },
        503
      );
    }

    // Step 3: Postcondition check — prove no valid session remains for this token
    try {
      const checkRes = await pool.query<SessionPostconditionRow>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const remaining = checkRes.rows[0];
      if (remaining && isStillActiveAtTime(remaining, now().getTime())) {
        ctx.logStep(
          'logout_postcheck_still_active',
          performance.now() - started,
          AuthErrorCode.LOGOUT_UNCONFIRMED,
          'error'
        );
        return jsonResponse(
          { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Session revocation postcondition failed.' },
          503
        );
      }
    } catch {
      ctx.logStep('logout_postcheck_failed', performance.now() - started, AuthErrorCode.LOGOUT_UNCONFIRMED, 'error');
      return jsonResponse(
        { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Unable to verify session revocation postcondition.' },
        503
      );
    }

    ctx.logStep('logout_ended', performance.now() - started, LogoutState.ENDED, 'ok');
    const payload = LogoutCurrentResultSchema.parse({ state: LogoutState.ENDED });
    return jsonResponse(payload, 200, buildExpiredAuthCookies(useSecureCookies));
  };
}
