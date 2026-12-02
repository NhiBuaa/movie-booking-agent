import { AuthErrorCode, LogoutCurrentResultSchema, LogoutState } from '@platform/contracts';
import type pg from 'pg';
import { writeMandatorySourceAuditEvent } from '../audit-relay.ts';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRouteContext } from '../server.ts';
import { verifySignedSessionCookieToken } from '../session-policy.ts';
import { emitRevocationEventsInTx } from './revocations-internal.ts';
import { generateUUIDv7 } from '../utils/uuid.ts';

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

export function buildExpiredAuthCookies(useSecureCookies: boolean): string[] {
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
 * Authoritative single-session revocation endpoint (T023 single ACID TX):
 * - Unlocked pointer read -> TX Layer 1 users FOR SHARE -> Layer 9 DELETE RETURNING -> postcondition check ->
 *   Layer 10 SESSION_SID_REVOKED outbox + AUD-03 audit_outbox_events & password_recovery_audit_outbox_events.
 * - Returns 503 `LOGOUT_UNCONFIRMED` with 0 expired cookies on any DB failure.
 */
export function createLogoutCurrentHandler(deps: LogoutCurrentHandlerDeps) {
  const { config, pool } = deps;
  const now = deps.now;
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

    const resolvedNow = now ? now() : undefined;
    const requestId = ctx.request.headers.get('x-request-id')?.trim() || generateUUIDv7(resolvedNow?.getTime());
    let client: pg.PoolClient | undefined;
    let ownsConnection = false;

    try {
      if (typeof pool.connect === 'function') {
        client = await pool.connect();
        ownsConnection = true;
      } else {
        client = {
          query: ((...args: Parameters<pg.Pool['query']>) => pool.query(...args)) as pg.PoolClient['query'],
          release: () => undefined,
        } as pg.PoolClient;
      }

      const ptrRes = await client.query<{ id: string; user_id: string }>(
        'SELECT "id", "user_id" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const ptr = ptrRes.rows[0];

      if (ownsConnection) {
        await client.query('BEGIN');
      }

      let txNow = resolvedNow ?? new Date();
      let deletedSession: { id: string; user_id: string; absolute_expires_at: Date } | undefined;

      if (ptr) {
        if (ownsConnection) {
          const userRes = await client.query<{ id: string; tx_now: Date }>(
            `SELECT "id", ${resolvedNow ? '$2::timestamptz' : 'clock_timestamp()'} AS "tx_now"
               FROM "users"
              WHERE "id" = $1
              FOR SHARE`,
            resolvedNow ? [ptr.user_id, resolvedNow] : [ptr.user_id]
          );
          if (userRes.rows[0]) {
            txNow = userRes.rows[0].tx_now;
          }
        }

        const delRes = await client.query<{
          id: string;
          user_id: string;
          absolute_expires_at: Date;
        }>(
          `DELETE FROM "sessions"
            WHERE "id" = $1 AND "user_id" = $2
            RETURNING "id", "user_id", "absolute_expires_at"`,
          [ptr.id, ptr.user_id]
        );
        deletedSession = delRes.rows[0];
      }

      // Postcondition check INSIDE the same client/TX: ensure no active session row remains for token
      const checkRes = await client.query<SessionPostconditionRow>(
        'SELECT "id", "expires_at", "idle_expires_at", "absolute_expires_at" FROM "sessions" WHERE "token" = $1 LIMIT 1',
        [token]
      );
      const remaining = checkRes.rows[0];
      if (remaining && isStillActiveAtTime(remaining, txNow.getTime())) {
        if (ownsConnection) {
          await client.query('ROLLBACK');
        }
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

      if (deletedSession) {
        await emitRevocationEventsInTx(client, {
          txNow,
          events: [
            {
              kind: 'SESSION_SID_REVOKED',
              userId: deletedSession.user_id,
              sessionId: deletedSession.id,
              reason: 'LOGOUT_CURRENT',
              retainUntil: deletedSession.absolute_expires_at,
            },
          ],
        });

        await writeMandatorySourceAuditEvent(client, {
          correlationId: `logout-${deletedSession.id}`,
          actorType: 'CUSTOMER',
          actorUserId: deletedSession.user_id,
          action: 'CUSTOMER_LOGOUT_CURRENT',
          targetUserId: deletedSession.user_id,
          targetType: 'SESSION',
          targetId: deletedSession.id,
          outcome: 'SUCCESS',
          reasonCode: 'LOGOUT_ENDED',
          hmacKey: config.emailQuotaHmacKey,
          occurredAt: txNow,
        });

        await client.query(
          `INSERT INTO "password_recovery_audit_outbox_events" (
             "id", "event_type", "request_id", "occurred_at", "recorded_at",
             "actor_user_id", "actor_scope", "target_type", "target_id",
             "outcome", "reason_code", "expires_at"
           )
           VALUES (
             $1::uuid, 'SESSION_LOGOUT_COMPLETED', $2::varchar, $3::timestamptz, $3::timestamptz,
             $4::uuid, 'ACT-CUSTOMER_WEB', 'SESSION', $5::uuid,
             'SUCCESS', 'LOGOUT_CURRENT', $3::timestamptz + interval '30 days'
           )`,
          [generateUUIDv7(txNow.getTime()), requestId, txNow, deletedSession.user_id, deletedSession.id]
        );
      }

      if (ownsConnection) {
        await client.query('COMMIT');
      }
      ctx.logStep('logout_ended', performance.now() - started, LogoutState.ENDED, 'ok');
      const payload = LogoutCurrentResultSchema.parse({ state: LogoutState.ENDED });
      return jsonResponse(payload, 200, buildExpiredAuthCookies(useSecureCookies));
    } catch {
      if (client && ownsConnection) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      ctx.logStep('logout_tx_failed', performance.now() - started, AuthErrorCode.LOGOUT_UNCONFIRMED, 'error');
      return jsonResponse(
        { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Unable to revoke session on server.' },
        503
      );
    } finally {
      if (client && ownsConnection) {
        client.release();
      }
    }
  };
}
