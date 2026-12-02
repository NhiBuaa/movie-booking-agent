import crypto from 'node:crypto';
import net from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { AuthErrorCode, normalizeCanonicalIpLiteral } from '@platform/contracts';
import type { IdentityConfig } from './config.ts';
import type { IdentityRecoveryConfig } from './recovery-config.ts';

export interface SafeAuthLogEntry {
  ts: string;
  component: string;
  step: string;
  durationMs: number;
  code: string;
  outcome: 'ok' | 'rejected' | 'error';
}

export type AuthLogSink = (entry: SafeAuthLogEntry) => void;

const ALLOWED_LOG_KEYS = new Set<keyof SafeAuthLogEntry>([
  'ts',
  'component',
  'step',
  'durationMs',
  'code',
  'outcome',
]);

export function sanitizeAuthLogEntry(raw: Record<string, unknown>): SafeAuthLogEntry {
  const safeStep = typeof raw.step === 'string' ? raw.step.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 64) : 'unknown';
  const safeComponent =
    typeof raw.component === 'string' ? raw.component.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48) : 'identity';
  const safeCode =
    typeof raw.code === 'string' ? raw.code.replace(/[^A-Z0-9_]/gi, '_').slice(0, 48) : 'UNKNOWN';
  const duration =
    typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.round(raw.durationMs * 100) / 100
      : 0;
  const outcome =
    raw.outcome === 'ok' || raw.outcome === 'rejected' || raw.outcome === 'error' ? raw.outcome : 'error';

  const entry: SafeAuthLogEntry = {
    ts: typeof raw.ts === 'string' && !Number.isNaN(Date.parse(raw.ts)) ? raw.ts : new Date().toISOString(),
    component: safeComponent,
    step: safeStep,
    durationMs: duration,
    code: safeCode,
    outcome,
  };

  for (const key of Object.keys(entry)) {
    if (!ALLOWED_LOG_KEYS.has(key as keyof SafeAuthLogEntry)) {
      delete (entry as unknown as Record<string, unknown>)[key];
    }
  }
  return entry;
}

export function createRedactedLogger(sink: AuthLogSink = (entry) => console.info(JSON.stringify(entry))) {
  return {
    record(entry: Omit<SafeAuthLogEntry, 'ts'> & { ts?: string }) {
      sink(sanitizeAuthLogEntry(entry as Record<string, unknown>));
    },
    betterAuthLogger: {
      level: 'warn' as const,
      log(level: 'info' | 'warn' | 'error' | 'debug', _message: string) {
        if (level === 'debug') return;
        sink(
          sanitizeAuthLogEntry({
            component: 'better-auth',
            step: `library_${level}`,
            durationMs: 0,
            code: level === 'error' ? 'BETTER_AUTH_ERROR' : 'BETTER_AUTH_EVENT',
            outcome: level === 'error' ? 'error' : 'rejected',
          })
        );
      },
    },
  };
}

export type AllowedRouteId =
  | 'sign_in_identifier'
  | 'sign_in_email'
  | 'register_v1'
  | 'email_verification_request'
  | 'email_verification_send_auth'
  | 'email_verification_verify'
  | 'internal_claim_check_consume'
  | 'get_session'
  | 'session_touch'
  | 'logout_current'
  | 'pwd_recovery_request'
  | 'pwd_recovery_resend'
  | 'pwd_recovery_verify_otp'
  | 'pwd_recovery_confirm'
  | 'internal_claim_check_get'
  | 'internal_issue_core_assertion'
  | 'internal_authorize_core_action'
  | 'internal_revocations_watermark'
  | 'internal_revocations_since'
  | 'internal_revocations_ack'
  | 'health';

const ROUTE_ALLOWLIST: ReadonlyArray<{ method: string; path: string; id: AllowedRouteId }> = [
  { method: 'POST', path: '/api/auth/sign-in/identifier', id: 'sign_in_identifier' },
  { method: 'POST', path: '/api/auth/sign-in/email', id: 'sign_in_email' },
  { method: 'POST', path: '/api/v1/identity/register', id: 'register_v1' },
  { method: 'POST', path: '/api/v1/identity/email-verification/request', id: 'email_verification_request' },
  { method: 'POST', path: '/api/v1/identity/email-verification/send-authenticated', id: 'email_verification_send_auth' },
  { method: 'POST', path: '/api/v1/identity/email-verification/verify', id: 'email_verification_verify' },
  { method: 'POST', path: '/api/internal/claim-check/consume', id: 'internal_claim_check_consume' },
  { method: 'GET', path: '/api/auth/get-session', id: 'get_session' },
  { method: 'POST', path: '/api/auth/session/touch', id: 'session_touch' },
  { method: 'POST', path: '/api/auth/logout-current', id: 'logout_current' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/request', id: 'pwd_recovery_request' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/resend', id: 'pwd_recovery_resend' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/verify-otp', id: 'pwd_recovery_verify_otp' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/confirm', id: 'pwd_recovery_confirm' },
  { method: 'POST', path: '/api/v1/internal/auth/issue-core-assertion', id: 'internal_issue_core_assertion' },
  { method: 'POST', path: '/api/v1/internal/auth/authorize-core-action', id: 'internal_authorize_core_action' },
  { method: 'GET', path: '/api/v1/internal/revocations/watermark', id: 'internal_revocations_watermark' },
  { method: 'GET', path: '/api/v1/internal/revocations/since', id: 'internal_revocations_since' },
  { method: 'POST', path: '/api/v1/internal/revocations/ack', id: 'internal_revocations_ack' },
  { method: 'GET', path: '/health', id: 'health' },
];

