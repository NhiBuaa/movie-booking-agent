import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { normalizeCanonicalIpLiteral } from '@platform/contracts';
import type { IdentityRecoveryConfig } from '../../recovery-config.ts';

function parseIpv4Int(ipv4: string): number {
  const parts = ipv4.split('.').map((p) => Number.parseInt(p, 10));
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function expandIpv6BigInt(ip: string): bigint | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseGroup = (part: string) =>
    part === '' ? [] : part.split(':').map((h) => Number.parseInt(h, 16));
  const left = parseGroup(halves[0]!);
  const right = halves.length === 2 ? parseGroup(halves[1]!) : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array<number>(missing).fill(0), ...right];
  let acc = 0n;
  for (const w of full) {
    acc = (acc << 16n) | BigInt(w);
  }
  return acc;
}

export function isIpInCidrList(rawIp: string, cidrs: readonly string[]): boolean {
  const ip = normalizeCanonicalIpLiteral(rawIp.trim());
  if (!ip) return false;
  const isV4 = !ip.includes(':');

  for (const cidr of cidrs) {
    const [rawNet, rawPrefix] = cidr.split('/');
    if (!rawNet) continue;
    const net = normalizeCanonicalIpLiteral(rawNet.trim());
    if (!net) continue;
    const netIsV4 = !net.includes(':');
    if (netIsV4 !== isV4) continue;

    if (isV4) {
      const prefix = rawPrefix !== undefined ? Number.parseInt(rawPrefix, 10) : 32;
      if (Number.isNaN(prefix) || prefix < 0 || prefix > 32) continue;
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((parseIpv4Int(ip) & mask) === (parseIpv4Int(net) & mask)) return true;
    } else {
      const prefix = rawPrefix !== undefined ? Number.parseInt(rawPrefix, 10) : 128;
      if (Number.isNaN(prefix) || prefix < 0 || prefix > 128) continue;
      const ipBig = expandIpv6BigInt(ip);
      const netBig = expandIpv6BigInt(net);
      if (ipBig === null || netBig === null) continue;
      const shift = BigInt(128 - prefix);
      if ((ipBig >> shift) === (netBig >> shift)) return true;
    }
  }
  return false;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    // Compare equal-length dummy buffer to avoid timing leak on length mismatch
    crypto.timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function extractMtlsPrincipal(req: IncomingMessage, recoveryConfig: IdentityRecoveryConfig): string | null {
  const socket = req.socket as TLSSocket | undefined;
  if (socket && typeof socket.authorized === 'boolean' && socket.authorized && typeof socket.getPeerCertificate === 'function') {
    const cert = socket.getPeerCertificate();
    const cn = typeof cert?.subject?.CN === 'string' ? cert.subject.CN.trim() : '';
    if (cn) return cn;
  }
  // Controlled header fallback ONLY when mTLS is NOT required by deployment config (e.g., loopback HTTP integration harness)
  if (!recoveryConfig.requireMtls) {
    const hdr = req.headers['x-service-principal'];
    if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
  }
  return null;
}

export type GatewayAuthGuardResult =
  | {
      ok: true;
      callerPrincipal: string;
      originalClientIp: string;
      actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
    }
  | {
      ok: false;
      httpStatus: 400 | 401;
      code: 'UNAUTHORIZED_INTERNAL_CALL' | 'MALFORMED_FORWARDED_IP';
      message: string;
    };

export function authenticateRecoveryGatewayRequest(
  req: IncomingMessage,
  recoveryConfig: IdentityRecoveryConfig
): GatewayAuthGuardResult {
  const remoteIpRaw = req.socket?.remoteAddress ?? '';
  const allowedCidrs = [...recoveryConfig.internalNetworkCidrs, ...recoveryConfig.trustedMobileGatewayCidrs];
  if (!isIpInCidrList(remoteIpRaw, allowedCidrs)) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHORIZED_INTERNAL_CALL',
      message: 'Unauthorized gateway network peer.',
    };
  }

  const keyRaw = req.headers['x-internal-service-key'];
  const principalHdr = extractMtlsPrincipal(req, recoveryConfig);
  const suppliedKey = typeof keyRaw === 'string' ? keyRaw.trim() : '';

  const webKey = recoveryConfig.internalServiceKeys['web-bff'];
  const mobileKey = recoveryConfig.internalServiceKeys['mobile-gateway'];

  let callerPrincipal: string | null = null;
  let actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE' = 'CUSTOMER_WEB';

  if (webKey && suppliedKey && timingSafeStringEqual(suppliedKey, webKey)) {
    callerPrincipal = 'web-bff';
    actorSource = 'CUSTOMER_WEB';
  } else if (mobileKey && suppliedKey && timingSafeStringEqual(suppliedKey, mobileKey)) {
    callerPrincipal = 'mobile-gateway';
    actorSource = 'CUSTOMER_MOBILE';
  }

  if (!callerPrincipal || (recoveryConfig.requireMtls && !principalHdr)) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHORIZED_INTERNAL_CALL',
      message: 'Unauthorized internal service credentials.',
    };
  }
  if (principalHdr && principalHdr !== callerPrincipal) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHORIZED_INTERNAL_CALL',
      message: 'Mismatched internal service principal.',
    };
  }

  const forwardedRaw = req.headers['x-original-client-ip'];
  if (Array.isArray(forwardedRaw) || typeof forwardedRaw !== 'string') {
    return {
      ok: false,
      httpStatus: 400,
      code: 'MALFORMED_FORWARDED_IP',
      message: 'X-Original-Client-IP must be a single canonical IP literal.',
    };
  }
  const trimmed = forwardedRaw.trim();
  const canonicalIp = normalizeCanonicalIpLiteral(trimmed);
  if (!canonicalIp || canonicalIp !== trimmed) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'MALFORMED_FORWARDED_IP',
      message: 'Malformed forwarded client IP.',
    };
  }

  return {
    ok: true,
    callerPrincipal,
    originalClientIp: canonicalIp,
    actorSource,
  };
}

