import crypto from 'node:crypto';
import {
  AccountStatus,
  AccountStatusSchema,
  AuthSnapshotSchema,
  SessionMode,
  SessionModeSchema,
  type AuthSnapshot,
} from '@platform/contracts';
import type pg from 'pg';

export const STANDARD_IDLE_MS = 30 * 60_000;
export const STANDARD_ABSOLUTE_MS = 12 * 3_600_000;
export const REMEMBERED_IDLE_MS = 7 * 86_400_000;
export const REMEMBERED_ABSOLUTE_MS = 30 * 86_400_000;
export const TOUCH_CLIENT_THROTTLE_SECONDS = 300;

export interface SessionDeadlines {
  mode: SessionMode;
  lastActivityAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  expiresAt: Date;
}

export function computeSessionDeadlines(mode: SessionMode, now: Date): SessionDeadlines {
  const idleMs = mode === SessionMode.REMEMBERED ? REMEMBERED_IDLE_MS : STANDARD_IDLE_MS;
  const absoluteMs = mode === SessionMode.REMEMBERED ? REMEMBERED_ABSOLUTE_MS : STANDARD_ABSOLUTE_MS;

  const lastActivityAt = new Date(now.getTime());
  const idleExpiresAt = new Date(now.getTime() + idleMs);
  const absoluteExpiresAt = new Date(now.getTime() + absoluteMs);
  const expiresAt = new Date(Math.min(idleExpiresAt.getTime(), absoluteExpiresAt.getTime()));

  return {
    mode,
    lastActivityAt,
    idleExpiresAt,
    absoluteExpiresAt,
    expiresAt,
  };
}

export interface AuthoritativeSessionRecord {
  snapshot: AuthSnapshot;
  token: string;
  lastActivityAt: Date;
  idleExpiresAt: Date;
}