const CLAIM_CHECK_ROUTE_PREFIX = '/api/v1/internal/claim-check/';

export function isServerToServerRoute(routeId: AllowedRouteId): boolean {
  return routeId.startsWith('pwd_recovery_') || routeId.startsWith('internal_');
}

export function matchAllowedRoute(method: string | undefined, pathname: string): AllowedRouteId | null {
  const upper = (method ?? '').toUpperCase();
  const found = ROUTE_ALLOWLIST.find((route) => route.method === upper && route.path === pathname);
  if (found) return found.id;
  if (upper === 'GET' && pathname.startsWith(CLAIM_CHECK_ROUTE_PREFIX)) {
    const claimId = pathname.slice(CLAIM_CHECK_ROUTE_PREFIX.length);
    if (claimId.length > 0 && !claimId.includes('/')) {
      return 'internal_claim_check_get';
    }
  }
  return null;
}

export function applyAuthSecurityHeaders(res: ServerResponse, allowedCorsOrigin?: string): void {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Cookie, Origin');

  if (allowedCorsOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedCorsOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-client-origin');
  }
}

export function writeAuthErrorResponse(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  applyAuthSecurityHeaders(res);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(
    JSON.stringify({
      code,
      message,
    })
  );
}

export function isTrustedWebOrigin(origin: string, config: IdentityConfig): boolean {
  return config.trustedWebOrigins.includes(origin);
}

export function isTrustedNativeOrigin(originHeader: string, config: IdentityConfig): boolean {
  const lower = originHeader.toLowerCase();
  return config.trustedNativeSchemes.some((scheme) => lower.startsWith(scheme));
}

export interface CsrfCheckResult {
  allowed: boolean;
  allowedCorsOrigin?: string;
  reason?: string;
}

export function checkOriginAndCsrf(
  req: IncomingMessage,
  routeId: AllowedRouteId | 'OPTIONS',
  config: IdentityConfig
): CsrfCheckResult {
  const originHeaderRaw = req.headers.origin;
  const originHeader = typeof originHeaderRaw === 'string' ? originHeaderRaw.trim() : '';
  const nativeOriginRaw = req.headers['x-client-origin'];
  const nativeOrigin = typeof nativeOriginRaw === 'string' ? nativeOriginRaw.trim() : '';
  const secFetchSiteRaw = req.headers['sec-fetch-site'];
  const secFetchSite = typeof secFetchSiteRaw === 'string' ? secFetchSiteRaw.trim().toLowerCase() : '';

  if (secFetchSite === 'cross-site') {
    return { allowed: false, reason: 'CROSS_SITE_FETCH_FORBIDDEN' };
  }

  if (routeId !== 'OPTIONS' && isServerToServerRoute(routeId)) {
    if (originHeader) {
      return { allowed: false, reason: 'UNTRUSTED_ORIGIN' };
    }
    if (
      routeId !== 'internal_claim_check_get' &&
      routeId !== 'internal_revocations_watermark' &&
      routeId !== 'internal_revocations_since' &&
      !hasSafeJsonContentType(req)
    ) {
      return { allowed: false, reason: 'UNSUPPORTED_MEDIA_TYPE' };
    }
    if (routeId === 'internal_claim_check_consume' && req.headers['x-claim-check-key'] === undefined) {
      return { allowed: false, reason: 'CSRF_ORIGIN_REQUIRED' };
    }
    return { allowed: true };
  }

  if (originHeader) {
    if (isTrustedWebOrigin(originHeader, config)) {
      if (routeId !== 'OPTIONS' && routeId !== 'get_session' && routeId !== 'health') {
        if (!hasSafeJsonContentType(req)) {
          return { allowed: false, reason: 'UNSUPPORTED_MEDIA_TYPE' };
        }
      }
      return { allowed: true, allowedCorsOrigin: originHeader };
    }
    if (isTrustedNativeOrigin(originHeader, config)) {
      if (routeId === 'OPTIONS') {
        return { allowed: false, reason: 'PREFLIGHT_ORIGIN_FORBIDDEN' };
      }
      if (routeId !== 'get_session' && routeId !== 'health' && !hasSafeJsonContentType(req)) {
        return { allowed: false, reason: 'UNSUPPORTED_MEDIA_TYPE' };
      }
      return { allowed: true };
    }
    return { allowed: false, reason: 'UNTRUSTED_ORIGIN' };
  }

  if (routeId === 'OPTIONS') {
    return { allowed: false, reason: 'PREFLIGHT_ORIGIN_REQUIRED' };
  }

  // Browser GET/health or trusted native custom fetch without browser Origin header
  if (routeId === 'get_session' || routeId === 'health') {
    return { allowed: true };
  }

  if (nativeOrigin && isTrustedNativeOrigin(nativeOrigin, config) && hasSafeJsonContentType(req)) {
    return { allowed: true };
  }

  if (
    (routeId === 'register_v1' ||
      routeId === 'email_verification_request' ||
      routeId === 'email_verification_send_auth' ||
      routeId === 'email_verification_verify') &&
    req.headers['x-internal-service-key'] !== undefined &&
    hasSafeJsonContentType(req)
  ) {
    return { allowed: true };
  }

  return { allowed: false, reason: 'CSRF_ORIGIN_REQUIRED' };
}

