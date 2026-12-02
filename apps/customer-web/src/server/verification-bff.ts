import crypto from 'node:crypto';
import net from 'node:net';
import {
  AUTHENTICATED_VERIFICATION_ALREADY_VERIFIED_MESSAGE,
  AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
  AuthenticatedSendVerificationRequestSchema,
  AuthenticatedSendVerificationResponseSchema,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  PublicVerificationRequestResponseSchema,
  PublicVerificationRequestSchema,
  UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE,
  UNIFIED_VERIFICATION_REJECTED_MESSAGE,
  UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
  VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
  VERIFICATION_USER_MISMATCH_MESSAGE,
  VerificationErrorResponseSchema,
  VerifyEmailOtpRequestSchema,
  VerifyEmailOtpSuccessResponseSchema,
} from '@platform/contracts';
import {
  AUTH_BODY_CAP_BYTES,
  DEFAULT_IDENTITY_TIMEOUT_MS,
  checkWebCsrf,
  resolveIdentityBaseUrl,
  resolveTrustedOrigins,
} from './identity-client.ts';
import { resolveIdentityTransportFetch } from './identity-mtls-fetch.ts';
import { resolveAuthBffClientForwarding } from './recovery-bff-guard.ts';

export interface VerificationBffDeps {
  identityServiceUrl?: string;
  internalServiceKey?: string;
  trustedWebOrigins?: string[];
  trustProxy?: boolean;
  ingressKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return trimmed;
}

function getIdentityBaseUrl(deps?: VerificationBffDeps): string | null {
  return (
    resolveIdentityBaseUrl(deps?.identityServiceUrl) ??
    (process.env.NODE_ENV === 'production' ? null : 'http://127.0.0.1:4010')
  );
}

function getInternalServiceKey(deps?: VerificationBffDeps): string {
  return (
    deps?.internalServiceKey ??
    process.env.INTERNAL_SERVICE_KEY ??
    process.env.IDENTITY_INTERNAL_SERVICE_KEY ??
    ''
  ).trim();
}

function extractTrustedForwardedIp(
  request: Request,
  edgeClientIp: string | null,
  deps?: VerificationBffDeps
): string | Response | undefined {
  const trustProxy = deps?.trustProxy ?? process.env.TRUST_PROXY === 'true';
  if (!trustProxy) return edgeClientIp ?? undefined;

  const expected = Buffer.from((deps?.ingressKey ?? process.env.VERIFICATION_INGRESS_KEY ?? '').trim());
  if (expected.length < 32) {
    return bffJsonResponse(503, {
      success: false,
      error: { code: 'SERVICE_DEGRADED', message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE },
    });
  }

  const presented = Buffer.from(request.headers.get('x-verification-ingress-key') ?? '');
  const ip = edgeClientIp ?? normalizeIp(request.headers.get('x-real-ip') ?? '');
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected) || !net.isIP(ip)) {
    return bffJsonResponse(403, {
      success: false,
      error: { code: 'AUTH_REQUIRED', message: 'Không thể xác thực nguồn yêu cầu.' },
    });
  }

  return ip;
}

function bffJsonResponse(status: number, body: unknown, retryAfter?: string | null): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin',
  });
  if (retryAfter) {
    headers.set('Retry-After', retryAfter);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function validateVerificationBoundary(
  request: Request,
  deps?: VerificationBffDeps
): Response | null {
  if (request.method.toUpperCase() !== 'POST') {
    return bffJsonResponse(405, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Phương thức HTTP không được hỗ trợ.',
      },
    });
  }

  const url = new URL(request.url);
  if (url.searchParams.size > 0) {
    return bffJsonResponse(400, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Không cho phép truyền tham số truy vấn tại endpoint xác minh.',
      },
    });
  }

  const trustedOrigins = resolveTrustedOrigins(request, deps?.trustedWebOrigins);
  const csrf = checkWebCsrf(request, trustedOrigins);
  if (!csrf.ok) {
    return bffJsonResponse(403, {
      success: false,
      error: {
        code: 'AUTH_REQUIRED',
        message: 'Nguồn gốc yêu cầu hoặc loại nội dung không được phép.',
      },
    });
  }

  return null;
}

