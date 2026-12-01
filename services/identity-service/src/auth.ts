import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AuthErrorCode,
  parseLoginEmailRequestInput,
  parseLoginIdentifier,
  parseLoginIdentifierRequestInput,
  SessionMode,
} from '@platform/contracts';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { IdentityConfig } from './config.ts';
import * as schema from './db/schema.ts';
import { createRedactedLogger, type AuthLogSink } from './http-boundary.ts';
import { hashForTimingEqualization, verifyCustomerPassword } from './password-hash.ts';
import type { IdentityRouteContext, IdentityServerHandlers } from './server.ts';
import {
  computeSessionDeadlines,
  isUsableAccountStatus,
  readAuthoritativeSessionByToken,
  readUserMfaRequirement,
  REMEMBERED_IDLE_MS,
  verifySignedSessionCookieToken,
} from './session-policy.ts';
import { generateUUIDv7 } from './utils/uuid.ts';

class RejectedCredentialError extends Error {
  constructor(message = 'Account or credential cannot start a session.') {
    super(message);
    this.name = 'RejectedCredentialError';
  }
}

export interface SignInLimiterDecision {
  allowed: boolean;
  status?: 429 | 503;
  code?: typeof AuthErrorCode.AUTH_RATE_LIMITED | typeof AuthErrorCode.AUTH_BUSY | typeof AuthErrorCode.AUTH_UNAVAILABLE;
  retryAfterSeconds?: number;
  message?: string;
}

export interface SignInLimiterHook {
  beforeVerify(identifierKey: string, clientIp: string, now: Date): Promise<SignInLimiterDecision>;
  afterVerify(identifierKey: string, clientIp: string, succeeded: boolean, now: Date): Promise<void>;
  withHashConcurrencySlot<T>(fn: () => Promise<T>): Promise<{ executed: true; result: T } | { executed: false }>;
}