function hasSafeJsonContentType(req: IncomingMessage): boolean {
  const rawCt = req.headers['content-type'];
  if (!rawCt || typeof rawCt !== 'string') {
    // Allow empty-body POST without form encoding if Content-Length is 0
    const len = Number.parseInt(String(req.headers['content-length'] ?? '0'), 10);
    return len === 0;
  }
  const mediaType = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeded ${limitBytes} bytes limit.`);
    this.name = 'PayloadTooLargeError';
  }
}

export async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawContentLength = req.headers['content-length'];
  if (rawContentLength !== undefined) {
    const declared = Number.parseInt(String(rawContentLength), 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        req.destroy();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function extractClientIp(req: IncomingMessage, config: IdentityConfig): string {
  const peerIp = normalizeCanonicalIpLiteral(req.socket.remoteAddress ?? '') ?? 'unknown';
  if (config.trustProxy && isPeerInTrustedCidr(req.socket.remoteAddress)) {
    const xRealIp = req.headers['x-real-ip'];
    if (typeof xRealIp === 'string') {
      const candidate = normalizeCanonicalIpLiteral(xRealIp);
      if (candidate) {
        return candidate;
      }
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      const parts = xff
        .split(',')
        .map((p) => normalizeCanonicalIpLiteral(p.trim()))
        .filter((ip): ip is string => ip !== null);
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isPeerInTrustedCidr(parts[i])) {
          return parts[i]!;
        }
      }
      if (parts.length > 0) {
        return parts[parts.length - 1]!;
      }
    }
  }
  return peerIp;
}

export function isAuthorizedMtlsPeer(
  req: IncomingMessage,
  allowedPrincipals?: readonly string[]
): boolean {
  const socket = req.socket as TLSSocket | undefined;
  if (
    !socket ||
    typeof socket.authorized !== 'boolean' ||
    !socket.authorized ||
    typeof socket.getPeerCertificate !== 'function'
  ) {
    return false;
  }
  const cert = socket.getPeerCertificate();
  const cn = typeof cert?.subject?.CN === 'string' ? cert.subject.CN.trim() : '';
  if (!cn) return false;
  if (allowedPrincipals && allowedPrincipals.length > 0) {
    return allowedPrincipals.includes(cn);
  }
  return true;
}

const TRUSTED_FORWARDING_CIDRS = (() => {
  const list = new net.BlockList();
  list.addSubnet('127.0.0.1', 32, 'ipv4');
  list.addSubnet('::1', 128, 'ipv6');
  list.addSubnet('10.0.0.0', 8, 'ipv4');
  list.addSubnet('172.16.0.0', 12, 'ipv4');
  list.addSubnet('192.168.0.0', 16, 'ipv4');
  return list;
})();

function normalizeSocketIp(rawAddress: string | undefined): string {
  if (!rawAddress) return '';
  const trimmed = rawAddress.trim();
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4Candidate = trimmed.slice(7);
    if (net.isIPv4(v4Candidate)) return v4Candidate;
  }
  return trimmed;
}

export function isPeerInTrustedCidr(rawPeerIp: string | undefined): boolean {
  const normalized = normalizeSocketIp(rawPeerIp);
  const family = net.isIP(normalized);
  if (family === 4) return TRUSTED_FORWARDING_CIDRS.check(normalized, 'ipv4');
  if (family === 6) return TRUSTED_FORWARDING_CIDRS.check(normalized, 'ipv6');
  return false;
}

function constantTimeSecretEqual(candidate: string, expected: string): boolean {
  const digestA = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return candidate.length === expected.length && crypto.timingSafeEqual(digestA, digestB);
}

export function hasValidInternalBffCredential(request: Request, config: IdentityConfig): boolean {
  const expected = config.internalServiceKey;
  if (!expected) return false;
  const presented = request.headers.get('x-internal-service-key')?.trim() ?? '';
  if (!presented) return false;
  // Never accept the Claim Check credential as a BFF credential.
  if (config.claimCheckServiceKey && constantTimeSecretEqual(presented, config.claimCheckServiceKey)) {
    return false;
  }
  return constantTimeSecretEqual(presented, expected);
}

export function hasValidClaimCheckCredential(request: Request, config: IdentityConfig): boolean {
  const expected = config.claimCheckServiceKey;
  if (!expected) return false;
  const presented = request.headers.get('x-claim-check-key')?.trim() ?? '';
  if (!presented) return false;
  // Strictly isolated from BFF internal key (`#3`).
  if (config.internalServiceKey && constantTimeSecretEqual(presented, config.internalServiceKey)) {
    return false;
  }
  return constantTimeSecretEqual(presented, expected);
}

