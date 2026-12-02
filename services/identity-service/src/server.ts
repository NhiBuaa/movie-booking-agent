import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { AuthErrorCode, InternalRevocationSinceQuerySchema } from '@platform/contracts';
import { loadIdentityConfig, type IdentityConfig } from './config.ts';
import {
  applyAuthSecurityHeaders,
  checkOriginAndCsrf,
  createRedactedLogger,
  extractClientIp,
  isAuthorizedMtlsPeer,
  mapCsrfRejectionToStatus,
  matchAllowedRoute,
  PayloadTooLargeError,
  readBoundedBody,
  resolveForwardedClientIp,
  writeAuthErrorResponse,
  type AllowedRouteId,
  type AuthLogSink,
} from './http-boundary.ts';
import type { IdentityRecoveryConfig } from './recovery-config.ts';

export interface IdentityRouteContext {
  request: Request;
  rawReq: IncomingMessage;
  pathname: string;
  searchParams: URLSearchParams;
  bodyBuffer: Buffer;
  clientIp: string;
  config: IdentityConfig;
  logStep: (step: string, durationMs: number, code: string, outcome: 'ok' | 'rejected' | 'error') => void;
}

export type IdentityRouteHandler = (ctx: IdentityRouteContext) => Promise<Response>;

export interface IdentityServerHandlers {
  signInIdentifier?: IdentityRouteHandler;
  signInEmail?: IdentityRouteHandler;
  registerV1?: IdentityRouteHandler;
  emailVerificationRequest?: IdentityRouteHandler;
  emailVerificationSendAuth?: IdentityRouteHandler;
  emailVerificationVerify?: IdentityRouteHandler;
  internalClaimCheckConsume?: IdentityRouteHandler;
  getSession?: IdentityRouteHandler;
  sessionTouch?: IdentityRouteHandler;
  logoutCurrent?: IdentityRouteHandler;
  pwdRecoveryRequest?: IdentityRouteHandler;
  pwdRecoveryResend?: IdentityRouteHandler;
  pwdRecoveryVerifyOtp?: IdentityRouteHandler;
  pwdRecoveryConfirm?: IdentityRouteHandler;
  internalClaimCheckGet?: IdentityRouteHandler;
  internalIssueCoreAssertion?: IdentityRouteHandler;
  internalAuthorizeCoreAction?: IdentityRouteHandler;
  internalRevocationsWatermark?: IdentityRouteHandler;
  internalRevocationsSince?: IdentityRouteHandler;
  internalRevocationsAck?: IdentityRouteHandler;
  checkReady?: () => Promise<boolean>;
}

export interface CreateIdentityListenerOptions {
  config: IdentityConfig;
  recoveryConfig?: IdentityRecoveryConfig;
  handlers?: IdentityServerHandlers;
  logSink?: AuthLogSink;
}

function buildWebHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function sendWebResponse(
  res: ServerResponse,
  response: Response,
  allowedCorsOrigin?: string
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    res.setHeader(key, value);
  });

  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  if (setCookies.length > 0) {
    res.setHeader('Set-Cookie', setCookies);
  }

  applyAuthSecurityHeaders(res, allowedCorsOrigin);
  const body = Buffer.from(await response.arrayBuffer());
  res.end(body);
}

