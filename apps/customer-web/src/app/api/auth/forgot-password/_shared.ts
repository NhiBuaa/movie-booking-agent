import { NextResponse, type NextRequest } from 'next/server';
import {
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  resolveRecoveryBffErrorDispatch,
  resolveRecoveryBffSuccessDispatch,
} from '@platform/contracts';
import {
  AUTH_BODY_CAP_BYTES,
  checkWebCsrf,
  resolveStrictWebOrigins,
} from '../../../../server/identity-client.ts';
import {
  resolveIdentityTransportFetch,
  type IdentityClientTlsCredentials,
} from '../../../../server/identity-mtls-fetch.ts';
import { verifyRecoveryBffEdgeProof } from '../../../../server/recovery-bff-guard.ts';
import { emitSafeBffDiagnostic } from '../../../../server/telemetry-sanitizer.ts';

const ALLOWED_FETCH_METADATA_SITES = new Set(['same-origin', 'same-site', 'none']);

export function buildNoStoreBffHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin, Sec-Fetch-Site',
    ...extra,
  };
}

function hasStrictJsonMediaType(headers: Headers): boolean {
  const raw = headers.get('content-type');
  if (!raw || raw.includes(',')) return false;
  const mediaType = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

function isAllowedFetchMetadataSite(headers: Headers): boolean {
  const raw = headers.get('sec-fetch-site');
  if (raw === null) return true;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized.includes(',')) return false;
  return ALLOWED_FETCH_METADATA_SITES.has(normalized);
}

function malformedJsonErrorForKind(dispatchKind: 'accepted' | 'verifyOtp' | 'confirm'): {
  code: string;
  message: string;
} {
  if (dispatchKind === 'verifyOtp') {
    return {
      code: 'INVALID_OTP_FORMAT',
      message: PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_OTP_FORMAT,
    };
  }
  if (dispatchKind === 'confirm') {
    return {
      code: 'INVALID_OR_EXPIRED_RESET_GRANT',
      message: PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_OR_EXPIRED_RESET_GRANT,
    };
  }
  return {
    code: 'INVALID_EMAIL_FORMAT',
    message: PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_EMAIL_FORMAT,
  };
}