export type RegistrationIpResolution =
  | { ok: true; clientIp: string }
  | { ok: false; status: 400 | 401; code: 'UNAUTHORIZED_INTERNAL_CALL' | 'MALFORMED_FORWARDED_IP'; message: string };

export function resolveForwardedClientIp(
  req: IncomingMessage,
  config: IdentityConfig,
  env: NodeJS.ProcessEnv = process.env,
  recoveryConfig?: IdentityRecoveryConfig
): RegistrationIpResolution {
  if (config.nodeEnv === 'test' && env.ENABLE_TEST_IP_OVERRIDE === 'true') {
    const rawTestIp = req.headers['x-test-client-ip'];
    if (typeof rawTestIp === 'string' && rawTestIp.trim().length > 0 && !rawTestIp.includes(',')) {
      const canonicalTestIp = normalizeCanonicalIpLiteral(rawTestIp.trim());
      if (canonicalTestIp) {
        return { ok: true, clientIp: canonicalTestIp };
      }
    }
  }

  const rawForwardedIp = req.headers['x-original-client-ip'];
  const rawInternalKey = req.headers['x-internal-service-key'];
  const hasForwardingAttempt = rawForwardedIp !== undefined || rawInternalKey !== undefined;

  if (hasForwardingAttempt) {
    if (!isPeerInTrustedCidr(req.socket.remoteAddress)) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
        message: 'Khóa dịch vụ nội bộ không hợp lệ hoặc ngoài dải mạng tin cậy.',
      };
    }

    const acceptedKeys = [
      config.internalServiceKey,
      recoveryConfig?.internalServiceKeys['web-bff'],
      recoveryConfig?.internalServiceKeys['mobile-gateway'],
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

    const presentedKey = typeof rawInternalKey === 'string' ? rawInternalKey.trim() : '';
    const keyMatches =
      presentedKey.length > 0 &&
      (!config.claimCheckServiceKey || !constantTimeSecretEqual(presentedKey, config.claimCheckServiceKey)) &&
      acceptedKeys.some((expected) => constantTimeSecretEqual(presentedKey, expected));

    if (!keyMatches) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
        message: 'Khóa dịch vụ nội bộ không hợp lệ hoặc bị thiếu.',
      };
    }

    if (rawForwardedIp !== undefined) {
      if (Array.isArray(rawForwardedIp) || typeof rawForwardedIp !== 'string' || rawForwardedIp.includes(',')) {
        return {
          ok: false,
          status: 400,
          code: 'MALFORMED_FORWARDED_IP',
          message: 'Địa chỉ IP chuyển tiếp không đúng định dạng đơn trị IPv4 hoặc IPv6.',
        };
      }
      const trimmedIp = rawForwardedIp.trim();
      const canonicalIp = normalizeCanonicalIpLiteral(trimmedIp);
      if (!trimmedIp || !canonicalIp) {
        return {
          ok: false,
          status: 400,
          code: 'MALFORMED_FORWARDED_IP',
          message: 'Địa chỉ IP chuyển tiếp không đúng định dạng đơn trị IPv4 hoặc IPv6.',
        };
      }
      return { ok: true, clientIp: canonicalIp };
    }
  }

  return { ok: true, clientIp: extractClientIp(req, config) };
}

export const resolveRegistrationClientIp = resolveForwardedClientIp;

export function mapCsrfRejectionToStatus(reason: string | undefined): {
  status: number;
  code: string;
} {
  if (reason === 'UNSUPPORTED_MEDIA_TYPE') {
    return { status: 400, code: AuthErrorCode.BAD_REQUEST };
  }
  return { status: 403, code: AuthErrorCode.FORBIDDEN };
}