interface SessionJoinedRow {
  session_id: string;
  session_token: string;
  session_mode: string;
  expires_at: Date | string;
  absolute_expires_at: Date | string;
  idle_expires_at: Date | string;
  last_activity_at: Date | string;
  user_id: string;
  user_email: string;
  user_name: string;
  email_verified: boolean;
  user_status: string;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function isUsableAccountStatus(status: string): status is 'ACTIVE' | 'PENDING_CLOSURE' {
  return status === AccountStatus.ACTIVE || status === AccountStatus.PENDING_CLOSURE;
}

export interface UserMfaRequirement {
  requiresMfa: boolean;
  hasVerifiedTwoFactor: boolean;
  hasMfaMandatoryRole: boolean;
}

/**
 * Evaluates authoritative Identity MFA enforcement per NFR-SEC-01 §9.14.2 & §9.14.6
 * and 008 FR-013:
 * - Accounts with verified MFA (`two_factors.verified = true`) always require second factor.
 * - Elevated/operational roles (`role_code <> 'CUSTOMER'`) require MFA at sign-in.
 */
export async function readUserMfaRequirement(
  executor: Pick<pg.PoolClient, 'query'>,
  userId: string
): Promise<UserMfaRequirement> {
  const res = await executor.query<{
    has_verified_two_factor: boolean;
    has_mfa_mandatory_role: boolean;
  }>(
    `SELECT
       EXISTS(
         SELECT 1 FROM "two_factors" WHERE "user_id" = $1::uuid AND "verified" = true
       ) AS has_verified_two_factor,
       EXISTS(
         SELECT 1 FROM "user_role_assignments" WHERE "user_id" = $1::uuid AND "role_code" <> 'CUSTOMER'
       ) AS has_mfa_mandatory_role`,
    [userId]
  );
  const row = res.rows[0];
  const hasVerifiedTwoFactor = Boolean(row?.has_verified_two_factor);
  const hasMfaMandatoryRole = Boolean(row?.has_mfa_mandatory_role);
  return {
    requiresMfa: hasVerifiedTwoFactor || hasMfaMandatoryRole,
    hasVerifiedTwoFactor,
    hasMfaMandatoryRole,
  };
}

export function mapJoinedRowToAuthoritativeSession(
  row: SessionJoinedRow,
  now: Date
): AuthoritativeSessionRecord | null {
  if (!isUsableAccountStatus(row.user_status)) {
    return null;
  }

  const expiresAt = toDate(row.expires_at);
  const absoluteExpiresAt = toDate(row.absolute_expires_at);
  const idleExpiresAt = toDate(row.idle_expires_at);
  const lastActivityAt = toDate(row.last_activity_at);

  const nowMs = now.getTime();
  if (
    nowMs >= expiresAt.getTime() ||
    nowMs >= idleExpiresAt.getTime() ||
    nowMs >= absoluteExpiresAt.getTime()
  ) {
    return null;
  }

  const parsedStatus = AccountStatusSchema.parse(row.user_status);
  const parsedMode = SessionModeSchema.parse(row.session_mode);

  const snapshot = AuthSnapshotSchema.parse({
    user: {
      id: row.user_id,
      email: row.user_email,
      name: row.user_name,
      emailVerified: Boolean(row.email_verified),
      accountStatus: parsedStatus,
    },
    session: {
      id: row.session_id,
      mode: parsedMode,
      expiresAt: expiresAt.toISOString(),
      absoluteExpiresAt: absoluteExpiresAt.toISOString(),
    },
  });

  return {
    snapshot,
    token: row.session_token,
    lastActivityAt,
    idleExpiresAt,
  };
}

/**
 * Queries PostgreSQL directly without cookie cache or error suppression.
 * Database errors intentionally propagate so callers distinguish outage (503) from missing/expired session (null/401).
 */
export async function readAuthoritativeSessionByToken(
  pool: pg.Pool,
  token: string,
  now: Date
): Promise<AuthoritativeSessionRecord | null> {
  if (!token) return null;

  const result = await pool.query<SessionJoinedRow>(
    `SELECT
      s."id" AS session_id,
      s."token" AS session_token,
      s."mode" AS session_mode,
      s."expires_at" AS expires_at,
      s."absolute_expires_at" AS absolute_expires_at,
      s."idle_expires_at" AS idle_expires_at,
      s."last_activity_at" AS last_activity_at,
      u."id" AS user_id,
      u."email" AS user_email,
      u."name" AS user_name,
      u."email_verified" AS email_verified,
      u."status" AS user_status
    FROM "sessions" s
    INNER JOIN "users" u ON u."id" = s."user_id"
    WHERE s."token" = $1
    LIMIT 1`,
    [token]
  );

  const row = result.rows[0];
  if (!row) return null;
  return mapJoinedRowToAuthoritativeSession(row, now);
}

/**
 * Atomic conditional session touch: refuses expired sessions, refuses LOCKED/DELETED users,
 * never mutates `mode` or `absolute_expires_at`, and clamps idle expiry strictly at `absolute_expires_at`.
 */
export async function touchSessionByToken(
  pool: pg.Pool,
  token: string,
  now: Date
): Promise<AuthoritativeSessionRecord | null> {
  if (!token) return null;

  const client = await pool.connect();
  try {
    // Unlocked pointer read ensures TX locks strictly ascend Layer 1 (users FOR SHARE) -> Layer 9 (sessions FOR UPDATE)
    const ptrRes = await client.query<{ id: string; user_id: string }>(
      'SELECT "id", "user_id" FROM "sessions" WHERE "token" = $1 LIMIT 1',
      [token]
    );
    const ptr = ptrRes.rows[0];
    if (!ptr) {
      return null;
    }

    const nowIso = now.toISOString();
    await client.query('BEGIN');

    const userRes = await client.query<{
      id: string;
      email: string;
      name: string;
      email_verified: boolean;
      status: string;
    }>(
      'SELECT "id", "email", "name", "email_verified", "status" FROM "users" WHERE "id" = $1 FOR SHARE',
      [ptr.user_id]
    );
    const userRow = userRes.rows[0];
    if (!userRow || !isUsableAccountStatus(userRow.status)) {
      await client.query('ROLLBACK');
      return null;
    }

    const sessRes = await client.query<{
      id: string;
      token: string;
      mode: string;
      expires_at: Date;
      absolute_expires_at: Date;
      idle_expires_at: Date;
    }>(
      `SELECT "id", "token", "mode", "expires_at", "absolute_expires_at", "idle_expires_at"
         FROM "sessions"
        WHERE "id" = $1 AND "user_id" = $2
        FOR UPDATE`,
      [ptr.id, ptr.user_id]
    );
    const sessRow = sessRes.rows[0];
    if (!sessRow) {
      await client.query('ROLLBACK');
      return null;
    }

    const nowMs = now.getTime();
    if (
      nowMs >= new Date(sessRow.expires_at).getTime() ||
      nowMs >= new Date(sessRow.idle_expires_at).getTime() ||
      nowMs >= new Date(sessRow.absolute_expires_at).getTime()
    ) {
      await client.query('ROLLBACK');
      return null;
    }

    const idleExtendMs = sessRow.mode === SessionMode.REMEMBERED ? REMEMBERED_IDLE_MS : STANDARD_IDLE_MS;
    const updRes = await client.query<{
      expires_at: Date;
      idle_expires_at: Date;
      absolute_expires_at: Date;
      last_activity_at: Date;
    }>(
      `UPDATE "sessions"
          SET "last_activity_at" = $2::timestamptz,
              "updated_at" = $2::timestamptz,
              "idle_expires_at" = LEAST("absolute_expires_at", $2::timestamptz + ($3::bigint * interval '1 millisecond')),
              "expires_at" = LEAST("absolute_expires_at", $2::timestamptz + ($3::bigint * interval '1 millisecond'))
        WHERE "id" = $1
        RETURNING "expires_at", "idle_expires_at", "absolute_expires_at", "last_activity_at"`,
      [sessRow.id, nowIso, idleExtendMs]
    );
    const upd = updRes.rows[0]!;
    await client.query('COMMIT');

    return mapJoinedRowToAuthoritativeSession(
      {
        session_id: sessRow.id,
        session_token: sessRow.token,
        session_mode: sessRow.mode,
        expires_at: upd.expires_at,
        absolute_expires_at: upd.absolute_expires_at,
        idle_expires_at: upd.idle_expires_at,
        last_activity_at: upd.last_activity_at,
        user_id: userRow.id,
        user_email: userRow.email,
        user_name: userRow.name,
        email_verified: userRow.email_verified,
        user_status: userRow.status,
      },
      now
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function verifySignedSessionCookieToken(
  cookieHeader: string | null | undefined,
  secret: string,
  useSecureCookieName: boolean
): Promise<string | null> {
  if (!cookieHeader) return null;

  const expectedNames = useSecureCookieName
    ? ['__Secure-better-auth.session_token', 'better-auth.session_token']
    : ['better-auth.session_token', '__Secure-better-auth.session_token'];

  const pairs = cookieHeader.split(';');
  const cookieMap = new Map<string, string>();
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (!cookieMap.has(key)) {
      let val = pair.slice(eqIdx + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1);
      }
      try {
        cookieMap.set(key, decodeURIComponent(val));
      } catch {
        cookieMap.set(key, val);
      }
    }
  }

  let signedValue: string | undefined;
  for (const name of expectedNames) {
    const candidate = cookieMap.get(name);
    if (candidate) {
      signedValue = candidate;
      break;
    }
  }
  if (!signedValue) return null;

  const dotIdx = signedValue.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === signedValue.length - 1) return null;
  const rawToken = signedValue.slice(0, dotIdx);
  const providedSigB64 = signedValue.slice(dotIdx + 1);

  const expectedSig = crypto.createHmac('sha256', secret).update(rawToken).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(providedSigB64, 'base64');
  } catch {
    return null;
  }
  if (providedSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

  return rawToken;
}

export function signSessionCookieValue(rawToken: string, secret: string): string {
  const sigB64 = crypto.createHmac('sha256', secret).update(rawToken).digest('base64');
  return `${rawToken}.${sigB64}`;
}

export function buildSessionSetCookieHeaders(options: {
  rawToken: string;
  secret: string;
  useSecureCookies: boolean;
  mode: SessionMode;
  absoluteExpiresAt: Date;
  now: Date;
}): string[] {
  const cookieName = options.useSecureCookies
    ? '__Secure-better-auth.session_token'
    : 'better-auth.session_token';
  const secureFlag = options.useSecureCookies ? '; Secure' : '';
  const signedVal = encodeURIComponent(signSessionCookieValue(options.rawToken, options.secret));
  const persistenceAttrs =
    options.mode === SessionMode.REMEMBERED
      ? `; Max-Age=${Math.max(1, Math.floor((options.absoluteExpiresAt.getTime() - options.now.getTime()) / 1000))}; Expires=${options.absoluteExpiresAt.toUTCString()}`
      : '';
  return [`${cookieName}=${signedVal}; Path=/${persistenceAttrs}; HttpOnly${secureFlag}; SameSite=Lax`];
}
