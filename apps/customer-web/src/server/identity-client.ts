import {
  A03_MAX_LOGIN_BODY_BYTES,
  AuthErrorCode,
  AuthErrorCodeSchema,
  AuthSnapshotSchema,
  IdentityGetSessionResponseSchema,
  IdentitySignInResponseSchema,
  LogoutCurrentResultSchema,
  SignInMfaChallengeResponseSchema,
  VerifyMfaRequestSchema,
  parseLoginEmailRequestInput,
  parseLoginIdentifierRequestInput,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  type ApiAuthErrorResponse,
  type ApiResponse,
  type ApiSignInResponse,
  type AuthSnapshot,
  type LogoutCurrentResult,
  type SignInMfaChallengeResponse,
} from '@platform/contracts';
import { loadCustomerWebEnvConfig, parseOriginList } from '../config/env.ts';
import {
  resolveIdentityTransportFetch,
  type IdentityClientTlsCredentials,
} from './identity-mtls-fetch.ts';
import { resolveAuthBffClientForwarding } from './recovery-bff-guard.ts';

export const AUTH_BODY_CAP_BYTES = A03_MAX_LOGIN_BODY_BYTES;
export const DEFAULT_IDENTITY_TIMEOUT_MS = 8_000;

type FacadeEndpointKey =
  | 'sign-in/identifier'
  | 'sign-in/email'
  | 'verify-mfa'
  | 'get-session'
  | 'session/touch'
  | 'logout-current';

const ALLOWED_ENDPOINTS: ReadonlyMap<FacadeEndpointKey, 'GET' | 'POST'> = new Map([
  ['sign-in/identifier', 'POST'],
  ['sign-in/email', 'POST'],
  ['verify-mfa', 'POST'],
  ['get-session', 'GET'],
  ['session/touch', 'POST'],
  ['logout-current', 'POST'],
]);

export interface AuthFacadeOptions {
  identityBaseUrl?: string;
  trustedWebOrigins?: string[];
  internalServiceKey?: string;
  tls?: IdentityClientTlsCredentials;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function resolveIdentityBaseUrl(explicit?: string): string | null {
  const raw = explicit ?? process.env.IDENTITY_SERVICE_URL ?? process.env.IDENTITY_INTERNAL_BASE_URL ?? '';
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (
      process.env.NODE_ENV === 'production' &&
      (parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash)
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveTrustedOrigins(request: Request, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const envOrigins = loadCustomerWebEnvConfig().trustedWebOrigins;
  const reqOrigin = (() => {
    try {
      return new URL(request.url).origin;
    } catch {
      return '';
    }
  })();

  const combined = reqOrigin ? [...envOrigins, reqOrigin] : envOrigins;
  return Array.from(new Set(combined.filter(Boolean)));
}

export const resolveTrustedOriginsForRequest = resolveTrustedOrigins;

export function resolveStrictWebOrigins(
  request: Request,
  env: Record<string, string | undefined> = process.env,
  explicit?: string[]
): string[] {
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const envOrigins = parseOriginList(env.WEB_ALLOWED_ORIGINS ?? env.IDENTITY_TRUSTED_WEB_ORIGINS);
  if (envOrigins.length > 0) {
    return envOrigins;
  }
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === 'production') {
    return [];
  }
  return resolveTrustedOrigins(request);
}

export function buildSecurityHeaders(extra?: ConstructorParameters<typeof Headers>[0]): Headers {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store, private');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Vary', 'Cookie, Origin');
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return headers;
}

export const buildBffSecurityHeaders = buildSecurityHeaders;

export async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; text: string; byteLength: number } | { ok: false; tooLarge: boolean }> {
  const declaredLength = Number.parseInt(request.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, tooLarge: true };
  }

  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, tooLarge: true };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(merged), byteLength: total };
    } catch {
      return { ok: false, tooLarge: false };
    }
  }

  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    return { ok: false, tooLarge: true };
  }
  return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(buf), byteLength: buf.byteLength };
}

function bffSuccess<T>(data: T, status = 200, upstreamHeaders?: Headers): Response {
  const body: ApiResponse<T> = {
    success: true,
    data,
    timestamp: new Date().toISOString(),
  };

  const headers = buildBffSecurityHeaders();
  if (upstreamHeaders && typeof upstreamHeaders.getSetCookie === 'function') {
    for (const setCookie of upstreamHeaders.getSetCookie()) {
      headers.append('Set-Cookie', setCookie);
    }
  }

  return new Response(JSON.stringify(body), { status, headers });
}

