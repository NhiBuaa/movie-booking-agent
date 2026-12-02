import {
  AccountStatus,
  AuthErrorCode,
  IdentityGetSessionResponseSchema,
  type AuthContext,
} from '@platform/contracts';
import { resolveIdentityBaseUrl } from './identity-client.ts';
import { resolveIdentityTransportFetch } from './identity-mtls-fetch.ts';

export type CustomerAuthAction = 'mutate' | 'read_or_cancel';

export type ResolveAuthContextResult =
  | { ok: true; context: AuthContext }
  | { ok: false; response: Response };

export interface AuthContextOptions {
  identityBaseUrl?: string;
  trustedWebOrigins?: string[];
  trustedNativeSchemes?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_NATIVE_SCHEMES = ['cinora-customer://'];

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.includes('*'));
}

function resolveTrustedWebOrigins(request: Request, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) return explicit;
  const envOrigins = parseCsvList(
    process.env.WEB_ALLOWED_ORIGINS ?? process.env.IDENTITY_TRUSTED_WEB_ORIGINS
  )
    .map((candidate) => {
      try {
        return new URL(candidate).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);

  let reqOrigin = '';
  try {
    reqOrigin = new URL(request.url).origin;
  } catch {
    reqOrigin = '';
  }

  return Array.from(new Set([...envOrigins, ...(reqOrigin ? [reqOrigin] : [])]));
}

function resolveTrustedNativeSchemes(explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) return explicit;
  const envSchemes = parseCsvList(process.env.NATIVE_CLIENT_SCHEMES);
  return envSchemes.length > 0 ? envSchemes : DEFAULT_NATIVE_SCHEMES;
}

export function withPrivateNoStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store, private');
  response.headers.set('Pragma', 'no-cache');
  response.headers.set('Vary', 'Cookie, Origin');
  return response;
}

export function authBoundaryError(
  code: AuthErrorCode,
  message: string,
  status: number
): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        code,
        message,
      },
      timestamp: new Date().toISOString(),
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, private',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Cookie, Origin',
      },
    }
  );
}

