import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AccountStatusSchema,
  AuthErrorCode,
  AuthSnapshotSchema,
  MFA_SESSION_RECOVERY_TTL_SECONDS,
  parseLoginEmailRequestInput,
  parseLoginIdentifier,
  parseLoginIdentifierRequestInput,
  SessionMode,
  SignInMfaChallengeResponseSchema,
} from '@platform/contracts';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { IdentityConfig } from './config.ts';
import * as schema from './db/schema.ts';
import { createRedactedLogger, type AuthLogSink } from './http-boundary.ts';
import { hashForTimingEqualization, verifyCustomerPassword } from './password-hash.ts';
import {
  buildMfaRecoverySetCookieHeader,
  computeMfaClientBinding,
  hashMfaRecoveryProof,
} from './routes/verify-mfa.ts';
import type { IdentityRouteContext, IdentityServerHandlers } from './server.ts';
import {
  buildSessionSetCookieHeaders,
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

    const executeVerifyCpuBound = async (): Promise<{ userId: string; verifiedHash: string }> => {
      // Pre-probe DB availability explicitly so DB outage cleanly maps to 503 rather than swallowed 401
      await pool.query('SELECT 1');

      const resolvedEmail = await params.resolveEmail();
      if (!resolvedEmail) {
        // Equalize timing for unknown identifiers inside the hash concurrency slot
        await hashForTimingEqualization(params.password);
        throw new RejectedCredentialError();
      }

      const credRes = await pool.query<{ id: string; password_hash: string | null }>(
        `SELECT u."id", a."password_hash"
           FROM "users" u
           LEFT JOIN "accounts" a
             ON a."user_id" = u."id"
            AND a."provider_id" = 'credential'
            AND a."account_id" = u."id"::text
          WHERE u."email" = $1
          LIMIT 1`,
        [resolvedEmail]
      );
      const credRow = credRes.rows[0];
      if (!credRow?.password_hash) {
        await hashForTimingEqualization(params.password);
        throw new RejectedCredentialError();
      }

      const verifyOutcome = await verifyCustomerPassword(credRow.password_hash, params.password);
      if (!verifyOutcome.verified) {
        throw new RejectedCredentialError();
      }

      return { userId: credRow.id, verifiedHash: credRow.password_hash };
    };

    let verifiedPrincipal: { userId: string; verifiedHash: string };
    try {
      if (limiter) {
        const slot = await limiter.withHashConcurrencySlot(executeVerifyCpuBound);
        if (!slot.executed) {
          ctx.logStep('sign_in_concurrency', performance.now() - started, AuthErrorCode.AUTH_BUSY, 'rejected');
          return jsonResponse(
            { code: AuthErrorCode.AUTH_BUSY, message: 'Authentication capacity reached; retry shortly.' },
            429,
            { 'Retry-After': '1' }
          );
        }
        verifiedPrincipal = slot.result;
      } else {
        verifiedPrincipal = await executeVerifyCpuBound();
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

    // Authoritative TX (B1 / R1 / R3): Layer 1 users FOR SHARE -> Layer 2 accounts FOR SHARE -> Layer 8 two_factors -> Layer 9 sessions
    const resolvedNow = options.now ? options.now() : undefined;
    const sessionMode = params.rememberMe ? SessionMode.REMEMBERED : SessionMode.STANDARD;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const userRes = await client.query<{
        id: string;
        name: string;
        email: string;
        email_verified: boolean;
        status: string;
        credential_version: number;
        session_epoch: number;
        tx_now: Date;
      }>(
        `SELECT "id",
                "name",
                "email",
                "email_verified",
                "status",
                "credential_version",
                "session_epoch",
                ${resolvedNow ? '$2::timestamptz' : 'clock_timestamp()'} AS "tx_now"
           FROM "users"
          WHERE "id" = $1
          FOR SHARE`,
        resolvedNow ? [verifiedPrincipal.userId, resolvedNow] : [verifiedPrincipal.userId]
      );
      const userRow = userRes.rows[0];

      const accRes = await client.query<{
        password_hash: string | null;
        password_compromised_at: Date | null;
      }>(
        `SELECT "password_hash", "password_compromised_at"
           FROM "accounts"
          WHERE "user_id" = $1
            AND "provider_id" = 'credential'
            AND "account_id" = $1::text
          FOR SHARE`,
        [verifiedPrincipal.userId]
      );
      const accRow = accRes.rows[0];

      if (
        !userRow ||
        !isUsableAccountStatus(userRow.status) ||
        !accRow?.password_hash ||
        accRow.password_compromised_at !== null ||
        accRow.password_hash !== verifiedPrincipal.verifiedHash
      ) {
        await client.query('ROLLBACK');
        if (limiter) {
          await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, false, now()).catch(() => undefined);
        }
        ctx.logStep('sign_in_postcheck_null', performance.now() - started, AuthErrorCode.INVALID_CREDENTIALS, 'rejected');
        return jsonResponse(
          { code: AuthErrorCode.INVALID_CREDENTIALS, message: INVALID_CREDENTIALS_PUBLIC_MESSAGE },
          401
        );
      }

      const mfaReq = await readUserMfaRequirement(client, userRow.id);
      if (mfaReq.hasMfaMandatoryRole && !mfaReq.hasVerifiedTwoFactor) {
        await client.query('ROLLBACK');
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

      if (mfaReq.hasVerifiedTwoFactor) {
        const challengeId = generateUUIDv7(userRow.tx_now.getTime());
        const rawProof = crypto.randomBytes(32).toString('base64url');
        const proofHmac = hashMfaRecoveryProof(rawProof, config.betterAuthSecret);
        const clientBindingHmac = computeMfaClientBinding(ctx.request, config.betterAuthSecret);
        const challengeExpiresAt = new Date(userRow.tx_now.getTime() + 5 * 60_000);

        await client.query(
          `INSERT INTO "two_factor_challenges" (
             "id", "user_id", "status", "mfa_recovery_proof_hmac", "recovery_client_binding_hmac",
             "session_mode", "snapshot_credential_version", "snapshot_session_epoch", "snapshot_password_hash",
             "expires_at", "created_at", "updated_at"
           )
           VALUES ($1, $2, 'PENDING', $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $10::timestamptz)`,
          [
            challengeId,
            userRow.id,
            proofHmac,
            clientBindingHmac,
            sessionMode,
            userRow.credential_version,
            userRow.session_epoch,
            accRow.password_hash,
            challengeExpiresAt,
            userRow.tx_now,
          ]
        );
        await client.query('COMMIT');

        if (limiter) {
          await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, true, userRow.tx_now).catch(() => undefined);
        }

        const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
        headers.append('set-cookie', buildMfaRecoverySetCookieHeader(rawProof, 300));

        const challengePayload = SignInMfaChallengeResponseSchema.parse({
          status: 'MFA_REQUIRED',
          challengeId,
          challengeExpiresAt: challengeExpiresAt.toISOString(),
          recoveryTtlSeconds: MFA_SESSION_RECOVERY_TTL_SECONDS,
          allowedMethods: ['TOTP', 'BACKUP_CODE'],
        });
        ctx.logStep('sign_in_mfa_challenge', performance.now() - started, 'MFA_REQUIRED', 'ok');
        return new Response(JSON.stringify(challengePayload), { status: 200, headers });
      }

      const sessionId = generateUUIDv7(userRow.tx_now.getTime());
      const sessionToken = crypto.randomBytes(32).toString('base64url');
      const deadlines = computeSessionDeadlines(sessionMode, userRow.tx_now);

      await client.query(
        `INSERT INTO "sessions" (
           "id", "user_id", "token", "mode", "expires_at", "idle_expires_at", "absolute_expires_at",
           "last_activity_at", "ip_address", "user_agent", "email_change_projection_revision",
           "created_at", "updated_at"
         )
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9, $10, 0, $8::timestamptz, $8::timestamptz)`,
        [
          sessionId,
          userRow.id,
          sessionToken,
          sessionMode,
          deadlines.expiresAt,
          deadlines.idleExpiresAt,
          deadlines.absoluteExpiresAt,
          userRow.tx_now,
          ctx.clientIp,
          ctx.request.headers.get('user-agent') ?? null,
        ]
      );

      await client.query('COMMIT');

      if (limiter) {
        await limiter.afterVerify(params.rateLimitKey, ctx.clientIp, true, userRow.tx_now).catch(() => undefined);
      }

      const headers = new Headers({
        'content-type': 'application/json; charset=utf-8',
      });
      for (const cookieStr of buildSessionSetCookieHeaders({
        rawToken: sessionToken,
        secret: config.betterAuthSecret,
        useSecureCookies,
        mode: sessionMode,
        absoluteExpiresAt: deadlines.absoluteExpiresAt,
        now: userRow.tx_now,
      })) {
        headers.append('set-cookie', cookieStr);
      }

      const snapshot = AuthSnapshotSchema.parse({
        user: {
          id: userRow.id,
          email: userRow.email,
          name: userRow.name,
          emailVerified: Boolean(userRow.email_verified),
          accountStatus: AccountStatusSchema.parse(userRow.status),
        },
        session: {
          id: sessionId,
          mode: sessionMode,
          expiresAt: deadlines.expiresAt.toISOString(),
          absoluteExpiresAt: deadlines.absoluteExpiresAt.toISOString(),
        },
      });

      const payload = isNativeClientRequest(ctx.request)
        ? {
            ...snapshot,
            redirect: false,
            token: sessionToken,
            url: null,
          }
        : snapshot;

      ctx.logStep('sign_in_success', performance.now() - started, 'SESSION_CREATED', 'ok');
      return new Response(JSON.stringify(payload), { status: 200, headers });
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      ctx.logStep('sign_in_tx_unavailable', performance.now() - started, AuthErrorCode.AUTH_UNAVAILABLE, 'error');
      return jsonResponse({ code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Unable to create session cleanly.' }, 503);
    } finally {
      client.release();
    }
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