function bffError(
  code: AuthErrorCode,
  message: string,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  const body: ApiAuthErrorResponse = {
    success: false,
    error: { code, message },
    timestamp: new Date().toISOString(),
  };
  const headers = buildBffSecurityHeaders(extraHeaders);
  return new Response(JSON.stringify(body), { status, headers });
}

function normalizeRouteSegments(segments: string[]): FacadeEndpointKey | null {
  if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('/'))) {
    return null;
  }
  const joined = segments.join('/');
  if (
    joined === 'sign-in/identifier' ||
    joined === 'sign-in/email' ||
    joined === 'verify-mfa' ||
    joined === 'get-session' ||
    joined === 'session/touch' ||
    joined === 'logout-current'
  ) {
    return joined;
  }
  return null;
}

export function checkWebCsrf(
  request: Request,
  trustedOrigins: string[],
  options: { requireJsonContentType?: boolean } = {}
): { ok: true; verifiedOrigin: string } | { ok: false } {
  const secFetchSite = (request.headers.get('sec-fetch-site') ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false };
  }

  const originHeader = (request.headers.get('origin') ?? '').trim();
  if (originHeader) {
    if (!trustedOrigins.includes(originHeader)) {
      return { ok: false };
    }
    const contentType = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const contentLength = Number.parseInt(request.headers.get('content-length') ?? '0', 10);
    if (options.requireJsonContentType) {
      if (contentType !== 'application/json') {
        return { ok: false };
      }
    } else {
      if (contentType && contentType !== 'application/json') {
        return { ok: false };
      }
      if (!contentType && contentLength > 0) {
        return { ok: false };
      }
    }
    return { ok: true, verifiedOrigin: originHeader };
  }

  return { ok: false };
}

function mapUpstreamErrorCode(rawCode: unknown, fallback: AuthErrorCode): AuthErrorCode {
  const parsed = AuthErrorCodeSchema.safeParse(rawCode);
  return parsed.success ? parsed.data : fallback;
}