export interface CreateIdentityAuthServiceOptions {
  config: IdentityConfig;
  pool: pg.Pool;
  now?: () => Date;
  logSink?: AuthLogSink;
  limiter?: SignInLimiterHook;
  customRoutes?: {
    sessionTouch?: (ctx: IdentityRouteContext) => Promise<Response>;
    logoutCurrent?: (ctx: IdentityRouteContext) => Promise<Response>;
  };
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function isNativeClientRequest(req: Request): boolean {
  const nativeHeader = req.headers.get('x-client-origin');
  const webOrigin = req.headers.get('origin');
  return Boolean(nativeHeader && !webOrigin);
}

interface LoginCredentialSnapshot {
  userId: string;
  sessionEpoch: number;
  passwordHash: string;
}

interface LoginExecutionContext {
  snapshot?: LoginCredentialSnapshot;
  blockedByMfaPolicy: boolean;
}

const loginExecutionStore = new AsyncLocalStorage<LoginExecutionContext>();

export function createIdentityAuthService(options: CreateIdentityAuthServiceOptions) {
  const { config, pool, logSink, limiter, customRoutes } = options;
  const now = options.now ?? (() => new Date());
  const logger = createRedactedLogger(logSink);
  const db = drizzle(pool, { schema });
  const useSecureCookies = config.baseUrl.startsWith('https://');

  const auth = betterAuth({
    baseURL: config.baseUrl,
    secret: config.betterAuthSecret,
    logger: logger.betterAuthLogger,
    database: drizzleAdapter(db, {
      provider: 'pg',
      usePlural: true,
      schema,
    }),
    trustedOrigins: config.trustedWebOrigins,
    advanced: {
      useSecureCookies,
      disableCSRFCheck: true,
      database: {
        generateId: () => generateUUIDv7(now().getTime()),
        validateSchema: true,
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: false,
      minPasswordLength: 1,
      maxPasswordLength: 16_384,
      password: {
        hash: async (rawPassword) => hashForTimingEqualization(rawPassword),
        verify: async ({ hash, password }) => {
          const outcome = await verifyCustomerPassword(hash, password);
          return outcome.verified;
        },
      },
    },
    user: {
      additionalFields: {
        status: {
          type: 'string',
          required: false,
          defaultValue: 'ACTIVE',
          input: false,
          returned: true,
        },
        phoneNumber: {
          type: 'string',
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    account: {
      additionalFields: {
        passwordCompromisedAt: {
          type: 'date',
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    session: {
      expiresIn: Math.floor(REMEMBERED_IDLE_MS / 1000),
      updateAge: 0,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
      additionalFields: {
        mode: {
          type: 'string',
          required: true,
          input: false,
          returned: true,
        },
        absoluteExpiresAt: {
          type: 'date',
          required: true,
          input: false,
          returned: true,
        },
        lastActivityAt: {
          type: 'date',
          required: true,
          input: false,
          returned: false,
        },
        idleExpiresAt: {
          type: 'date',
          required: true,
          input: false,
          returned: false,
        },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, ctx) => {
            const currentNow = now();
            const userId = session.userId;
            const execCtx = loginExecutionStore.getStore();
            const snap = execCtx?.snapshot;

            const txClient = await pool.connect();
            let row: {
              status: string;
              session_epoch: number;
              password_hash: string | null;
              password_compromised_at: Date | null;
              requiresMfa: boolean;
            } | undefined;
            try {
              await txClient.query('BEGIN');
              const uRes = await txClient.query<{ status: string; session_epoch: number }>(
                `SELECT "status", "session_epoch" FROM "users" WHERE "id" = $1::uuid FOR SHARE`,
                [userId]
              );
              const u = uRes.rows[0];
              if (u) {
                const aRes = await txClient.query<{
                  password_hash: string | null;
                  password_compromised_at: Date | null;
                }>(
                  `SELECT "password_hash", "password_compromised_at"
                   FROM "accounts"
                   WHERE "user_id" = $1::uuid
                     AND "provider_id" = 'credential'
                     AND "account_id" = $1::text
                   LIMIT 1
                   FOR SHARE`,
                  [userId]
                );
                const a = aRes.rows[0];
                const mfaReq = await readUserMfaRequirement(txClient, userId);
                if (a) {
                  row = {
                    status: u.status,
                    session_epoch: u.session_epoch,
                    password_hash: a.password_hash,
                    password_compromised_at: a.password_compromised_at,
                    requiresMfa: mfaReq.requiresMfa,
                  };
                }
              }
              await txClient.query('COMMIT');
            } catch (err) {
              await txClient.query('ROLLBACK').catch(() => undefined);
              throw err;
            } finally {
              txClient.release();
            }

            if (row?.requiresMfa) {
              if (execCtx) {
                execCtx.blockedByMfaPolicy = true;
              }
              return false;
            }

            if (
              !row ||
              !isUsableAccountStatus(row.status) ||
              row.password_compromised_at !== null ||
              (snap &&
                snap.userId === userId &&
                (row.session_epoch !== snap.sessionEpoch || row.password_hash !== snap.passwordHash))
            ) {
              return false;
            }

            const rawBody =
              ctx?.body && typeof ctx.body === 'object' ? (ctx.body as Record<string, unknown>) : undefined;
            const rememberMe = rawBody?.rememberMe === true;
            const mode = rememberMe ? SessionMode.REMEMBERED : SessionMode.STANDARD;
            const deadlines = computeSessionDeadlines(mode, currentNow);

            return {
              data: {
                ...session,
                mode: deadlines.mode,
                lastActivityAt: deadlines.lastActivityAt,
                idleExpiresAt: deadlines.idleExpiresAt,
                absoluteExpiresAt: deadlines.absoluteExpiresAt,
                expiresAt: deadlines.expiresAt,
                createdAt: currentNow,
                updatedAt: currentNow,
              },
            };
          },
        },
      },
    },
  });

  const INVALID_CREDENTIALS_PUBLIC_MESSAGE = 'Email, số điện thoại hoặc mật khẩu không đúng.';
  const MFA_UNSUPPORTED_PUBLIC_MESSAGE =
    'Tài khoản thuộc diện yêu cầu xác thực hai yếu tố (MFA). Tính năng xác minh MFA hiện chưa khả dụng trong phiên bản này.';

  const executeSignInFlow = async (
    ctx: IdentityRouteContext,
    started: number,
    params: {
      rateLimitKey: string;
      resolveEmail: () => Promise<string | null>;
      password: string;
      rememberMe: boolean;
    }
  ): Promise<Response> => {
    const currentNow = now();
    if (limiter) {
      let decision: SignInLimiterDecision;
      try {
        decision = await limiter.beforeVerify(params.rateLimitKey, ctx.clientIp, currentNow);
      } catch {
        ctx.logStep('sign_in_limiter', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
        return jsonResponse(
          { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Rate limiter unavailable.' },
          503
        );
      }

      if (!decision.allowed) {
        const errCode = decision.code ?? AuthErrorCode.AUTH_RATE_LIMITED;
        const status = decision.status ?? 429;
        const extraHeaders =
          decision.retryAfterSeconds !== undefined
            ? { 'Retry-After': String(Math.max(1, Math.ceil(decision.retryAfterSeconds))) }
            : undefined;
        ctx.logStep('sign_in_limiter', performance.now() - started, errCode, 'rejected');
        return jsonResponse(
          { code: errCode, message: decision.message ?? 'Too many login attempts.' },
          status,
          extraHeaders
        );
      }
    }

    const execCtx: LoginExecutionContext = {
      blockedByMfaPolicy: false,
    };
    const executeVerifyAndLogin = async (): Promise<Response> => {
      // Pre-probe DB availability explicitly so DB outage cleanly maps to 503 rather than swallowed 401
      await pool.query('SELECT 1');

      const resolvedEmail = await params.resolveEmail();
      if (!resolvedEmail) {
        // Equalize timing for unknown phone numbers inside the hash concurrency slot
        await hashForTimingEqualization(params.password);
        throw new RejectedCredentialError();
      }

      const preSnap = await pool.query<{
        id: string;
        session_epoch: number;
        password_hash: string | null;
      }>(
        `SELECT u."id", u."session_epoch", a."password_hash"
         FROM "users" u
         INNER JOIN "accounts" a ON a."user_id" = u."id"
         WHERE u."email" = $1
           AND a."provider_id" = 'credential'
           AND a."account_id" = u."id"::text
         LIMIT 1`,
        [resolvedEmail]
      );
      const snapRow = preSnap.rows[0];
      execCtx.snapshot =
        snapRow && snapRow.password_hash
          ? {
              userId: snapRow.id,
              sessionEpoch: snapRow.session_epoch,
              passwordHash: snapRow.password_hash,
            }
          : undefined;

      const forwardedHeaders = new Headers();
      forwardedHeaders.set('content-type', 'application/json');
      const userAgent = ctx.request.headers.get('user-agent');
      if (userAgent) forwardedHeaders.set('user-agent', userAgent);
      const origin = ctx.request.headers.get('origin');
      if (origin) forwardedHeaders.set('origin', origin);

      const authReq = new Request(`${config.baseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: forwardedHeaders,
        body: JSON.stringify({
          email: resolvedEmail,
          password: params.password,
          rememberMe: params.rememberMe,
        }),
      });

      return await loginExecutionStore.run(execCtx, () => auth.handler(authReq));
    };

    let authRes: Response;
    try {
      if (limiter) {
        const slot = await limiter.withHashConcurrencySlot(executeVerifyAndLogin);
        if (!slot.executed) {
          ctx.logStep('sign_in_concurrency', performance.now() - started, AuthErrorCode.AUTH_BUSY, 'rejected');
          return jsonResponse(
            { code: AuthErrorCode.AUTH_BUSY, message: 'Authentication capacity reached; retry shortly.' },
            429,
            { 'Retry-After': '1' }
          );
        }
        authRes = slot.result;
      } else {
        authRes = await executeVerifyAndLogin();
      }
    } catch (err) {
      if (err instanceof RejectedCredentialError) {
        if (limiter) {
          await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, false, now()).catch(() => undefined);
        }
        ctx.logStep('sign_in_rejected', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: INVALID_CREDENTIALS_PUBLIC_MESSAGE },
          401
        );
      }

      ctx.logStep('sign_in_unavailable', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Authentication service temporarily unavailable.' },
        503
      );
    }

    if (execCtx.blockedByMfaPolicy) {
      ctx.logStep(
        'sign_in_mfa_required_blocked',
        performance.now() - started,
        AuthErrorCode.ACCOUNT_ACTION_RESTRICTED,
        'rejected'
      );
      return jsonResponse(
        { code: AuthErrorCode.ACCOUNT_ACTION_RESTRICTED, message: MFA_UNSUPPORTED_PUBLIC_MESSAGE },
        403
      );
    }

    if (!authRes.ok) {
      if (authRes.status >= 500) {
        ctx.logStep('sign_in_upstream_5xx', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
        return jsonResponse(
          { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Authentication service temporarily unavailable.' },
          503
        );
      }
      if (limiter) {
        await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, false, now()).catch(() => undefined);
      }
      ctx.logStep('sign_in_invalid', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.INVALID_CREDENTIALS, message: INVALID_CREDENTIALS_PUBLIC_MESSAGE },
        401
      );
    }

    let rawBody: { token?: string };
    try {
      rawBody = (await authRes.json()) as { token?: string };
    } catch {
      ctx.logStep('sign_in_decode', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse({ code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Invalid upstream session response.' }, 503);
    }

    const sessionToken = rawBody.token;
    if (!sessionToken) {
      ctx.logStep('sign_in_missing_token', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse({ code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Session issuance incomplete.' }, 503);
    }

    let authoritative: Awaited<ReturnType<typeof readAuthoritativeSessionByToken>>;
    try {
      authoritative = await readAuthoritativeSessionByToken(pool, sessionToken, now());
    } catch {
      ctx.logStep('sign_in_verify_row', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse({ code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Unable to verify created session.' }, 503);
    }

    if (!authoritative) {
      ctx.logStep('sign_in_postcheck_null', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.INVALID_CREDENTIALS, message: INVALID_CREDENTIALS_PUBLIC_MESSAGE },
        401
      );
    }

    // T024 + MFA post-insert FOR SHARE check closing race window between session.create.before and INSERT INTO sessions
    const checkedUserId = execCtx.snapshot?.userId ?? authoritative.snapshot.user.id;
    const checkClient = await pool.connect();
    let postRaceDetected = false;
    let postRaceBlockedByMfa = false;
    try {
      await checkClient.query('BEGIN');
      const postUser = await checkClient.query<{ status: string; session_epoch: number }>(
        `SELECT "status", "session_epoch" FROM "users" WHERE "id" = $1::uuid FOR SHARE`,
        [checkedUserId]
      );
      const postAcc = await checkClient.query<{ password_hash: string | null; password_compromised_at: Date | null }>(
        `SELECT "password_hash", "password_compromised_at" FROM "accounts" WHERE "user_id" = $1::uuid AND "provider_id" = 'credential' FOR SHARE`,
        [checkedUserId]
      );
      const postMfaReq = await readUserMfaRequirement(checkClient, checkedUserId);
      const pu = postUser.rows[0];
      const pa = postAcc.rows[0];
      if (postMfaReq.requiresMfa) {
        postRaceBlockedByMfa = true;
        await checkClient.query(`DELETE FROM "sessions" WHERE "token" = $1::text`, [sessionToken]);
      } else if (
        !pu ||
        !pa ||
        !isUsableAccountStatus(pu.status) ||
        (execCtx.snapshot &&
          (pu.session_epoch !== execCtx.snapshot.sessionEpoch || pa.password_hash !== execCtx.snapshot.passwordHash)) ||
        pa.password_compromised_at !== null
      ) {
        postRaceDetected = true;
        await checkClient.query(`DELETE FROM "sessions" WHERE "token" = $1::text`, [sessionToken]);
      }
      await checkClient.query('COMMIT');
    } catch (err) {
      await checkClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      checkClient.release();
    }

    if (postRaceBlockedByMfa) {
      ctx.logStep(
        'sign_in_mfa_postcheck_blocked',
        performance.now() - started,
        AuthErrorCode.ACCOUNT_ACTION_RESTRICTED,
        'rejected'
      );
      return jsonResponse(
        { code: AuthErrorCode.ACCOUNT_ACTION_RESTRICTED, message: MFA_UNSUPPORTED_PUBLIC_MESSAGE },
        403
      );
    }

    if (postRaceDetected) {
      ctx.logStep('sign_in_epoch_race_rejected', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.INVALID_CREDENTIALS, message: INVALID_CREDENTIALS_PUBLIC_MESSAGE },
        401
      );
    }

    if (limiter) {
      await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, true, now()).catch(() => undefined);
    }

    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
    });
    const setCookies = typeof authRes.headers.getSetCookie === 'function' ? authRes.headers.getSetCookie() : [];
    for (const cookieStr of setCookies) {
      headers.append('set-cookie', cookieStr);
    }

    const payload = isNativeClientRequest(ctx.request)
      ? {
          ...authoritative.snapshot,
          redirect: false,
          token: sessionToken,
          url: null,
        }
      : authoritative.snapshot;

    ctx.logStep('sign_in_success', performance.now() - started, 'SESSION_CREATED', 'ok');
    return new Response(JSON.stringify(payload), { status: 200, headers });
  };

  const signInEmail = async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('sign_in_parse', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: AuthErrorCode.BAD_REQUEST, message: 'Malformed JSON body.' }, 400);
    }

    const parsed = parseLoginEmailRequestInput(rawJson);
    if (!parsed.success) {
      ctx.logStep('sign_in_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.BAD_REQUEST, message: 'Email, password, and rememberMe are required.' },
        400
      );
    }

    return executeSignInFlow(ctx, started, {
      rateLimitKey: `email:${parsed.data.email}`,
      resolveEmail: async () => parsed.data.email,
      password: parsed.data.password,
      rememberMe: parsed.data.rememberMe,
    });
  };

  const signInIdentifier = async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(ctx.bodyBuffer.toString('utf8'));
    } catch {
      ctx.logStep('sign_in_parse', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse({ code: AuthErrorCode.BAD_REQUEST, message: 'Malformed JSON body.' }, 400);
    }

    const parsed = parseLoginIdentifierRequestInput(rawJson);
    if (!parsed.success) {
      ctx.logStep('sign_in_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.BAD_REQUEST, message: 'Identifier (email or phone), password, and rememberMe are required.' },
        400
      );
    }

    const parsedId = parseLoginIdentifier(parsed.data.identifier);
    if (!parsedId) {
      ctx.logStep('sign_in_validate', performance.now() - started, AuthErrorCode.BAD_REQUEST, 'rejected');
      return jsonResponse(
        { code: AuthErrorCode.BAD_REQUEST, message: 'Identifier (email or phone), password, and rememberMe are required.' },
        400
      );
    }

    return executeSignInFlow(ctx, started, {
      rateLimitKey: parsedId.rateLimitKey,
      resolveEmail: async () => {
        if (parsedId.kind === 'email') {
          return parsedId.canonical;
        }
        const row = await pool.query<{ email: string }>(
          'SELECT "email" FROM "users" WHERE "phone_number" = ANY($1::text[]) LIMIT 1',
          [parsedId.lookupVariants]
        );
        return row.rows[0]?.email ?? null;
      },
      password: parsed.data.password,
      rememberMe: parsed.data.rememberMe,
    });
  };

  const getSession = async (ctx: IdentityRouteContext): Promise<Response> => {
    const started = performance.now();
    const token = await verifySignedSessionCookieToken(
      ctx.request.headers.get('cookie'),
      config.betterAuthSecret,
      useSecureCookies
    );

    if (!token) {
      ctx.logStep('get_session', performance.now() - started, 'NO_SESSION', 'ok');
      return jsonResponse(null, 200);
    }

    try {
      const record = await readAuthoritativeSessionByToken(pool, token, now());
      if (!record) {
        ctx.logStep('get_session', performance.now() - started, 'SESSION_INACTIVE', 'ok');
        return jsonResponse(null, 200);
      }
      ctx.logStep('get_session', performance.now() - started, 'SESSION_ACTIVE', 'ok');
      return jsonResponse(record.snapshot, 200);
    } catch {
      ctx.logStep('get_session', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse(
        { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Unable to verify session against Identity store.' },
        503
      );
    }
  };

  const handlers: IdentityServerHandlers = {
    signInIdentifier,
    signInEmail,
    getSession,
    sessionTouch: customRoutes?.sessionTouch,
    logoutCurrent: customRoutes?.logoutCurrent,
  };

  return {
    auth,
    handlers,
  };
}
