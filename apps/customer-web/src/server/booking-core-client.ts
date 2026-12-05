import {
  BookingApiErrorSchema,
  BookingOperationTypeSchema,
  type BookingApiError,
  type BookingErrorCode,
} from '@platform/contracts';
import { resolveIdentityTransportFetch } from './identity-mtls-fetch.ts';
import { resolveIdentityBaseUrl, resolveStrictWebOrigins } from './identity-client.ts';
import { withPrivateNoStore } from './auth-context.ts';

const MAX_BOOKING_BFF_BODY_BYTES = 32 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface BookingCoreBffEnv {
  enabled: boolean;
  coreBaseUrl: string;
  internalServiceKey: string;
}

export function resolveBookingCoreBffEnv(
  env: Record<string, string | undefined> = process.env
): BookingCoreBffEnv | null {
  if (env.CINEMA_CORE_BOOKING_ENABLED !== 'true') {
    return null;
  }

  const rawCoreUrl = env.CINEMA_CORE_BASE_URL?.trim();
  const internalKey = (env.WEB_BFF_INTERNAL_SERVICE_KEY ?? env.INTERNAL_SERVICE_KEY ?? '').trim();
  if (!rawCoreUrl || internalKey.length < 24) {
    return null;
  }

  try {
    const parsed = new URL(rawCoreUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (
      env.NODE_ENV === 'production' &&
      (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    ) {
      return null;
    }
    return {
      enabled: true,
      coreBaseUrl: parsed.origin,
      internalServiceKey: internalKey,
    };
  } catch {
    return null;
  }
}

export function isBookingCoreFeatureEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return resolveBookingCoreBffEnv(env) !== null;
}

interface MatchedBookingRoute {
  corePath: string;
  requiresAuth: boolean;
  isMutation: boolean;
  isSse: boolean;
  privateNoStore: boolean;
}

export function matchAllowlistedBookingRoute(
  method: string,
  segments: readonly string[]
): MatchedBookingRoute | null {
  if (!Array.isArray(segments) || segments.length === 0 || segments.length > 4) {
    return null;
  }
  for (const seg of segments) {
    if (!SAFE_SEGMENT_RE.test(seg) || seg === '.' || seg === '..') {
      return null;
    }
  }

  const m = method.toUpperCase();
  if (m === 'GET') {
    if (segments.length === 3 && segments[0] === 'showtimes' && segments[2] === 'snapshot') {
      return {
        corePath: `/api/v1/booking/showtimes/${encodeURIComponent(segments[1]!)}/snapshot`,
        requiresAuth: false,
        isMutation: false,
        isSse: false,
        privateNoStore: false,
      };
    }
    if (segments.length === 3 && segments[0] === 'showtimes' && segments[2] === 'events') {
      return {
        corePath: `/api/v1/booking/showtimes/${encodeURIComponent(segments[1]!)}/events`,
        requiresAuth: false,
        isMutation: false,
        isSse: true,
        privateNoStore: false,
      };
    }
    if (segments.length === 2 && segments[0] === 'orders') {
      return {
        corePath: `/api/v1/booking/orders/${encodeURIComponent(segments[1]!)}`,
        requiresAuth: true,
        isMutation: false,
        isSse: false,
        privateNoStore: true,
      };
    }
    if (segments.length === 2 && segments[0] === 'me' && segments[1] === 'active-hold') {
      return {
        corePath: `/api/v1/booking/me/active-hold`,
        requiresAuth: true,
        isMutation: false,
        isSse: false,
        privateNoStore: true,
      };
    }
    if (segments.length === 3 && segments[0] === 'operations') {
      if (!BookingOperationTypeSchema.safeParse(segments[1]).success) {
        return null;
      }
      return {
        corePath: `/api/v1/booking/operations/${encodeURIComponent(segments[1]!)}/${encodeURIComponent(segments[2]!)}`,
        requiresAuth: true,
        isMutation: false,
        isSse: false,
        privateNoStore: true,
      };
    }
    return null;
  }

  if (m === 'POST') {
    if (segments.length === 3 && segments[0] === 'showtimes' && segments[2] === 'quotes') {
      return {
        corePath: `/api/v1/booking/showtimes/${encodeURIComponent(segments[1]!)}/quotes`,
        requiresAuth: true,
        isMutation: true,
        isSse: false,
        privateNoStore: true,
      };
    }
    if (segments.length === 1 && segments[0] === 'orders') {
      return {
        corePath: `/api/v1/booking/orders`,
        requiresAuth: true,
        isMutation: true,
        isSse: false,
        privateNoStore: true,
      };
    }
    if (
      segments.length === 3 &&
      segments[0] === 'orders' &&
      (segments[2] === 'quotes' || segments[2] === 'revision' || segments[2] === 'release')
    ) {
      return {
        corePath: `/api/v1/booking/orders/${encodeURIComponent(segments[1]!)}/${segments[2]!}`,
        requiresAuth: true,
        isMutation: true,
        isSse: false,
        privateNoStore: true,
      };
    }
    return null;
  }

  return null;
}

function bffBookingErrorResponse(
  code: BookingErrorCode,
  message: string,
  httpStatus: 400 | 401 | 403 | 404 | 409 | 410 | 503,
  privateNoStore = true
): Response {
  const payload: BookingApiError = {
    code,
    message,
    httpStatus,
    retryable: httpStatus === 503,
    nextAction: httpStatus === 401 ? 'SIGN_IN' : httpStatus === 503 ? 'RETRY_LATER' : 'NONE',
    operationRef: null,
    serverTime: new Date().toISOString(),
  };
  const resp = Response.json(payload, {
    status: httpStatus,
    headers: privateNoStore ? undefined : { 'Cache-Control': 'no-store' },
  });
  return privateNoStore ? withPrivateNoStore(resp) : resp;
}

async function mintCoreAssertionFromIdentity(params: {
  incomingCookie: string;
  internalServiceKey: string;
}): Promise<
  | { ok: true; assertionJwt: string }
  | { ok: false; response: Response }
> {
  const identityBaseUrl = resolveIdentityBaseUrl();
  if (!identityBaseUrl) {
    return {
      ok: false,
      response: bffBookingErrorResponse(
        'AUTH_VERIFICATION_DEGRADED',
        'Dịch vụ xác thực chưa được cấu hình.',
        503
      ),
    };
  }

  try {
    const fetchIdentity = resolveIdentityTransportFetch({ identityBaseUrl });
    const res = await fetchIdentity(`${identityBaseUrl}/api/v1/internal/auth/issue-core-assertion`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': params.internalServiceKey,
        'x-service-principal': 'web-bff',
        cookie: params.incomingCookie,
      },
      body: '{}',
      cache: 'no-store',
    });

    if (res.status === 401) {
      return {
        ok: false,
        response: bffBookingErrorResponse(
          'AUTH_REQUIRED',
          'Phiên đăng nhập không còn hiệu lực. Vui lòng đăng nhập lại.',
          401
        ),
      };
    }
    if (res.status === 403) {
      const body = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
      const mappedCode: BookingErrorCode =
        body?.code === 'EMAIL_VERIFICATION_REQUIRED'
          ? 'EMAIL_VERIFICATION_REQUIRED'
          : body?.code === 'ACCOUNT_ACTION_RESTRICTED' || body?.code === 'ACCOUNT_PENDING_CLOSURE'
            ? 'ACCOUNT_PENDING_CLOSURE'
            : 'RESOURCE_FORBIDDEN';
      return {
        ok: false,
        response: bffBookingErrorResponse(
          mappedCode,
          body?.message ?? 'Tài khoản không đủ điều kiện thực hiện thao tác.',
          403
        ),
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        response: bffBookingErrorResponse(
          'AUTH_VERIFICATION_DEGRADED',
          'Không thể xác thực phiên làm việc lúc này.',
          503
        ),
      };
    }

    const parsed = (await res.json()) as { assertionJwt?: unknown };
    if (typeof parsed?.assertionJwt !== 'string' || parsed.assertionJwt.length < 10) {
      return {
        ok: false,
        response: bffBookingErrorResponse(
          'AUTH_VERIFICATION_DEGRADED',
          'Phản hồi assertion nội bộ không hợp lệ.',
          503
        ),
      };
    }
    return { ok: true, assertionJwt: parsed.assertionJwt };
  } catch {
    return {
      ok: false,
      response: bffBookingErrorResponse(
        'AUTH_VERIFICATION_DEGRADED',
        'Mất kết nối tới dịch vụ xác thực.',
        503
      ),
    };
  }
}