async function readBoundedJsonRequest(
  request: Request,
  options?: { allowEmpty?: boolean }
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const numeric = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(numeric) && numeric > AUTH_BODY_CAP_BYTES) {
      return {
        ok: false,
        response: bffJsonResponse(413, {
          success: false,
          error: {
            code: 'INVALID_INPUT',
            message: 'Dữ liệu gửi lên vượt quá giới hạn 16 KiB.',
          },
        }),
      };
    }
  }

  let rawText = '';
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > AUTH_BODY_CAP_BYTES) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            response: bffJsonResponse(413, {
              success: false,
              error: {
                code: 'INVALID_INPUT',
                message: 'Dữ liệu gửi lên vượt quá giới hạn 16 KiB.',
              },
            }),
          };
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(combined);
    } catch {
      return {
        ok: false,
        response: bffJsonResponse(400, {
          success: false,
          error: {
            code: 'INVALID_INPUT',
            message: 'Không thể đọc nội dung yêu cầu.',
          },
        }),
      };
    }
  }

  if (rawText.trim().length === 0) {
    if (options?.allowEmpty) {
      return { ok: true, data: {} };
    }
    return {
      ok: false,
      response: bffJsonResponse(400, {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'Dữ liệu gửi lên không đúng định dạng JSON.',
        },
      }),
    };
  }

  try {
    const data = JSON.parse(rawText) as unknown;
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      response: bffJsonResponse(400, {
        success: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'Dữ liệu gửi lên không đúng định dạng JSON.',
        },
      }),
    };
  }
}

type VerificationEndpoint = 'request' | 'send-authenticated' | 'verify';

function upstreamUnavailable(): Response {
  return bffJsonResponse(503, {
    success: false,
    error: {
      code: 'SERVICE_DEGRADED',
      message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
    },
  });
}

function verificationAuthRequired(): Response {
  return bffJsonResponse(401, {
    success: false,
    error: { code: 'AUTH_REQUIRED', message: 'Vui lòng đăng nhập để thực hiện thao tác này.' },
  });
}

function validatedUpstreamResponse(
  endpoint: VerificationEndpoint,
  status: number,
  body: unknown,
  forwardedCookie: boolean,
  requireAuthenticated: boolean
): Response {
  if (status === 200) {
    if (endpoint === 'request') {
      const parsed = PublicVerificationRequestResponseSchema.safeParse(body);
      return parsed.success && parsed.data.cooldownSeconds === EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
        ? bffJsonResponse(200, parsed.data)
        : upstreamUnavailable();
    }
    if (endpoint === 'send-authenticated') {
      const parsed = AuthenticatedSendVerificationResponseSchema.safeParse(body);
      if (!parsed.success) return upstreamUnavailable();
      const { alreadyVerified, cooldownSeconds, sent } = parsed.data;
      if (
        alreadyVerified
          ? sent || cooldownSeconds !== 0
          : cooldownSeconds < 1 || cooldownSeconds > EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
      ) return upstreamUnavailable();

      const message = alreadyVerified
        ? AUTHENTICATED_VERIFICATION_ALREADY_VERIFIED_MESSAGE
        : sent
          ? AUTHENTICATED_VERIFICATION_SENT_MESSAGE
          : `Bạn vừa yêu cầu mã xác minh. Vui lòng đợi ${cooldownSeconds} giây trước khi yêu cầu mã mới.`;
      return bffJsonResponse(200, { sent, alreadyVerified, message, cooldownSeconds });
    }

    const parsed = VerifyEmailOtpSuccessResponseSchema.safeParse(body);
    if (!parsed.success) return upstreamUnavailable();
    const { sessionMode, nextAction, user } = parsed.data;
    const authenticated = sessionMode === 'authenticated';
    if (
      authenticated
        ? !forwardedCookie || nextAction !== 'continue' || !user ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(user.id)
        : requireAuthenticated || nextAction !== 'login' || user !== undefined
    ) return upstreamUnavailable();

    return bffJsonResponse(200, {
      verified: true,
      sessionMode,
      nextAction,
      message: authenticated
        ? VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE
        : VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE,
      ...(user ? { user } : {}),
    });
  }

  const parsed = VerificationErrorResponseSchema.safeParse(body);
  if (!parsed.success) return upstreamUnavailable();
  const { code, retryAfterSeconds } = parsed.data.error;
  switch (code) {
    case 'RATE_LIMITED':
      if (status !== 429 || !retryAfterSeconds) return upstreamUnavailable();
      return bffJsonResponse(status, {
        success: false,
        error: { code, message: UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE, retryAfterSeconds },
      }, String(retryAfterSeconds));
    case 'INVALID_INPUT':
      return status === 400
        ? bffJsonResponse(status, { success: false, error: { code, message: 'Định dạng yêu cầu không hợp lệ.' } })
        : upstreamUnavailable();
    case 'EMAIL_VERIFICATION_REJECTED':
      return status === 400 && endpoint !== 'request'
        ? bffJsonResponse(status, { success: false, error: { code, message: UNIFIED_VERIFICATION_REJECTED_MESSAGE } })
        : upstreamUnavailable();
    case 'AUTH_REQUIRED':
      return status === 401 && (endpoint === 'send-authenticated' || requireAuthenticated)
        ? verificationAuthRequired()
        : upstreamUnavailable();
    case 'USER_MISMATCH':
      return status === 403 && endpoint !== 'request' && forwardedCookie
        ? bffJsonResponse(status, { success: false, error: { code, message: VERIFICATION_USER_MISMATCH_MESSAGE } })
        : upstreamUnavailable();
    case 'SERVICE_DEGRADED':
      return upstreamUnavailable();
  }
}