export function createAuthFacadeHandler(options: AuthFacadeOptions = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS;

  return async function handleAuthFacade(request: Request, pathSegments: string[]): Promise<Response> {
    const endpoint = normalizeRouteSegments(pathSegments);
    if (!endpoint) {
      return bffError(AuthErrorCode.BAD_REQUEST, 'Auth endpoint not found.', 404);
    }

    const forwarding = resolveAuthBffClientForwarding(request, {
      internalServiceKey: options.internalServiceKey,
      identityBaseUrl: options.identityBaseUrl,
    });
    if (!forwarding.ok) {
      return bffError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
        503
      );
    }

    const expectedMethod = ALLOWED_ENDPOINTS.get(endpoint)!;
    if (request.method.toUpperCase() !== expectedMethod) {
      return bffError(AuthErrorCode.BAD_REQUEST, 'Method not allowed for this endpoint.', 405);
    }

    const requestUrl = new URL(request.url);
    if (Array.from(requestUrl.searchParams.keys()).length > 0) {
      return bffError(AuthErrorCode.BAD_REQUEST, 'Query parameters are not permitted.', 400);
    }

    const identityBaseUrl = resolveIdentityBaseUrl(options.identityBaseUrl);
    if (!identityBaseUrl) {
      const code =
        endpoint === 'logout-current' ? AuthErrorCode.LOGOUT_UNCONFIRMED : AuthErrorCode.AUTH_UNAVAILABLE;
      return bffError(code, 'Identity service endpoint is not configured.', 503);
    }

    let verifiedOrigin = '';
    if (expectedMethod === 'POST') {
      const trustedOrigins = resolveTrustedOriginsForRequest(request, options.trustedWebOrigins);
      const csrf = checkWebCsrf(request, trustedOrigins);
      if (!csrf.ok) {
        return bffError(AuthErrorCode.FORBIDDEN, 'Origin or content type rejected.', 403);
      }
      verifiedOrigin = csrf.verifiedOrigin;
    }

    let forwardBody: string | undefined;
    if (expectedMethod === 'POST') {
      const bodyCapBytes = loadCustomerWebEnvConfig().a03MaxLoginBodyBytes ?? A03_MAX_LOGIN_BODY_BYTES;
      const readRes = await readBoundedUtf8Body(request, bodyCapBytes);
      if (!readRes.ok) {
        return readRes.tooLarge
          ? bffError(AuthErrorCode.PAYLOAD_TOO_LARGE, 'Request body exceeds 16 KiB limit.', 413)
          : bffError(AuthErrorCode.BAD_REQUEST, 'Unable to read request body.', 400);
      }

      if (endpoint === 'sign-in/identifier' || endpoint === 'sign-in/email') {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readRes.text);
        } catch {
          return bffError(AuthErrorCode.BAD_REQUEST, 'Malformed JSON request body.', 400);
        }
        const validated =
          endpoint === 'sign-in/identifier'
            ? parseLoginIdentifierRequestInput(parsedJson)
            : parseLoginEmailRequestInput(parsedJson);
        if (!validated.success) {
          return bffError(
            AuthErrorCode.BAD_REQUEST,
            endpoint === 'sign-in/identifier'
              ? 'Identifier (email or phone), password, and rememberMe are required.'
              : 'Email, password, and rememberMe are required.',
            400
          );
        }
        forwardBody = JSON.stringify(validated.data);
      } else if (endpoint === 'verify-mfa') {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readRes.text);
        } catch {
          return bffError(AuthErrorCode.BAD_REQUEST, 'Malformed JSON request body.', 400);
        }
        const validatedMfa = VerifyMfaRequestSchema.safeParse(parsedJson);
        if (!validatedMfa.success) {
          return bffError(AuthErrorCode.BAD_REQUEST, 'Invalid MFA verification payload.', 400);
        }
        forwardBody = JSON.stringify(validatedMfa.data);
      } else {
        const text = readRes.text.trim();
        if (text.length > 0 && text !== '{}') {
          return bffError(AuthErrorCode.BAD_REQUEST, 'Endpoint expects an empty body.', 400);
        }
        forwardBody = '{}';
      }
    }

    const forwardHeaders = new Headers();
    const incomingCookie = request.headers.get('cookie');
    if (incomingCookie) {
      forwardHeaders.set('cookie', incomingCookie);
    }
    const userAgent = request.headers.get('user-agent');
    if (userAgent) {
      forwardHeaders.set('user-agent', userAgent);
    }
    if (forwarding.internalServiceKey && forwarding.internalServiceKey.length > 0) {
      forwardHeaders.set('x-internal-service-key', forwarding.internalServiceKey);
      forwardHeaders.set('x-service-principal', 'web-bff');
      if (forwarding.clientIp) {
        forwardHeaders.set('x-original-client-ip', forwarding.clientIp);
      }
    } else if (forwarding.mode === 'direct_non_edge' && forwarding.clientIp) {
      // Legacy non-Edge test harness compatibility when internal forwarding key is unconfigured
      forwardHeaders.set('x-forwarded-for', forwarding.clientIp);
    }
    if (expectedMethod === 'POST') {
      forwardHeaders.set('origin', verifiedOrigin);
      forwardHeaders.set('content-type', 'application/json');
    }

    let transportFetch: typeof fetch;
    try {
      transportFetch = resolveIdentityTransportFetch({
        identityBaseUrl,
        fetchImpl: options.fetchImpl,
        tls: options.tls,
      });
    } catch {
      const code =
        endpoint === 'logout-current' ? AuthErrorCode.LOGOUT_UNCONFIRMED : AuthErrorCode.AUTH_UNAVAILABLE;
      return bffError(code, 'Identity service transport configuration invalid.', 503);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let upstreamRes: Response;
    try {
      upstreamRes = await transportFetch(`${identityBaseUrl}/api/auth/${endpoint}`, {
        method: expectedMethod,
        headers: forwardHeaders,
        body: forwardBody,
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'manual',
      });
    } catch {
      const code =
        endpoint === 'logout-current' ? AuthErrorCode.LOGOUT_UNCONFIRMED : AuthErrorCode.AUTH_UNAVAILABLE;
      return bffError(code, 'Identity service temporarily unreachable.', 503);
    } finally {
      clearTimeout(timer);
    }

    if (!upstreamRes.ok) {
      let errPayload: {
        code?: unknown;
        message?: unknown;
        error?: { code?: unknown; message?: unknown };
      } = {};
      try {
        errPayload = (await upstreamRes.json()) as typeof errPayload;
      } catch {
        errPayload = {};
      }

      const rawErrCode = errPayload.code ?? errPayload.error?.code;
      const rawErrMessage = errPayload.message ?? errPayload.error?.message;
      const fallbackCode =
        upstreamRes.status >= 500
          ? endpoint === 'logout-current'
            ? AuthErrorCode.LOGOUT_UNCONFIRMED
            : AuthErrorCode.AUTH_UNAVAILABLE
          : upstreamRes.status === 401
            ? AuthErrorCode.UNAUTHENTICATED
            : AuthErrorCode.BAD_REQUEST;

      const mappedCode = mapUpstreamErrorCode(rawErrCode, fallbackCode);
      const retryAfter = upstreamRes.headers.get('retry-after');
      const extraHeaders = retryAfter ? { 'Retry-After': retryAfter } : undefined;
      const safeMessage =
        typeof rawErrMessage === 'string' && rawErrMessage.length > 0
          ? rawErrMessage
          : 'Authentication request failed.';

      // On unconfirmed/failed logout or upstream 5xx, do NOT forward Set-Cookie clearing headers
      return bffError(mappedCode, safeMessage, upstreamRes.status, extraHeaders);
    }

    let rawJson: unknown;
    try {
      rawJson = await upstreamRes.json();
    } catch {
      const code =
        endpoint === 'logout-current' ? AuthErrorCode.LOGOUT_UNCONFIRMED : AuthErrorCode.AUTH_UNAVAILABLE;
      return bffError(code, 'Malformed upstream Identity response.', 503);
    }

    if (endpoint === 'logout-current') {
      const parsed = LogoutCurrentResultSchema.safeParse(rawJson);
      if (!parsed.success) {
        return bffError(AuthErrorCode.LOGOUT_UNCONFIRMED, 'Invalid logout confirmation payload.', 503);
      }
      const result: LogoutCurrentResult = parsed.data;
      return bffSuccess(result, 200, upstreamRes.headers);
    }

    const rawObj =
      rawJson !== null && typeof rawJson === 'object' && !Array.isArray(rawJson)
        ? (rawJson as Record<string, unknown>)
        : null;

    if (endpoint === 'sign-in/identifier' || endpoint === 'sign-in/email') {
      if (rawObj && rawObj.status === 'MFA_REQUIRED') {
        const parsedChallenge = SignInMfaChallengeResponseSchema.safeParse({
          status: rawObj.status,
          challengeId: rawObj.challengeId,
          challengeExpiresAt: rawObj.challengeExpiresAt,
          recoveryTtlSeconds: rawObj.recoveryTtlSeconds,
          allowedMethods: rawObj.allowedMethods,
        });
        if (!parsedChallenge.success) {
          return bffError(AuthErrorCode.AUTH_UNAVAILABLE, 'Invalid Identity MFA challenge payload.', 503);
        }
        const verifiedEnvelope = IdentitySignInResponseSchema.parse(parsedChallenge.data) as SignInMfaChallengeResponse;
        const response = bffSuccess<SignInMfaChallengeResponse>(verifiedEnvelope, 200, upstreamRes.headers);
        return response as Response & { readonly _contractCheck?: ApiSignInResponse };
      }
    }

    const candidateSnapshot = rawObj ? { user: rawObj.user, session: rawObj.session } : rawJson;

    if (endpoint === 'get-session') {
      const parsed = IdentityGetSessionResponseSchema.safeParse(candidateSnapshot);
      if (!parsed.success) {
        return bffError(AuthErrorCode.AUTH_UNAVAILABLE, 'Invalid Identity session response.', 503);
      }
      return bffSuccess<AuthSnapshot | null>(parsed.data, 200, upstreamRes.headers);
    }

    // sign-in/* (non-MFA), verify-mfa (200), and session/touch strictly strip extra fields via AuthSnapshotSchema
    const parsedSnapshot = AuthSnapshotSchema.safeParse(candidateSnapshot);
    if (!parsedSnapshot.success) {
      return bffError(AuthErrorCode.AUTH_UNAVAILABLE, 'Invalid Identity snapshot payload.', 503);
    }
    return bffSuccess<AuthSnapshot>(parsedSnapshot.data, 200, upstreamRes.headers);
  };
}

const defaultFacadeHandler = createAuthFacadeHandler();

export function handleAuthFacadeRequest(
  request: Request,
  context: { pathSegments: string[] }
): Promise<Response> {
  return defaultFacadeHandler(request, context.pathSegments);
}