export function createIdentityRequestListener(options: CreateIdentityListenerOptions): RequestListener {
  const { config, recoveryConfig, handlers = {}, logSink } = options;
  const logger = createRedactedLogger(logSink);

  return async (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = performance.now();
    const requestUrl = new URL(req.url ?? '/', config.baseUrl);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      const csrf = checkOriginAndCsrf(req, 'OPTIONS', config);
      if (!csrf.allowed) {
        logger.record({
          component: 'http-boundary',
          step: 'preflight',
          durationMs: performance.now() - startedAt,
          code: csrf.reason ?? 'FORBIDDEN',
          outcome: 'rejected',
        });
        writeAuthErrorResponse(res, 403, AuthErrorCode.FORBIDDEN, 'Origin not permitted.');
        return;
      }
      applyAuthSecurityHeaders(res, csrf.allowedCorsOrigin);
      res.statusCode = 204;
      res.end();
      return;
    }

    const routeId: AllowedRouteId | null = matchAllowedRoute(method, requestUrl.pathname);
    if (!routeId) {
      logger.record({
        component: 'http-boundary',
        step: 'route_allowlist',
        durationMs: performance.now() - startedAt,
        code: 'ROUTE_NOT_ALLOWED',
        outcome: 'rejected',
      });
      writeAuthErrorResponse(res, 404, AuthErrorCode.BAD_REQUEST, 'Endpoint not found.');
      return;
    }

    if (routeId === 'health') {
      applyAuthSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    const allowedMtlsPrincipals = routeId === 'internal_claim_check_consume'
      ? ['notification-service']
      : routeId.startsWith('pwd_recovery_') || routeId.startsWith('internal_')
        ? undefined
        : ['web-bff', 'mobile-gateway'];

    if (
      config.requireMtls &&
      allowedMtlsPrincipals &&
      !isAuthorizedMtlsPeer(req, allowedMtlsPrincipals)
    ) {
      logger.record({
        component: 'http-boundary',
        step: 'mtls_peer_auth',
        durationMs: performance.now() - startedAt,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
        outcome: 'rejected',
      });
      writeAuthErrorResponse(res, 401, AuthErrorCode.UNAUTHENTICATED, 'Valid mTLS client certificate is required.');
      return;
    }

    if (Array.from(requestUrl.searchParams.keys()).length > 0) {
      if (routeId === 'internal_revocations_since') {
        const queryObj: Record<string, string> = {};
        const keys = Array.from(requestUrl.searchParams.keys());
        const hasDuplicate = new Set(keys).size !== keys.length;
        for (const k of keys) {
          queryObj[k] = requestUrl.searchParams.get(k) ?? '';
        }
        const parsedQuery = hasDuplicate
          ? { success: false as const }
          : InternalRevocationSinceQuerySchema.safeParse(queryObj);
        if (!parsedQuery.success) {
          logger.record({
            component: 'http-boundary',
            step: 'revocation_since_query_rejected',
            durationMs: performance.now() - startedAt,
            code: AuthErrorCode.BAD_REQUEST,
            outcome: 'rejected',
          });
          writeAuthErrorResponse(res, 400, AuthErrorCode.BAD_REQUEST, 'Invalid revocation query parameters.');
          return;
        }
      } else {
        logger.record({
          component: 'http-boundary',
          step: 'query_override_rejected',
          durationMs: performance.now() - startedAt,
          code: AuthErrorCode.BAD_REQUEST,
          outcome: 'rejected',
        });
        writeAuthErrorResponse(res, 400, AuthErrorCode.BAD_REQUEST, 'Query parameters are not permitted on this endpoint.');
        return;
      }
    }

    const csrf = checkOriginAndCsrf(req, routeId, config);
    if (!csrf.allowed) {
      const mapped = mapCsrfRejectionToStatus(csrf.reason);
      logger.record({
        component: 'http-boundary',
        step: 'csrf_origin_check',
        durationMs: performance.now() - startedAt,
        code: csrf.reason ?? mapped.code,
        outcome: 'rejected',
      });
      writeAuthErrorResponse(res, mapped.status, mapped.code, 'Request origin or content type rejected.');
      return;
    }

    let bodyBuffer: Buffer = Buffer.alloc(0);
    if (method === 'POST') {
      try {
        bodyBuffer = await readBoundedBody(req, config.bodyLimitBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          logger.record({
            component: 'http-boundary',
            step: 'body_cap',
            durationMs: performance.now() - startedAt,
            code: AuthErrorCode.PAYLOAD_TOO_LARGE,
            outcome: 'rejected',
          });
          writeAuthErrorResponse(res, 413, AuthErrorCode.PAYLOAD_TOO_LARGE, 'Request body exceeds 16 KiB limit.');
          return;
        }
        logger.record({
          component: 'http-boundary',
          step: 'body_read',
          durationMs: performance.now() - startedAt,
          code: AuthErrorCode.BAD_REQUEST,
          outcome: 'error',
        });
        writeAuthErrorResponse(res, 400, AuthErrorCode.BAD_REQUEST, 'Unable to read request body.');
        return;
      }
    }

    const handlerMap: Record<Exclude<AllowedRouteId, 'health'>, IdentityRouteHandler | undefined> = {
      sign_in_identifier: handlers.signInIdentifier,
      sign_in_email: handlers.signInEmail,
      register_v1: handlers.registerV1,
      email_verification_request: handlers.emailVerificationRequest,
      email_verification_send_auth: handlers.emailVerificationSendAuth,
      email_verification_verify: handlers.emailVerificationVerify,
      internal_claim_check_consume: handlers.internalClaimCheckConsume,
      get_session: handlers.getSession,
      session_touch: handlers.sessionTouch,
      logout_current: handlers.logoutCurrent,
      pwd_recovery_request: handlers.pwdRecoveryRequest,
      pwd_recovery_resend: handlers.pwdRecoveryResend,
      pwd_recovery_verify_otp: handlers.pwdRecoveryVerifyOtp,
      pwd_recovery_confirm: handlers.pwdRecoveryConfirm,
      internal_claim_check_get: handlers.internalClaimCheckGet,
      internal_issue_core_assertion: handlers.internalIssueCoreAssertion,
      internal_authorize_core_action: handlers.internalAuthorizeCoreAction,
      internal_revocations_watermark: handlers.internalRevocationsWatermark,
      internal_revocations_since: handlers.internalRevocationsSince,
      internal_revocations_ack: handlers.internalRevocationsAck,
    };

    const targetHandler = handlerMap[routeId];
    if (!targetHandler) {
      logger.record({
        component: 'http-boundary',
        step: routeId,
        durationMs: performance.now() - startedAt,
        code: AuthErrorCode.AUTH_UNAVAILABLE,
        outcome: 'error',
      });
      writeAuthErrorResponse(res, 503, AuthErrorCode.AUTH_UNAVAILABLE, 'Identity authentication handler unavailable.');
      return;
    }

    let resolvedClientIp = extractClientIp(req, config);
    if (
      routeId === 'register_v1' ||
      routeId === 'sign_in_identifier' ||
      routeId === 'sign_in_email' ||
      routeId === 'get_session' ||
      routeId === 'session_touch' ||
      routeId === 'logout_current' ||
      routeId === 'email_verification_request' ||
      routeId === 'email_verification_send_auth' ||
      routeId === 'email_verification_verify'
    ) {
      const ipResolution = resolveForwardedClientIp(req, config, process.env, recoveryConfig);
      if (!ipResolution.ok) {
        logger.record({
          component: 'http-boundary',
          step: 'ip_forwarding',
          durationMs: performance.now() - startedAt,
          code: ipResolution.code,
          outcome: 'rejected',
        });
        applyAuthSecurityHeaders(res, csrf.allowedCorsOrigin);
        res.statusCode = ipResolution.status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            success: false,
            code: ipResolution.code,
            message: ipResolution.message,
          })
        );
        return;
      }
      resolvedClientIp = ipResolution.clientIp;
    }

    try {
      const webRequest = new Request(requestUrl.toString(), {
        method,
        headers: buildWebHeaders(req),
        body: method === 'POST' ? new Uint8Array(bodyBuffer) : undefined,
      });

      const response = await targetHandler({
        request: webRequest,
        rawReq: req,
        pathname: requestUrl.pathname,
        searchParams: requestUrl.searchParams,
        bodyBuffer,
        clientIp: resolvedClientIp,
        config,
        logStep: (step, durationMs, code, outcome) => {
          logger.record({ component: 'identity-service', step, durationMs, code, outcome });
        },
      });

      await sendWebResponse(res, response, csrf.allowedCorsOrigin);
    } catch {
      logger.record({
        component: 'identity-service',
        step: routeId,
        durationMs: performance.now() - startedAt,
        code: AuthErrorCode.AUTH_UNAVAILABLE,
        outcome: 'error',
      });
      writeAuthErrorResponse(res, 503, AuthErrorCode.AUTH_UNAVAILABLE, 'Identity service error.');
    }
  };
}

export function createIdentityHttpServer(options: CreateIdentityListenerOptions): http.Server | https.Server {
  const listener = createIdentityRequestListener(options);
  if (options.config.tls) {
    return https.createServer(
      {
        cert: options.config.tls.cert,
        key: options.config.tls.key,
        ca: options.config.tls.ca,
        requestCert: true,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
      },
      listener
    );
  }
  return http.createServer(listener);
}

export async function startIdentityServer(
  env: NodeJS.ProcessEnv = process.env,
  handlers: IdentityServerHandlers = {}
): Promise<http.Server | https.Server> {
  const config = loadIdentityConfig(env);
  const server = createIdentityHttpServer({ config, handlers });
  await new Promise<void>((resolve) => {
    server.listen(config.port, config.bindHost, () => resolve());
  });
  return server;
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  await startIdentityServer();
}