async function forwardToIdentity(
  request: Request,
  route: VerificationEndpoint,
  payload: unknown,
  deps?: VerificationBffDeps,
  requireAuthenticated = false
): Promise<Response> {
  const internalKey = getInternalServiceKey(deps);
  const baseUrl = getIdentityBaseUrl(deps);
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS;

  if (!internalKey || !baseUrl) {
    return upstreamUnavailable();
  }

  // Verify the signed address before checking the verification route's separate Caddy ingress key.
  const forwarding = resolveAuthBffClientForwarding(request, {
    internalServiceKey: internalKey,
    identityBaseUrl: baseUrl,
  });
  if (!forwarding.ok) return upstreamUnavailable();

  const endpoint = `${baseUrl}/api/v1/identity/email-verification/${route}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Internal-Service-Key': internalKey,
    'X-Service-Principal': 'web-bff',
    // Fresh opaque correlation ID generated server-side (`#14`).
    'X-Correlation-Id': crypto.randomUUID(),
  };

  const forwardedIp = extractTrustedForwardedIp(
    request,
    forwarding.mode === 'edge_verified' ? forwarding.clientIp : null,
    deps
  );
  if (forwardedIp instanceof Response) return forwardedIp;
  if (forwardedIp) {
    headers['X-Original-Client-IP'] = forwardedIp;
  } else if (process.env.NODE_ENV === 'test') {
    const testIp = request.headers.get('x-test-client-ip')?.trim();
    if (testIp) {
      headers['X-Test-Client-IP'] = testIp;
    }
  }

  const cookie = route === 'request' ? null : request.headers.get('cookie')?.trim();
  if (cookie) headers['Cookie'] = cookie;

  try {
    const fetchImpl = resolveIdentityTransportFetch({ identityBaseUrl: baseUrl, fetchImpl: deps?.fetchImpl });
    const upstream = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      return upstreamUnavailable();
    }

    const body: unknown = await upstream.json();
    return validatedUpstreamResponse(route, upstream.status, body, Boolean(cookie), requireAuthenticated);
  } catch {
    return upstreamUnavailable();
  }
}

export async function handleVerificationRequestBff(
  request: Request,
  deps?: VerificationBffDeps
): Promise<Response> {
  const boundaryErr = validateVerificationBoundary(request, deps);
  if (boundaryErr) return boundaryErr;

  const raw = await readBoundedJsonRequest(request);
  if (!raw.ok) return raw.response;

  const parsed = PublicVerificationRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return bffJsonResponse(400, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: parsed.error.issues[0]?.message ?? 'Vui lòng nhập địa chỉ email hợp lệ.',
      },
    });
  }

  return forwardToIdentity(
    request,
    'request',
    { email: parsed.data.email },
    deps
  );
}

export async function handleAuthenticatedSendVerificationBff(
  request: Request,
  deps?: VerificationBffDeps
): Promise<Response> {
  const boundaryErr = validateVerificationBoundary(request, deps);
  if (boundaryErr) return boundaryErr;

  const raw = await readBoundedJsonRequest(request, { allowEmpty: true });
  if (!raw.ok) return raw.response;
  const parsed = AuthenticatedSendVerificationRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return bffJsonResponse(400, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Định dạng yêu cầu gửi mã xác minh không hợp lệ.',
      },
    });
  }

  const cookie = request.headers.get('cookie');
  if (!cookie || cookie.trim().length === 0) {
    return verificationAuthRequired();
  }

  return forwardToIdentity(request, 'send-authenticated', parsed.data, deps);
}

export async function handleVerifyEmailOtpBff(
  request: Request,
  deps?: VerificationBffDeps
): Promise<Response> {
  const boundaryErr = validateVerificationBoundary(request, deps);
  if (boundaryErr) return boundaryErr;

  const raw = await readBoundedJsonRequest(request);
  if (!raw.ok) return raw.response;

  const parsed = VerifyEmailOtpRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return bffJsonResponse(400, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: parsed.error.issues[0]?.message ?? 'Mã OTP phải gồm đúng 6 chữ số.',
      },
    });
  }

  const hasCookie = Boolean(request.headers.get('cookie')?.trim());
  const requireAuthenticated = parsed.data.sessionMode === 'authenticated';
  if (requireAuthenticated && !hasCookie) return verificationAuthRequired();
  if (!hasCookie && !parsed.data.email) {
    return bffJsonResponse(400, {
      success: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Vui lòng nhập địa chỉ email cần xác minh.',
      },
    });
  }

  return forwardToIdentity(request, 'verify', parsed.data, deps, requireAuthenticated);
}
