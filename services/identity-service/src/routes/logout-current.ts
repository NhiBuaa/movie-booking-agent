import { AuthErrorCode, LogoutCurrentResultSchema, LogoutState } from '@platform/contracts';
import type pg from 'pg';
import type { IdentityConfig } from '../config.ts';
import type { IdentityRouteContext } from '../server.ts';
import { verifySignedSessionCookieToken } from '../session-policy.ts';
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
 * Authoritative single-session revocation endpoint (006 + 008):
 * - Deletes the session matching the signed cookie token with `RETURNING id, user_id`.
 * - ONLY when `rowCount === 1`, atomically inside the SAME ACID tx bumps `last_seq`, writes
 *   `outbox_events (SESSION_SID_REVOKED)` and `password_recovery_audit_outbox_events (SESSION_LOGOUT_COMPLETED)`.
 * - Returns `503 LOGOUT_UNCONFIRMED` without clearing client cookies if DB/watermark fails.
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

    const requestId = ctx.request.headers.get('x-request-id')?.trim() || generateUUIDv7();

    // Step 1: Authoritative pre-read (exceptions NEVER swallowed; preserves fault contract)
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

    // Step 2: Atomic delete + watermark bump + SESSION_SID_REVOKED + AUD-03 SESSION_LOGOUT_COMPLETED
    let client: pg.PoolClient | null = null;
    try {
      if (typeof pool.connect === 'function') {
        client = await pool.connect();
        await client.query('BEGIN');
      }
      const dbExec = client ?? pool;

      const deleted = await dbExec.query<{ id: string; user_id: string }>(
        `DELETE FROM "sessions" WHERE "token" = $1::text RETURNING "id", "user_id"`,
        [token]
      );

      if ((deleted.rowCount ?? 0) === 1) {
        const deletedRow = deleted.rows[0]!;

        const wmRes = await dbExec.query<{
          last_seq: string;
          now_iso: string;
          retain_until_iso: string;
        }>(
          `UPDATE identity_revocation_watermarks
           SET last_seq = last_seq + 1, updated_at = clock_timestamp()
           WHERE scope = 'SESSION_REVOCATION'
           RETURNING
             last_seq::text,
             to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now_iso,
             to_char((clock_timestamp() + interval '24 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS retain_until_iso`
        );
        const wm = wmRes.rows[0];
        if (!wm) {
          throw new Error('SESSION_REVOCATION watermark row missing during logout-current.');
        }

        const revocationSeq = Number(wm.last_seq);
        const outboxId = generateUUIDv7();
        const sidPayload = {
          eventId: outboxId,
          eventType: 'SESSION_SID_REVOKED' as const,
          eventVersion: 'v1' as const,
          timestamp: wm.now_iso,
          data: {
            userId: deletedRow.user_id,
            sessionId: deletedRow.id,
            reason: 'LOGOUT_CURRENT' as const,
            revocationSeq,
            sourceRecordedAt: wm.now_iso,
            retainUntil: wm.retain_until_iso,
          },
        };

        await dbExec.query(
          `INSERT INTO outbox_events (
             id, aggregate_type, aggregate_id, aggregate_sequence_number, event_type, payload, revocation_seq, topic
           )
           VALUES (
             $1::uuid, 'SESSION', $2::uuid, $3::bigint, 'SESSION_SID_REVOKED', $4::jsonb, $3::bigint, 'USER_SESSION_REVOCATION'
           )`,
          [outboxId, deletedRow.id, revocationSeq, JSON.stringify(sidPayload)]
        );

        await dbExec.query(
          `INSERT INTO password_recovery_audit_outbox_events (
             id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
           )
           VALUES (
             $1::uuid, 'SESSION_LOGOUT_COMPLETED', $2::varchar, $3::uuid, 'ACT-CUSTOMER_WEB', 'SESSION',
             $4::uuid, 'SUCCESS', 'LOGOUT_CURRENT', clock_timestamp() + interval '30 days'
           )`,
          [generateUUIDv7(), requestId, deletedRow.user_id, deletedRow.id]
        );
      }

      if (client) {
        await client.query('COMMIT');
      }
    } catch {
      if (client) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      ctx.logStep('logout_tx_failed', performance.now() - started, AuthErrorCode.LOGOUT_UNCONFIRMED, 'error');
      return jsonResponse(
        { code: AuthErrorCode.LOGOUT_UNCONFIRMED, message: 'Unable to revoke session on server.' },
        503
      );
    } finally {
      client?.release();
    }

    // Step 3: Postcondition check — prove no active session remains for this token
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
