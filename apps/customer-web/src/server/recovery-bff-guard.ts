import crypto from 'node:crypto';
import {
  EDGE_PROXY_CADDY_VERIFIED_IP_HEADER,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  validateEdgeProxyProofMetadata,
} from '@platform/contracts';
import { loadCustomerWebRecoveryEnv } from '../config/env.ts';

function readSingleOrMultiHeaderValues(headers: Headers, name: string): string[] {
  const raw = headers.get(name);
  if (raw === null) return [];
  // HTTP/1.1 duplicate headers are comma-joined by Headers API; split to reject multi-value injection
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
}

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

export function verifyRecoveryBffEdgeProof(
  headers: Headers,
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
    headers,
    EDGE_PROXY_CADDY_VERIFIED_IP_HEADER
  );
  const timestampValues = readSingleOrMultiHeaderValues(headers, 'x-edge-client-ip-ts');
  const signatureValues = readSingleOrMultiHeaderValues(headers, 'x-edge-client-ip-sig');

  const meta = validateEdgeProxyProofMetadata({
    verifiedClientIpValues,
    timestampValues,
    signatureValues,
    nowUtcSeconds,
  });
  if (!meta.ok) {
    return fail503();
  }

  const signingMessage = `edge-ip-v1:${meta.timestampSec}:${meta.verifiedClientIp}`;
  const expectedSig = crypto
    .createHmac('sha256', config.edgeProxyHmacSecret)
    .update(signingMessage, 'utf8')
    .digest('hex');

  if (!timingSafeHexEqual(meta.signatureHex.toLowerCase(), expectedSig)) {
    return fail503();
  }

  const rawReqId = headers.get('x-request-id')?.trim();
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