function checkRequestOrigin(
  request: Request,
  isMutation: boolean,
  trustedWebOrigins: string[],
  trustedNativeSchemes: string[]
): boolean {
  const secFetchSite = (request.headers.get('sec-fetch-site') ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const originHeader = (request.headers.get('origin') ?? '').trim();
  const nativeOriginHeader = (request.headers.get('x-client-origin') ?? '').trim();

  if (originHeader) {
    return trustedWebOrigins.includes(originHeader);
  }

  if (nativeOriginHeader) {
    return trustedNativeSchemes.some((scheme) => nativeOriginHeader.startsWith(scheme));
  }

  // Mutating requests must present a verified Web Origin or allowed Native scheme
  if (isMutation) {
    return false;
  }

  return true;
}

/**
 * Resolves authoritative per-request AuthContext directly from Identity `/api/auth/get-session`
 * without caching user status, roles, or trusting client-supplied headers/emails.
 */
export async function resolveServerAuthContext(
  request: Request,
  action: CustomerAuthAction,
  options: AuthContextOptions = {}
): Promise<ResolveAuthContextResult> {
  const method = request.method.toUpperCase();
  const isMutation = method !== 'GET' && method !== 'HEAD';

  const trustedWebOrigins = resolveTrustedWebOrigins(request, options.trustedWebOrigins);
  const trustedNativeSchemes = resolveTrustedNativeSchemes(options.trustedNativeSchemes);
  if (!checkRequestOrigin(request, isMutation, trustedWebOrigins, trustedNativeSchemes)) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.FORBIDDEN,
        'Nguồn yêu cầu không hợp lệ cho thao tác tài khoản.',
        403
      ),
    };
  }

  const identityBaseUrl = resolveIdentityBaseUrl(options.identityBaseUrl);
  if (!identityBaseUrl) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Dịch vụ xác thực hiện chưa được cấu hình.',
        503
      ),
    };
  }

  const cookieHeader = (request.headers.get('cookie') ?? '').trim();
  if (!cookieHeader) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.UNAUTHENTICATED,
        'Vui lòng đăng nhập để thực hiện thao tác này.',
        401
      ),
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let upstreamRes: Response;
  try {
    const fetchImpl = resolveIdentityTransportFetch({ identityBaseUrl, fetchImpl: options.fetchImpl });
    const forwardHeaders = new Headers({ cookie: cookieHeader });
    const ua = request.headers.get('user-agent');
    if (ua) forwardHeaders.set('user-agent', ua);
    const internalKey = (process.env.WEB_BFF_INTERNAL_SERVICE_KEY ?? process.env.INTERNAL_SERVICE_KEY)?.trim();
    if (internalKey) {
      forwardHeaders.set('x-internal-service-key', internalKey);
      forwardHeaders.set('x-service-principal', 'web-bff');
    }

    upstreamRes = await fetchImpl(`${identityBaseUrl}/api/auth/get-session`, {
      method: 'GET',
      headers: forwardHeaders,
      cache: 'no-store',
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Không thể xác minh phiên đăng nhập với máy chủ Identity.',
        503
      ),
    };
  } finally {
    clearTimeout(timer);
  }

  if (!upstreamRes.ok) {
    if (upstreamRes.status >= 500) {
      return {
        ok: false,
        response: authBoundaryError(
          AuthErrorCode.AUTH_UNAVAILABLE,
          'Dịch vụ xác thực đang tạm thời gián đoạn.',
          503
        ),
      };
    }
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.UNAUTHENTICATED,
        'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
        401
      ),
    };
  }

  let rawJson: unknown;
  try {
    rawJson = await upstreamRes.json();
  } catch {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Phản hồi xác thực từ Identity không hợp lệ.',
        503
      ),
    };
  }

  const rawObj =
    rawJson !== null && typeof rawJson === 'object' && !Array.isArray(rawJson)
      ? (rawJson as Record<string, unknown>)
      : null;
  const candidateSnapshot = rawObj ? { user: rawObj.user, session: rawObj.session } : rawJson;

  const parsed = IdentityGetSessionResponseSchema.safeParse(candidateSnapshot);
  if (!parsed.success) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Cấu trúc phiên từ máy chủ xác thực không hợp lệ.',
        503
      ),
    };
  }

  const snapshot = parsed.data;
  if (!snapshot) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.UNAUTHENTICATED,
        'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
        401
      ),
    };
  }

  const { user, session } = snapshot;
  if (
    user.accountStatus === AccountStatus.LOCKED ||
    user.accountStatus === AccountStatus.DELETED
  ) {
    return {
      ok: false,
      response: authBoundaryError(
        AuthErrorCode.UNAUTHENTICATED,
        'Tài khoản không còn hiệu lực đăng nhập.',
        401
      ),
    };
  }

  if (action === 'mutate') {
    if (user.accountStatus === AccountStatus.PENDING_CLOSURE) {
      return {
        ok: false,
        response: authBoundaryError(
          AuthErrorCode.ACCOUNT_ACTION_RESTRICTED,
          'Tài khoản đang trong trạng thái chờ đóng nên không thể tạo giữ chỗ hoặc giao dịch mới.',
          403
        ),
      };
    }
    if (!user.emailVerified) {
      return {
        ok: false,
        response: authBoundaryError(
          AuthErrorCode.EMAIL_VERIFICATION_REQUIRED,
          'Vui lòng xác minh địa chỉ email trước khi giữ ghế hoặc thanh toán.',
          403
        ),
      };
    }
  }

  return {
    ok: true,
    context: {
      userId: user.id,
      sessionId: session.id,
      email: user.email,
      emailVerified: user.emailVerified,
      accountStatus: user.accountStatus,
    },
  };
}
