import crypto from 'node:crypto';
import {
  buildEdgeProxySigningMessage,
  EDGE_PROXY_SIGNATURE_HEADER,
  EDGE_PROXY_TIMESTAMP_HEADER,
  EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER,
  normalizeCanonicalIpLiteral,
} from '@platform/contracts';

export function buildEdgeClientIpSigningMessage(params: {
  timestampUtcSeconds: number;
  canonicalIp: string;
  method: string;
  pathname: string;
}): string | null {
  return buildEdgeProxySigningMessage(params);
}

export function computeEdgeClientIpSignatureHex(params: {
  hmacSecret: string;
  timestampUtcSeconds: number;
  canonicalIp: string;
  method: string;
  pathname: string;
}): string | null {
  const signingMessage = buildEdgeProxySigningMessage({
    timestampUtcSeconds: params.timestampUtcSeconds,
    canonicalIp: params.canonicalIp,
    method: params.method,
    pathname: params.pathname,
  });
  if (!signingMessage) return null;
  return crypto
    .createHmac('sha256', params.hmacSecret)
    .update(signingMessage, 'utf8')
    .digest('hex');
}

export function signVerifiedClientIpHeaders(params: {
  rawClientIp: string;
  method: string;
  pathname: string;
  hmacSecret: string;
  nowUtcSeconds?: number;
}):
  | {
      ok: true;
      canonicalIp: string;
      headers: {
        'x-verified-client-ip': string;
        'x-edge-proxy-timestamp': string;
        'x-edge-proxy-signature': string;
      };
    }
  | {
      ok: false;
      status: 503;
      code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' | 'INVALID_REQUEST_TARGET_FOR_EDGE_SIGNER';
    } {
  const canonicalIp = normalizeCanonicalIpLiteral(params.rawClientIp.trim());
  if (!canonicalIp || params.hmacSecret.length < 32) {
    return { ok: false, status: 503, code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' };
  }
  const ts = params.nowUtcSeconds ?? Math.floor(Date.now() / 1000);
  const sig = computeEdgeClientIpSignatureHex({
    hmacSecret: params.hmacSecret,
    timestampUtcSeconds: ts,
    canonicalIp,
    method: params.method,
    pathname: params.pathname,
  });
  if (!sig) {
    return { ok: false, status: 503, code: 'INVALID_REQUEST_TARGET_FOR_EDGE_SIGNER' };
  }

  return {
    ok: true,
    canonicalIp,
    headers: {
      [EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER.toLowerCase() as 'x-verified-client-ip']: canonicalIp,
      [EDGE_PROXY_TIMESTAMP_HEADER.toLowerCase() as 'x-edge-proxy-timestamp']: String(ts),
      [EDGE_PROXY_SIGNATURE_HEADER.toLowerCase() as 'x-edge-proxy-signature']: sig,
    },
  };
}
