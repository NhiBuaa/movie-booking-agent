import crypto from 'node:crypto';
import {
  buildEdgeProxySigningMessage,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
  normalizeCanonicalIpLiteral,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  validateEdgeProxyProofMetadata,
} from '@platform/contracts';
import { loadCustomerWebRecoveryEnv } from '../config/env.ts';

function readSingleOrMultiHeaderValues(headers: Headers, name: string): string[] {
  const raw = headers.get(name);
  if (raw === null || raw.length === 0) return [];
  if (raw.includes(',')) {
    // Reject HTTP/1.1 comma-joined duplicate or injected header values without discarding empty segments.
    return raw.split(',').map((v) => v.trim());
  }
  return [raw];
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
}

export type RecoveryBffEdgeProofInput =
  | Request
  | {
      headers: Headers;
      method: string;
      pathname: string;
    };

export type RecoveryBffEdgeVerificationResult =
  | {
      ok: true;
      canonicalClientIp: string;
      internalServiceKey: string;
      identityBaseUrl: string;
      requestId: string;
    }
  | {
      ok: false;
      status: 503;
      body: {
        success: false;
        code: 'SERVICE_UNAVAILABLE';
        message: string;
      };
    };

function resolveProofContext(input: RecoveryBffEdgeProofInput): {
  headers: Headers;
  method: string;
  pathname: string;
} | null {
  if ('url' in input) {
    let pathname = '';
    const maybeNextUrl = (input as { nextUrl?: { pathname?: unknown } }).nextUrl;
    if (maybeNextUrl && typeof maybeNextUrl.pathname === 'string') {
      pathname = maybeNextUrl.pathname;
    } else {
      try {
        pathname = new URL(input.url).pathname;
      } catch {
        return null;
      }
    }
    return {
      headers: input.headers,
      method: input.method,
      pathname,
    };
  }
  return input;
}

export function verifyRecoveryBffEdgeProof(
  input: RecoveryBffEdgeProofInput,
  env: Record<string, string | undefined> = process.env,
  nowUtcSeconds = Math.floor(Date.now() / 1000)
): RecoveryBffEdgeVerificationResult {
  const fail503 = (): RecoveryBffEdgeVerificationResult => ({
    ok: false,
    status: 503,
    body: {
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
    },
  });

  const ctx = resolveProofContext(input);
  if (!ctx) {
    return fail503();
  }

  let config;
  try {
    config = loadCustomerWebRecoveryEnv(env);
  } catch {
    return fail503();
  }

  if (!config.internalServiceKey || !config.edgeProxyHmacSecret) {
    return fail503();
  }

  const verifiedClientIpValues = readSingleOrMultiHeaderValues(
    ctx.headers,
    EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER
  );
  const timestampValues = readSingleOrMultiHeaderValues(ctx.headers, EDGE_PROXY_TIMESTAMP_HEADER);
  const signatureValues = readSingleOrMultiHeaderValues(ctx.headers, EDGE_PROXY_SIGNATURE_HEADER);

  const meta = validateEdgeProxyProofMetadata({
    verifiedClientIpValues,
    timestampValues,
    signatureValues,
    nowUtcSeconds,
  });
  if (!meta.ok) {
    return fail503();
  }

  const signingMessage = buildEdgeProxySigningMessage({
    timestampUtcSeconds: meta.timestampSec,
    canonicalIp: meta.verifiedClientIp,
    method: ctx.method,
    pathname: ctx.pathname,
  });
  if (!signingMessage) {
    return fail503();
  }

  const expectedSig = crypto
    .createHmac('sha256', config.edgeProxyHmacSecret)
    .update(signingMessage, 'utf8')
    .digest('hex');

  if (!timingSafeHexEqual(meta.signatureHex, expectedSig)) {
    return fail503();
  }

  const rawReqId = ctx.headers.get('x-request-id')?.trim();
  const requestId =
    rawReqId && /^[A-Za-z0-9_-]{8,64}$/.test(rawReqId)
      ? rawReqId
      : crypto.randomUUID();

  return {
    ok: true,
    canonicalClientIp: meta.verifiedClientIp,
    internalServiceKey: config.internalServiceKey,
    identityBaseUrl: config.identityBaseUrl,
    requestId,
  };
}

export type AuthBffClientForwardingResult =
  | {
      ok: true;
      mode: 'edge_verified' | 'direct_non_edge';
      clientIp: string | null;
      internalServiceKey?: string;
    }
  | {
      ok: false;
      status: 503;
      code: 'SERVICE_UNAVAILABLE';
      message: string;
    };

function hasAnyEdgeProofHeader(headers: Headers): boolean {
  return (
    headers.has(EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER) ||
    headers.has(EDGE_PROXY_TIMESTAMP_HEADER) ||
    headers.has(EDGE_PROXY_SIGNATURE_HEADER)
  );
}

function extractDirectNonEdgeClientIp(request: Request): string | null {
  const realIp = normalizeCanonicalIpLiteral(request.headers.get('x-real-ip') ?? '');
  if (realIp) return realIp;

  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const firstHop = (xff.split(',')[0] ?? '').trim();
    const canonical = normalizeCanonicalIpLiteral(firstHop);
    if (canonical) return canonical;
  }

  return null;
}

/**
 * Resolves the authoritative client IP and internal service key for A-01 / A-03 BFF routes.
 * - Whenever EDGE_SIGNER_REQUIRED is active (always in NODE_ENV=production) OR any signed Edge header
 *   is present, strictly enforces full HMAC Edge proof verification and fails closed 503 on error.
 * - Never falls back to spoofable X-Forwarded-For / X-Real-IP when Edge verification fails or is required.
 */
export function resolveAuthBffClientForwarding(
  request: Request,
  options: { internalServiceKey?: string; identityBaseUrl?: string } = {},
  env: Record<string, string | undefined> = process.env,
  nowUtcSeconds = Math.floor(Date.now() / 1000)
): AuthBffClientForwardingResult {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const rawRequired = env.EDGE_SIGNER_REQUIRED?.trim();
  if (nodeEnv === 'production' && (rawRequired === 'false' || rawRequired === '0')) {
    return {
      ok: false,
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
    };
  }
  const edgeSignerRequired =
    rawRequired !== undefined ? rawRequired === 'true' || rawRequired === '1' : nodeEnv === 'production';

  const effectiveKey = (
    options.internalServiceKey ??
    env.WEB_BFF_INTERNAL_SERVICE_KEY ??
    env.INTERNAL_SERVICE_KEY ??
    ''
  ).trim();

  if (edgeSignerRequired || hasAnyEdgeProofHeader(request.headers)) {
    const mergedEnv: Record<string, string | undefined> = {
      ...env,
      ...(effectiveKey ? { WEB_BFF_INTERNAL_SERVICE_KEY: effectiveKey } : {}),
      ...(options.identityBaseUrl ? { IDENTITY_INTERNAL_BASE_URL: options.identityBaseUrl } : {}),
    };
    const verified = verifyRecoveryBffEdgeProof(request, mergedEnv, nowUtcSeconds);
    if (!verified.ok) {
      return {
        ok: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
      };
    }
    return {
      ok: true,
      mode: 'edge_verified',
      clientIp: verified.canonicalClientIp,
      internalServiceKey: effectiveKey || verified.internalServiceKey,
    };
  }

  return {
    ok: true,
    mode: 'direct_non_edge',
    clientIp: extractDirectNonEdgeClientIp(request),
    ...(effectiveKey ? { internalServiceKey: effectiveKey } : {}),
  };
}