export async function forwardRecoveryBffRequest(params: {
  request: NextRequest | Request;
  identityPath: string;
  dispatchKind: 'accepted' | 'verifyOtp' | 'confirm';
  forwardCookieAndAuth?: boolean;
  env?: Record<string, string | undefined>;
  trustedWebOrigins?: string[];
  fetchImpl?: typeof fetch;
  tls?: IdentityClientTlsCredentials;
}): Promise<NextResponse> {
  const runtimeEnv = params.env ?? process.env;

  const edge = verifyRecoveryBffEdgeProof(params.request, runtimeEnv);
  if (!edge.ok) {
    emitSafeBffDiagnostic('error', `bff_edge_proof_rejected:${params.identityPath}`);
    return NextResponse.json(edge.body, {
      status: edge.status,
      headers: buildNoStoreBffHeaders(),
    });
  }

  if (params.request.method.toUpperCase() !== 'POST') {
    return NextResponse.json(
      {
        success: false,
        code: 'METHOD_NOT_ALLOWED',
        message: 'Phương thức HTTP không được hỗ trợ.',
      },
      { status: 405, headers: buildNoStoreBffHeaders() }
    );
  }

  let requestUrl: URL;
  try {
    requestUrl = new URL(params.request.url);
  } catch {
    return NextResponse.json(
      {
        success: false,
        code: 'BAD_REQUEST',
        message: 'Địa chỉ yêu cầu không hợp lệ.',
      },
      { status: 400, headers: buildNoStoreBffHeaders() }
    );
  }
  if (Array.from(requestUrl.searchParams.keys()).length > 0) {
    return NextResponse.json(
      {
        success: false,
        code: 'BAD_REQUEST',
        message: 'Không chấp nhận tham số truy vấn trên điểm cuối khôi phục mật khẩu.',
      },
      { status: 400, headers: buildNoStoreBffHeaders() }
    );
  }

  const trustedOrigins = resolveStrictWebOrigins(
    params.request,
    runtimeEnv,
    params.trustedWebOrigins
  );
  const originHeader = (params.request.headers.get('origin') ?? '').trim();
  const fetchSiteAllowed = isAllowedFetchMetadataSite(params.request.headers);
  if (!fetchSiteAllowed || !originHeader || !trustedOrigins.includes(originHeader)) {
    emitSafeBffDiagnostic('error', `bff_csrf_rejected:${params.identityPath}`);
    return NextResponse.json(
      {
        success: false,
        code: 'FORBIDDEN',
        message: 'Nguồn yêu cầu không hợp lệ hoặc bị chặn bởi chính sách bảo mật trình duyệt.',
      },
      { status: 403, headers: buildNoStoreBffHeaders() }
    );
  }

  if (!hasStrictJsonMediaType(params.request.headers)) {
    emitSafeBffDiagnostic('error', `bff_content_type_rejected:${params.identityPath}`);
    return NextResponse.json(
      {
        success: false,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Chỉ chấp nhận yêu cầu với Content-Type là application/json.',
      },
      { status: 415, headers: buildNoStoreBffHeaders() }
    );
  }

  const csrf = checkWebCsrf(params.request, trustedOrigins);
  if (!csrf.ok) {
    emitSafeBffDiagnostic('error', `bff_csrf_rejected:${params.identityPath}`);
    return NextResponse.json(
      {
        success: false,
        code: 'FORBIDDEN',
        message: 'Nguồn yêu cầu không hợp lệ hoặc bị chặn bởi chính sách bảo mật trình duyệt.',
      },
      { status: 403, headers: buildNoStoreBffHeaders() }
    );
  }

  const declaredLength = Number.parseInt(params.request.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(declaredLength) && declaredLength > AUTH_BODY_CAP_BYTES) {
    return NextResponse.json(
      {
        success: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Kích thước dữ liệu vượt quá giới hạn 16 KiB.',
      },
      { status: 413, headers: buildNoStoreBffHeaders() }
    );
  }

  let parsedBody: unknown;
  let canonicalJsonBody: string;
  try {
    const buf = new Uint8Array(await params.request.arrayBuffer());
    if (buf.byteLength > AUTH_BODY_CAP_BYTES) {
      return NextResponse.json(
        {
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Kích thước dữ liệu vượt quá giới hạn 16 KiB.',
        },
        { status: 413, headers: buildNoStoreBffHeaders() }
      );
    }
    const bodyText = new TextDecoder().decode(buf);
    parsedBody = JSON.parse(bodyText);
    canonicalJsonBody = JSON.stringify(parsedBody);
  } catch {
    const errPayload = malformedJsonErrorForKind(params.dispatchKind);
    return NextResponse.json(
      {
        success: false,
        code: errPayload.code,
        message: errPayload.message,
      },
      { status: 400, headers: buildNoStoreBffHeaders() }
    );
  }

  const upstreamHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'x-internal-service-key': edge.internalServiceKey,
    'x-service-principal': 'web-bff',
    'x-original-client-ip': edge.canonicalClientIp,
    'x-request-id': edge.requestId,
  };

  if (params.forwardCookieAndAuth) {
    const cookieHdr = params.request.headers.get('cookie');
    if (cookieHdr) upstreamHeaders.cookie = cookieHdr;
    const authHdr = params.request.headers.get('authorization');
    if (authHdr) upstreamHeaders.authorization = authHdr;
  }

  let fetchImpl: typeof fetch;
  try {
    fetchImpl = resolveIdentityTransportFetch({
      identityBaseUrl: edge.identityBaseUrl,
      fetchImpl: params.fetchImpl,
      tls: params.tls,
      env: runtimeEnv,
    });
  } catch (err) {
    emitSafeBffDiagnostic('error', `bff_mtls_transport_invalid:${params.identityPath}`, {
      error: err instanceof Error ? err.message : 'mtls_config_error',
    });
    return NextResponse.json(
      {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
      },
      { status: 503, headers: buildNoStoreBffHeaders() }
    );
  }

  let upstreamRes: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      upstreamRes = await fetchImpl(`${edge.identityBaseUrl}${params.identityPath}`, {
        method: 'POST',
        signal: controller.signal,
        headers: upstreamHeaders,
        body: canonicalJsonBody,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    emitSafeBffDiagnostic('error', `bff_upstream_unreachable:${params.identityPath}`, {
      error: err instanceof Error ? err.message : 'network_error',
    });
    return NextResponse.json(
      {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
      },
      { status: 503, headers: buildNoStoreBffHeaders() }
    );
  }

  const rawJson = await upstreamRes.json().catch(() => null);

  if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
    const successRes = resolveRecoveryBffSuccessDispatch(
      params.dispatchKind,
      upstreamRes.status,
      rawJson
    );
    if (successRes.internalLoggedAsError) {
      emitSafeBffDiagnostic('error', `bff_upstream_success_contract_mismatch:${params.identityPath}`, {
        status: upstreamRes.status,
      });
    }
    return NextResponse.json(successRes.clientPayload, {
      status: successRes.clientStatus,
      headers: buildNoStoreBffHeaders(),
    });
  }

  const errRes = resolveRecoveryBffErrorDispatch(upstreamRes.status, rawJson, {
    retryAfter: upstreamRes.headers.get('retry-after') ?? undefined,
  });
  if (errRes.internalLoggedAsError) {
    emitSafeBffDiagnostic('error', `bff_upstream_error:${params.identityPath}`, {
      upstreamStatus: upstreamRes.status,
      mappedCode: errRes.clientPayload.code,
    });
  }

  const extraHeaders = errRes.retryAfterHeader
    ? { 'Retry-After': errRes.retryAfterHeader }
    : undefined;

  return NextResponse.json(errRes.clientPayload, {
    status: errRes.clientStatus,
    headers: buildNoStoreBffHeaders(extraHeaders),
  });
}
