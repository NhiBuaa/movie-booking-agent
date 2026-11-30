import crypto from 'node:crypto';
import {
  EDGE_PROXY_CADDY_VERIFIED_IP_HEADER,
  normalizeCanonicalIpLiteral,
} from '@platform/contracts';

export const EDGE_CLIENT_IP_TIMESTAMP_HEADER = 'x-edge-client-ip-ts' as const;
export const EDGE_CLIENT_IP_SIGNATURE_HEADER = 'x-edge-client-ip-sig' as const;

export function buildEdgeClientIpSigningMessage(timestampUtcSeconds: number, canonicalIp: string): string {
  return `edge-ip-v1:${timestampUtcSeconds}:${canonicalIp}`;
}

export function computeEdgeClientIpSignatureHex(params: {
  hmacSecret: string;
  timestampUtcSeconds: number;
  canonicalIp: string;
}): string {
  return crypto
    .createHmac('sha256', params.hmacSecret)
    .update(buildEdgeClientIpSigningMessage(params.timestampUtcSeconds, params.canonicalIp), 'utf8')
    .digest('hex');
}

export function signVerifiedClientIpHeaders(params: {
  rawClientIp: string;
  hmacSecret: string;
  nowUtcSeconds?: number;
}):
  | {
      ok: true;
      canonicalIp: string;
      headers: {
        'x-caddy-verified-client-ip': string;
        'x-edge-client-ip-ts': string;
        'x-edge-client-ip-sig': string;
      };
    }
  | { ok: false; status: 503; code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' } {
  const canonicalIp = normalizeCanonicalIpLiteral(params.rawClientIp.trim());
  if (!canonicalIp || params.hmacSecret.length < 32) {
    return { ok: false, status: 503, code: 'INVALID_CLIENT_IP_FOR_EDGE_SIGNER' };
  }
  const ts = params.nowUtcSeconds ?? Math.floor(Date.now() / 1000);
  const sig = computeEdgeClientIpSignatureHex({
    hmacSecret: params.hmacSecret,
    timestampUtcSeconds: ts,
    canonicalIp,
  });

  return {
    ok: true,
    canonicalIp,
    headers: {
      [EDGE_PROXY_CADDY_VERIFIED_IP_HEADER.toLowerCase() as 'x-caddy-verified-client-ip']: canonicalIp,
      [EDGE_CLIENT_IP_TIMESTAMP_HEADER]: String(ts),
      [EDGE_CLIENT_IP_SIGNATURE_HEADER]: sig,
    },
  };
}