function validateMutationOrigin(request: Request): boolean {
  const originHeader = request.headers.get('origin');
  if (!originHeader) return false;
  let normalizedOrigin = '';
  try {
    normalizedOrigin = new URL(originHeader).origin;
  } catch {
    return false;
  }
  const allowed = resolveStrictWebOrigins(request);
  return allowed.includes(normalizedOrigin);
}

/**
 * Proxies allowlisted B-01 Core requests over internal HTTP without exposing
 * internal service credentials or raw assertion JWTs to browser clients.
 */
export async function proxyBookingCoreBffRequest(
  request: Request,
  pathSegments: readonly string[]
): Promise<Response> {
  const route = matchAllowlistedBookingRoute(request.method, pathSegments);
  if (!route) {
    return bffBookingErrorResponse(
      'ORDER_NOT_FOUND',
      'Đường dẫn booking không được hỗ trợ hoặc không hợp lệ.',
      404
    );
  }

  const cfg = resolveBookingCoreBffEnv();
  if (!cfg) {
    return bffBookingErrorResponse(
      'BOOKING_TEMPORARILY_UNAVAILABLE',
      'Luồng đặt vé Core hiện đang đóng hoặc chưa cấu hình.',
      503,
      route.privateNoStore
    );
  }

  if (route.isMutation && !validateMutationOrigin(request)) {
    return bffBookingErrorResponse(
      'RESOURCE_FORBIDDEN',
      'Origin yêu cầu không khớp danh sách tin cậy.',
      403
    );
  }

  let assertionJwt: string | null = null;
  if (route.requiresAuth) {
    const incomingCookie = request.headers.get('cookie') ?? '';
    if (!incomingCookie.trim()) {
      return bffBookingErrorResponse(
        'AUTH_REQUIRED',
        'Vui lòng đăng nhập để thực hiện thao tác đặt vé.',
        401
      );
    }
    const minted = await mintCoreAssertionFromIdentity({
      incomingCookie,
      internalServiceKey: cfg.internalServiceKey,
    });
    if (!minted.ok) {
      return minted.response;
    }
    assertionJwt = minted.assertionJwt;
  }

  let bodyText: string | undefined;
  if (route.isMutation) {
    const rawBuf = new Uint8Array(await request.arrayBuffer());
    if (rawBuf.byteLength > MAX_BOOKING_BFF_BODY_BYTES) {
      return bffBookingErrorResponse(
        'INVALID_INPUT',
        'Kích thước yêu cầu vượt quá giới hạn 32 KiB.',
        400
      );
    }
    bodyText = new TextDecoder().decode(rawBuf);
    try {
      JSON.parse(bodyText || '{}');
    } catch {
      return bffBookingErrorResponse('INVALID_INPUT', 'Nội dung JSON yêu cầu không hợp lệ.', 400);
    }
  }

  const forwardHeaders = new Headers();
  if (assertionJwt) {
    forwardHeaders.set('authorization', `Bearer ${assertionJwt}`);
  }
  if (route.isMutation) {
    forwardHeaders.set('content-type', 'application/json');
  }
  if (route.isSse) {
    forwardHeaders.set('accept', 'text/event-stream');
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${cfg.coreBaseUrl}${route.corePath}${incomingUrl.search}`;

  try {
    const coreRes = await fetch(targetUrl, {
      method: request.method.toUpperCase(),
      headers: forwardHeaders,
      body: route.isMutation ? bodyText : undefined,
      cache: 'no-store',
    });

    if (route.isSse) {
      return new Response(coreRes.body, {
        status: coreRes.status,
        headers: {
          'Content-Type': coreRes.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
    }

    const rawText = await coreRes.text();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return bffBookingErrorResponse(
        'BOOKING_TEMPORARILY_UNAVAILABLE',
        'Phản hồi từ Cinema Core không phải JSON hợp lệ.',
        503,
        route.privateNoStore
      );
    }

    if (!coreRes.ok) {
      const apiErr = BookingApiErrorSchema.safeParse(parsedJson);
      if (!apiErr.success) {
        return bffBookingErrorResponse(
          'BOOKING_TEMPORARILY_UNAVAILABLE',
          'Cinema Core trả lỗi không theo chuẩn hợp đồng.',
          503,
          route.privateNoStore
        );
      }
      const errResp = Response.json(apiErr.data, {
        status: coreRes.status,
        headers: route.privateNoStore ? undefined : { 'Cache-Control': 'no-store' },
      });
      return route.privateNoStore ? withPrivateNoStore(errResp) : errResp;
    }

    const okResp = Response.json(parsedJson, {
      status: coreRes.status,
      headers: route.privateNoStore ? undefined : { 'Cache-Control': 'no-store' },
    });
    return route.privateNoStore ? withPrivateNoStore(okResp) : okResp;
  } catch {
    return bffBookingErrorResponse(
      'BOOKING_TEMPORARILY_UNAVAILABLE',
      'Không thể kết nối tới Cinema Core để xử lý yêu cầu.',
      503,
      route.privateNoStore
    );
  }
}
