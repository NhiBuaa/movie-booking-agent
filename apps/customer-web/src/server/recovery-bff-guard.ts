import crypto from 'node:crypto';
import {
  buildEdgeProxySigningMessage,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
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
