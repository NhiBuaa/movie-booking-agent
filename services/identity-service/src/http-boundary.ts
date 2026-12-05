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
  | 'verify_mfa'
  | 'register_v1'
  | 'email_verification_request'
  | 'email_verification_send_auth'
  | 'email_verification_verify'
  | 'get_session'
  | 'session_touch'
  | 'logout_current'
  | 'profile_get'
  | 'profile_patch'
  | 'profile_password'
  | 'profile_email_change_current'
  | 'profile_email_change_initiate'
  | 'profile_email_change_verify_otp'
  | 'profile_email_change_cancel'
  | 'profile_email_change_commit'
  | 'pwd_recovery_request'
  | 'pwd_recovery_resend'
  | 'pwd_recovery_verify_otp'
  | 'pwd_recovery_confirm'
  | 'internal_claim_check_get'
  | 'internal_claim_check_consume'
  | 'internal_claim_check_authorize_send'
  | 'internal_claim_check_release'
  | 'internal_claim_check_turn_outcome'
  | 'internal_issue_core_assertion'
  | 'internal_authorize_core_action'
  | 'internal_revocations_watermark'
  | 'internal_revocations_since'
  | 'internal_revocations_ack'
  | 'health';

const ROUTE_ALLOWLIST: ReadonlyArray<{ method: string; path: string; id: AllowedRouteId }> = [
  { method: 'POST', path: '/api/auth/sign-in/identifier', id: 'sign_in_identifier' },
  { method: 'POST', path: '/api/auth/sign-in/email', id: 'sign_in_email' },
  { method: 'POST', path: '/api/auth/verify-mfa', id: 'verify_mfa' },
  { method: 'POST', path: '/api/v1/identity/register', id: 'register_v1' },
  { method: 'POST', path: '/api/v1/identity/email-verification/request', id: 'email_verification_request' },
  { method: 'POST', path: '/api/v1/identity/email-verification/send-authenticated', id: 'email_verification_send_auth' },
  { method: 'POST', path: '/api/v1/identity/email-verification/verify', id: 'email_verification_verify' },
  { method: 'GET', path: '/api/auth/get-session', id: 'get_session' },
  { method: 'POST', path: '/api/auth/session/touch', id: 'session_touch' },
  { method: 'POST', path: '/api/auth/logout-current', id: 'logout_current' },
  { method: 'GET', path: '/api/v1/identity/profile', id: 'profile_get' },
  { method: 'PATCH', path: '/api/v1/identity/profile', id: 'profile_patch' },
  { method: 'POST', path: '/api/v1/identity/profile/password', id: 'profile_password' },
  { method: 'GET', path: '/api/v1/identity/profile/email-change/current', id: 'profile_email_change_current' },
  { method: 'POST', path: '/api/v1/identity/profile/email-change/initiate', id: 'profile_email_change_initiate' },
  { method: 'POST', path: '/api/v1/identity/profile/email-change/verify-otp', id: 'profile_email_change_verify_otp' },
  { method: 'POST', path: '/api/v1/identity/profile/email-change/cancel', id: 'profile_email_change_cancel' },
  { method: 'POST', path: '/api/v1/identity/profile/email-change/commit', id: 'profile_email_change_commit' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/request', id: 'pwd_recovery_request' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/resend', id: 'pwd_recovery_resend' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/verify-otp', id: 'pwd_recovery_verify_otp' },
  { method: 'POST', path: '/api/v1/identity/password-recovery/confirm', id: 'pwd_recovery_confirm' },
  { method: 'POST', path: '/api/internal/claim-check/consume', id: 'internal_claim_check_consume' },
  { method: 'POST', path: '/api/internal/claim-check/authorize-send', id: 'internal_claim_check_authorize_send' },
  { method: 'POST', path: '/api/internal/claim-check/release', id: 'internal_claim_check_release' },
  { method: 'POST', path: '/api/internal/claim-check/turn-outcome', id: 'internal_claim_check_turn_outcome' },
  { method: 'POST', path: '/api/v1/internal/auth/issue-core-assertion', id: 'internal_issue_core_assertion' },
  { method: 'POST', path: '/api/v1/internal/auth/authorize-core-action', id: 'internal_authorize_core_action' },
  { method: 'GET', path: '/api/v1/internal/revocations/watermark', id: 'internal_revocations_watermark' },
  { method: 'GET', path: '/api/v1/internal/revocations/since', id: 'internal_revocations_since' },
  { method: 'POST', path: '/api/v1/internal/revocations/ack', id: 'internal_revocations_ack' },
  { method: 'GET', path: '/health', id: 'health' },
];

const SAFE_GET_ROUTES = new Set<AllowedRouteId>([
  'get_session',
  'health',
  'profile_get',
  'profile_email_change_current',
  'internal_claim_check_get',
  'internal_revocations_watermark',
  'internal_revocations_since',
]);

const CLAIM_CHECK_ROUTE_PREFIX = '/api/v1/internal/claim-check/';

const CLAIM_CHECK_ROUTES = new Set<AllowedRouteId>([
  'internal_claim_check_consume',
  'internal_claim_check_authorize_send',
  'internal_claim_check_release',
  'internal_claim_check_turn_outcome',
]);

const REVOCATION_INTERNAL_ROUTES = new Set<AllowedRouteId>([
  'internal_revocations_watermark',
  'internal_revocations_since',
  'internal_revocations_ack',
]);

const A04_LARGE_BODY_ROUTES = new Set<AllowedRouteId>([
  'profile_patch',
  'profile_password',
  'profile_email_change_initiate',
  'profile_email_change_verify_otp',
  'profile_email_change_cancel',
  'profile_email_change_commit',
  'internal_claim_check_consume',
  'internal_claim_check_authorize_send',
  'internal_claim_check_release',
  'internal_claim_check_turn_outcome',
]);

export function isInternalRoute(routeId: AllowedRouteId): boolean {
  return CLAIM_CHECK_ROUTES.has(routeId) || REVOCATION_INTERNAL_ROUTES.has(routeId);
}

export function isClaimCheckRoute(routeId: AllowedRouteId): boolean {
  return CLAIM_CHECK_ROUTES.has(routeId);
}

export function isRevocationInternalRoute(routeId: AllowedRouteId): boolean {
  return REVOCATION_INTERNAL_ROUTES.has(routeId);
}

export function isServerToServerRoute(routeId: AllowedRouteId): boolean {
  return routeId.startsWith('pwd_recovery_') || routeId.startsWith('internal_');
}

export function getBodyLimitForRoute(routeId: AllowedRouteId, config: IdentityConfig): number {
  return A04_LARGE_BODY_ROUTES.has(routeId) ? config.a04MaxMutationBodyBytes : config.a03MaxLoginBodyBytes;
}

export function areQueryParamsAllowedForRoute(routeId: AllowedRouteId, searchParams: URLSearchParams): boolean {
  const keys = Array.from(searchParams.keys());
  if (keys.length === 0) {
    return true;
  }
  if (routeId === 'internal_revocations_since') {
    if (new Set(keys).size !== keys.length) {
      return false;
    }
    return keys.every((key) => key === 'afterSeq' || key === 'limit');
  }
  return false;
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
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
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
      if (routeId !== 'OPTIONS' && !SAFE_GET_ROUTES.has(routeId)) {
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
      if (!SAFE_GET_ROUTES.has(routeId) && !hasSafeJsonContentType(req)) {
        return { allowed: false, reason: 'UNSUPPORTED_MEDIA_TYPE' };
      }
      return { allowed: true };
    }
    return { allowed: false, reason: 'UNTRUSTED_ORIGIN' };
  }

  if (routeId === 'OPTIONS') {
    return { allowed: false, reason: 'PREFLIGHT_ORIGIN_FORBIDDEN' };
  }

  // Browser GET/health or trusted native custom fetch without browser Origin header
  if (SAFE_GET_ROUTES.has(routeId)) {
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

function constantTimeSecretEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseIpv4Int(rawIp: string): number | null {
  const parts = rawIp.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const oct = Number(part);
    if (oct < 0 || oct > 255) return null;
    value = (value << 8) | oct;
  }
  return value >>> 0;
}

function normalizeClientIpForCidr(rawIp: string): string {
  const trimmed = rawIp.trim();
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

export function isIpAllowedByCidrs(rawIp: string, cidrs: readonly string[]): boolean {
  const ip = normalizeClientIpForCidr(rawIp);
  const ipV4 = parseIpv4Int(ip);

  for (const cidr of cidrs) {
    const [netStr, prefixStr] = cidr.split('/');
    if (!netStr || !prefixStr) continue;
    const prefix = Number.parseInt(prefixStr, 10);
    const netV4 = parseIpv4Int(netStr);

    if (ipV4 !== null && netV4 !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      if ((ipV4 & mask) === (netV4 & mask)) {
        return true;
      }
      continue;
    }

    if (ip === '::1' && (cidr === '::1/128' || netStr === '127.0.0.1' || netStr === '127.0.0.0')) {
      return true;
    }
  }
  return false;
}

export interface InternalAuthResult {
  readonly allowed: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly servicePrincipal?: string;
}

export function checkInternalServiceAuth(
  req: IncomingMessage,
  clientIp: string,
  routeId: AllowedRouteId,
  config: IdentityConfig,
  recoveryConfig?: IdentityRecoveryConfig
): InternalAuthResult {
  if (!isIpAllowedByCidrs(clientIp, config.internalNetworkCidrs)) {
    return { allowed: false, status: 403, code: 'FORBIDDEN' };
  }
  if (req.headers.origin) {
    return { allowed: false, status: 403, code: 'FORBIDDEN' };
  }

  const serviceIdRaw = req.headers['x-service-id'];
  const serviceId = typeof serviceIdRaw === 'string' ? serviceIdRaw.trim() : '';

  if (isClaimCheckRoute(routeId)) {
    const claimKeyRaw = req.headers['x-claim-check-key'];
    const claimKey = typeof claimKeyRaw === 'string' ? claimKeyRaw : '';
    const hasBffHeaderInstead =
      !claimKey &&
      typeof req.headers['x-internal-service-key'] === 'string' &&
      req.headers['x-internal-service-key'].trim().length > 0;
    const matchesWrongPurposeRecoveryKey = Boolean(
      claimKey &&
        recoveryConfig &&
        (!config.internalServiceKey || !constantTimeSecretEqual(claimKey, config.internalServiceKey)) &&
        Object.values(recoveryConfig.internalServiceKeys).some((candidate) =>
          constantTimeSecretEqual(claimKey, candidate)
        )
    );
    if (hasBffHeaderInstead || matchesWrongPurposeRecoveryKey) {
      return { allowed: false, status: 403, code: 'UNAUTHORIZED_CLAIM_CHECK_CALLER' };
    }
    const validKey =
      Boolean(claimKey) &&
      (constantTimeSecretEqual(claimKey, config.claimCheckInternalKey) ||
        (config.claimCheckServiceKey ? constantTimeSecretEqual(claimKey, config.claimCheckServiceKey) : false)) &&
      (!config.internalServiceKey || !constantTimeSecretEqual(claimKey, config.internalServiceKey));
    if (!validKey) {
      return { allowed: false, status: 401, code: 'UNAUTHORIZED_INTERNAL_CALLER' };
    }
    if (serviceId !== 'notification-service') {
      return { allowed: false, status: 403, code: 'UNAUTHORIZED_SERVICE_PRINCIPAL' };
    }
    return { allowed: true, servicePrincipal: serviceId };
  }

  if (isRevocationInternalRoute(routeId)) {
    const internalKeyRaw = req.headers['x-internal-service-key'];
    const internalKey = typeof internalKeyRaw === 'string' ? internalKeyRaw.trim() : '';
    const principalHeaderRaw = req.headers['x-service-principal'];
    const principalHeader = typeof principalHeaderRaw === 'string' ? principalHeaderRaw.trim() : '';
    const effectivePrincipal = serviceId || principalHeader;

    const matchesSingleKey =
      Boolean(internalKey) &&
      Boolean(config.internalServiceKey) &&
      constantTimeSecretEqual(internalKey, config.internalServiceKey);

    if (matchesSingleKey) {
      if (!effectivePrincipal) {
        return {
          allowed: false,
          status: 403,
          code: 'UNAUTHORIZED_CONSUMER',
        };
      }
      return { allowed: true, servicePrincipal: effectivePrincipal };
    }

    if (internalKey && recoveryConfig) {
      const matchedEntry = Object.entries(recoveryConfig.internalServiceKeys).find(([, expected]) =>
        constantTimeSecretEqual(internalKey, expected)
      );
      if (matchedEntry) {
        const [keyPrincipal] = matchedEntry;
        if (config.requireMtls) {
          if (!isAuthorizedMtlsPeer(req, [keyPrincipal])) {
            return {
              allowed: false,
              status: 403,
              code: 'UNAUTHORIZED_CONSUMER',
            };
          }
          return { allowed: true, servicePrincipal: keyPrincipal };
        }
        if (effectivePrincipal && effectivePrincipal === keyPrincipal) {
          return { allowed: true, servicePrincipal: keyPrincipal };
        }
      }
    }

    return {
      allowed: false,
      status: 403,
      code: 'UNAUTHORIZED_CONSUMER',
    };
  }

  return { allowed: false, status: 403, code: 'FORBIDDEN' };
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


export function hasValidInternalBffCredential(request: Request, config: IdentityConfig): boolean {
  const expected = config.internalServiceKey;
  if (!expected) return false;
  const presented = request.headers.get('x-internal-service-key')?.trim() ?? '';
  if (!presented) return false;
  // Never accept Claim Check credentials as a BFF credential.
  if (
    constantTimeSecretEqual(presented, config.claimCheckInternalKey) ||
    (config.claimCheckServiceKey && constantTimeSecretEqual(presented, config.claimCheckServiceKey))
  ) {
    return false;
  }
  return constantTimeSecretEqual(presented, expected);
}

export function hasValidClaimCheckCredential(request: Request, config: IdentityConfig): boolean {
  const expectedKeys = [config.claimCheckServiceKey, config.claimCheckInternalKey].filter(
    (value): value is string => Boolean(value && value.length > 0)
  );
  if (expectedKeys.length === 0) return false;
  const presented = request.headers.get('x-claim-check-key')?.trim() ?? '';
  if (!presented) return false;
  // Strictly isolated from BFF internal key (`#3`).
  if (config.internalServiceKey && constantTimeSecretEqual(presented, config.internalServiceKey)) {
    return false;
  }
  return expectedKeys.some((expected) => constantTimeSecretEqual(presented, expected));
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
