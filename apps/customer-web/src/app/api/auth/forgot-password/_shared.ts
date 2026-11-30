import { NextResponse, type NextRequest } from 'next/server';
import {
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  resolveRecoveryBffErrorDispatch,
  resolveRecoveryBffSuccessDispatch,
} from '@platform/contracts';
import { verifyRecoveryBffEdgeProof } from '@/server/recovery-bff-guard';
import { emitSafeBffDiagnostic } from '@/server/telemetry-sanitizer';

export function buildNoStoreBffHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    ...extra,
  };
}

export async function forwardRecoveryBffRequest(params: {
  request: NextRequest;
  identityPath: string;
  dispatchKind: 'accepted' | 'verifyOtp' | 'confirm';
  forwardCookieAndAuth?: boolean;
}): Promise<NextResponse> {
  const edge = verifyRecoveryBffEdgeProof(params.request.headers);
  if (!edge.ok) {
    emitSafeBffDiagnostic('error', `bff_edge_proof_rejected:${params.identityPath}`);
    return NextResponse.json(edge.body, {
      status: edge.status,
      headers: buildNoStoreBffHeaders(),
    });
  }

  let bodyText: string;
  try {
    bodyText = await params.request.text();
  } catch {
    return NextResponse.json(
      {
        success: false,
        code: 'INTERNAL_ERROR',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
      },
      { status: 500, headers: buildNoStoreBffHeaders() }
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

  let upstreamRes: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      upstreamRes = await fetch(`${edge.identityBaseUrl}${params.identityPath}`, {
        method: 'POST',
        signal: controller.signal,
        headers: upstreamHeaders,
        body: bodyText,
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