export type InternalVpcAuthResult =
  | { ok: true; servicePrincipal: string }
  | { ok: false; httpStatus: 401; code: 'UNAUTHORIZED_INTERNAL_CALL'; message: string };

/**
 * Enforces all 3 internal VPC boundaries (AND):
 * (i) mTLS/principal identity, (ii) scoped X-Internal-Service-Key, (iii) TCP peer in INTERNAL_NETWORK_CIDRS.
 */
export function authenticateInternalVpcCall(
  req: IncomingMessage,
  recoveryConfig: IdentityRecoveryConfig,
  allowedPrincipals: readonly string[]
): InternalVpcAuthResult {
  const remoteIpRaw = req.socket?.remoteAddress ?? '';
  if (!isIpInCidrList(remoteIpRaw, recoveryConfig.internalNetworkCidrs)) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHORIZED_INTERNAL_CALL',
      message: 'Peer IP outside internal VPC CIDRs.',
    };
  }

  const keyRaw = req.headers['x-internal-service-key'];
  const suppliedKey = typeof keyRaw === 'string' ? keyRaw.trim() : '';
  const mtlsPrincipal = extractMtlsPrincipal(req, recoveryConfig);

  for (const candidate of allowedPrincipals) {
    const expectedKey = recoveryConfig.internalServiceKeys[candidate];
    if (expectedKey && suppliedKey && timingSafeStringEqual(suppliedKey, expectedKey)) {
      if (recoveryConfig.requireMtls && mtlsPrincipal !== candidate) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHORIZED_INTERNAL_CALL',
          message: 'mTLS peer identity mismatch.',
        };
      }
      if (mtlsPrincipal && mtlsPrincipal !== candidate) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHORIZED_INTERNAL_CALL',
          message: 'Principal header mismatch.',
        };
      }
      return { ok: true, servicePrincipal: candidate };
    }
  }

  return {
    ok: false,
    httpStatus: 401,
    code: 'UNAUTHORIZED_INTERNAL_CALL',
    message: 'Invalid internal service key.',
  };
}
