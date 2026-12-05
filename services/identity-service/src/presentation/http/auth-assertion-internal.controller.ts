import crypto from 'node:crypto';
import type pg from 'pg';
import {
  BOOKING_LIVE_DECISION_TRIAL_MAX_MS,
  InternalCoreAuthorizeActionRequestSchema,
  InternalCoreSessionAssertionClaimsSchema,
  type InternalCoreSessionAssertionClaims,
} from '@platform/contracts';
import type { IdentityConfig } from '../../config.ts';
import type { IdentityRouteContext } from '../../server.ts';
import type { IdentityRecoveryConfig } from '../../recovery-config.ts';
import { verifySignedSessionCookieToken } from '../../session-policy.ts';
import { authenticateInternalVpcCall } from './internal-auth.guard.ts';

function jsonResp(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function b64urlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export function signCoreAssertionJwt(
  claims: InternalCoreSessionAssertionClaims,
  signingSecret: string
): string {
  const headerB64 = b64urlEncodeJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = b64urlEncodeJson(claims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto
    .createHmac('sha256', signingSecret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${sigB64}`;
}

export function createAuthAssertionInternalControllers(params: {
  pool: pg.Pool;
  baseConfig: IdentityConfig;
  recoveryConfig: IdentityRecoveryConfig;
}) {
  const useSecureCookies = params.baseConfig.baseUrl.startsWith('https://');

  const issueCoreAssertion = async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, [
      'web-bff',
      'mobile-gateway',
    ]);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    const authHeader = ctx.request.headers.get('authorization');
    let rawToken: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const candidate = authHeader.slice('Bearer '.length).trim();
      rawToken = candidate || null;
    } else {
      rawToken = await verifySignedSessionCookieToken(
        ctx.request.headers.get('cookie'),
        params.baseConfig.betterAuthSecret,
        useSecureCookies
      );
    }

    if (!rawToken) {
      return jsonResp({ success: false, code: 'UNAUTHENTICATED', message: 'Missing valid session credential.' }, 401);
    }

    const preSession = await params.pool.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM sessions WHERE token = $1::text LIMIT 1`,
      [rawToken]
    );
    const candidateSession = preSession.rows[0];
    if (!candidateSession) {
      return jsonResp({ success: false, code: 'UNAUTHENTICATED', message: 'Session not found or revoked.' }, 401);
    }

    const client = await params.pool.connect();
    try {
      await client.query('BEGIN');

      // Canonical lock order (1) users FOR SHARE -> (2) sessions FOR SHARE
      const userRes = await client.query<{
        id: string;
        status: string;
        email_verified: boolean;
        session_epoch: number;
        now_sec: string;
      }>(
        `SELECT id, status, email_verified, session_epoch, floor(extract(epoch from clock_timestamp()))::text AS now_sec
         FROM users WHERE id = $1::uuid FOR SHARE`,
        [candidateSession.user_id]
      );
      const user = userRes.rows[0];

      const sessRes = await client.query<{ id: string; active: boolean }>(
        `SELECT id, LEAST(expires_at, idle_expires_at, absolute_expires_at) > clock_timestamp() AS active
         FROM sessions
         WHERE id = $1::uuid AND user_id = $2::uuid AND token = $3::text
         FOR SHARE`,
        [candidateSession.id, candidateSession.user_id, rawToken]
      );
      const sess = sessRes.rows[0];

      await client.query('COMMIT');

      if (
        !user ||
        (user.status !== 'ACTIVE' && user.status !== 'PENDING_CLOSURE') ||
        !sess ||
        !sess.active
      ) {
        return jsonResp({ success: false, code: 'UNAUTHENTICATED', message: 'Session expired or revoked.' }, 401);
      }

      const iat = Number(user.now_sec);
      const exp = iat + params.recoveryConfig.coreAssertionTtlSeconds;
      const claims = InternalCoreSessionAssertionClaimsSchema.parse({
        iss: params.recoveryConfig.coreAssertionIssuer,
        aud: 'cinema-core',
        sub: user.id,
        sid: sess.id,
        sessionEpoch: user.session_epoch,
        claimVersion: 1,
        accountStatus: user.status,
        emailVerified: user.email_verified,
        iat,
        exp,
      });

      const assertionJwt = signCoreAssertionJwt(
        claims,
        params.recoveryConfig.coreAssertionSigningSecret
      );

      return jsonResp({ assertionJwt, claims }, 200);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Unable to issue core assertion.' },
        503
      );
    } finally {
      client.release();
    }
  };

  const authorizeCoreAction = async (ctx: IdentityRouteContext): Promise<Response> => {
    const auth = authenticateInternalVpcCall(ctx.rawReq, params.recoveryConfig, ['cinema-core']);
    if (!auth.ok) {
      return jsonResp({ success: false, code: auth.code, message: auth.message }, 401);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      return jsonResp(
        {
          code: 'INVALID_AUTH_CLAIM',
          allowed: false,
          accountStatus: null,
          emailVerified: false,
          currentSessionEpoch: null,
        },
        401
      );
    }

    const parsed = InternalCoreAuthorizeActionRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonResp(
        {
          code: 'INVALID_AUTH_CLAIM',
          allowed: false,
          accountStatus: null,
          emailVerified: false,
          currentSessionEpoch: null,
        },
        401
      );
    }

    const { sub, sid, sessionEpoch, action } = parsed.data;
    const client = await params.pool.connect();
    try {
      await client.query('BEGIN');

      // Lock order (1) users FOR SHARE -> (2) sessions FOR SHARE
      const userRes = await client.query<{
        id: string;
        status: 'ACTIVE' | 'PENDING_CLOSURE' | 'LOCKED' | 'DELETED';
        email_verified: boolean;
        session_epoch: number;
      }>(
        `SELECT id, status, email_verified, session_epoch FROM users WHERE id = $1::uuid FOR SHARE`,
        [sub]
      );
      const user = userRes.rows[0];
      if (!user) {
        await client.query('COMMIT');
        return jsonResp(
          {
            code: 'INVALID_AUTH_CLAIM',
            allowed: false,
            accountStatus: null,
            emailVerified: false,
            currentSessionEpoch: null,
          },
          401
        );
      }

      const sessRes = await client.query<{ id: string; active: boolean; valid_for_ms: number }>(
        `WITH locked_session AS MATERIALIZED (
           SELECT id, LEAST(expires_at, idle_expires_at, absolute_expires_at) AS expires_at
           FROM sessions WHERE id = $1::uuid AND user_id = $2::uuid FOR SHARE
         ), decision AS MATERIALIZED (
           SELECT id, EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000 AS remaining_ms
           FROM locked_session
         )
         SELECT id, remaining_ms > 0 AS active,
                FLOOR(GREATEST(0, LEAST(remaining_ms, $3::integer)))::integer AS valid_for_ms
         FROM decision`,
        [sid, sub, BOOKING_LIVE_DECISION_TRIAL_MAX_MS]
      );
      const sess = sessRes.rows[0];

      await client.query('COMMIT');

      if (!sess || !sess.active || sessionEpoch !== user.session_epoch) {
        return jsonResp(
          {
            code: 'SESSION_REVOKED',
            allowed: false,
            accountStatus: user.status,
            emailVerified: user.email_verified,
            currentSessionEpoch: user.session_epoch,
          },
          401
        );
      }

      if (user.status === 'LOCKED' || user.status === 'DELETED') {
        return jsonResp(
          {
            code: 'FORBIDDEN',
            allowed: false,
            accountStatus: user.status,
            emailVerified: user.email_verified,
            currentSessionEpoch: user.session_epoch,
          },
          403
        );
      }

      if (user.status === 'PENDING_CLOSURE') {
        return jsonResp(
          {
            code: 'ACCOUNT_ACTION_RESTRICTED',
            allowed: false,
            accountStatus: 'PENDING_CLOSURE',
            emailVerified: user.email_verified,
            currentSessionEpoch: user.session_epoch,
          },
          403
        );
      }

      if (!user.email_verified) {
        return jsonResp(
          {
            code: 'EMAIL_VERIFICATION_REQUIRED',
            allowed: false,
            accountStatus: 'ACTIVE',
            emailVerified: false,
            currentSessionEpoch: user.session_epoch,
          },
          403
        );
      }

      const includeBookingEvidence = params.baseConfig.nodeEnv !== 'production'
        && (action === 'CREATE_HOLD' || action === 'CREATE_ORDER');
      if (includeBookingEvidence && sess.valid_for_ms <= 0) {
        return jsonResp({ code: 'AUTH_VERIFICATION_DEGRADED', allowed: false }, 503);
      }

      return jsonResp(
        {
          code: 'ALLOWED',
          allowed: true,
          action,
          sub,
          sid,
          authorizedSessionEpoch: user.session_epoch,
          accountStatus: 'ACTIVE',
          emailVerified: true,
          ...(includeBookingEvidence ? { validForMs: sess.valid_for_ms } : {}),
        },
        200
      );
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Core authorization lookup failed.' },
        503
      );
    } finally {
      client.release();
    }
  };

  return {
    issueCoreAssertion,
    authorizeCoreAction,
  };
}
