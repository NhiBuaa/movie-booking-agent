import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  IdentityGetSessionResponseSchema,
  type ApiErrorResponse,
  type ApiResponse,
  type DiscoveryIssueCode,
  type PersonalizationScopeType,
} from '@platform/contracts';
import {
  buildSecurityHeaders,
  checkWebCsrf,
  resolveIdentityBaseUrl,
  resolveTrustedOrigins,
} from './identity-client.ts';
import { emitEdgeDiscoveryDiagnostic } from './discovery-diagnostics.ts';
import { resolveIdentityTransportFetch } from './identity-mtls-fetch.ts';

export const GUEST_LEASE_COOKIE_NAME = 'd01_guest_lease';
export const DISCOVERY_BODY_CAP_BYTES = 32 * 1024;
export const DEFAULT_OWNER_TIMEOUT_MS = 3_500;
const DEFAULT_DEV_LEASE_SECRET =
  'dev_only_discovery_lease_signing_secret_32_chars_default';

export interface DiscoveryOwnerUrls {
  catalogServiceUrl: string | null;
  cinemaCoreUrl: string | null;
  communityServiceUrl: string | null;
  identityServiceUrl: string | null;
  strictOwners: boolean;
}

export interface DiscoveryScopeContext {
  scopeType: PersonalizationScopeType;
  scopeMarker: string;
  accountId: string | null;
  guestLeaseId: string | null;
  accountStatus:
    | 'ACTIVE'
    | 'PENDING_CLOSURE'
    | 'LOCKED'
    | 'DELETED'
    | 'UNVERIFIED'
    | 'UNCONFIRMED'
    | null;
  emailVerified: boolean;
  identityUnconfirmed: boolean;
  clearGuestCookie: boolean;
  issues: DiscoveryIssueCode[];
}

export interface DiscoveryClientOptions {
  catalogServiceUrl?: string | null;
  cinemaCoreUrl?: string | null;
  communityServiceUrl?: string | null;
  identityBaseUrl?: string | null;
  strictOwners?: boolean;
  internalServiceKey?: string;
  leaseSigningSecret?: string;
  trustedWebOrigins?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
  testClockIso?: string;
  testFaultInject?: string;
}

function normalizeHttpUrl(raw: string | undefined | null): string | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveDiscoveryOwnerUrls(
  options: DiscoveryClientOptions = {},
): DiscoveryOwnerUrls {
  const catalogServiceUrl = normalizeHttpUrl(
    options.catalogServiceUrl !== undefined
      ? options.catalogServiceUrl
      : process.env.CATALOG_SERVICE_URL,
  );
  const cinemaCoreUrl = normalizeHttpUrl(
    options.cinemaCoreUrl !== undefined
      ? options.cinemaCoreUrl
      : process.env.CINEMA_CORE_URL,
  );
  const communityServiceUrl = normalizeHttpUrl(
    options.communityServiceUrl !== undefined
      ? options.communityServiceUrl
      : process.env.COMMUNITY_SERVICE_URL,
  );
  const identityServiceUrl =
    options.identityBaseUrl !== undefined
      ? normalizeHttpUrl(options.identityBaseUrl)
      : resolveIdentityBaseUrl();

  const strictOwners =
    options.strictOwners ??
    (process.env.DISCOVERY_STRICT_OWNERS === 'true' ||
      process.env.NODE_ENV === 'production');

  return {
    catalogServiceUrl,
    cinemaCoreUrl,
    communityServiceUrl,
    identityServiceUrl,
    strictOwners,
  };
}

export function requiresOwnerBackedSeatSelection(): boolean {
  // The isolated legacy booking fixture can opt out without changing D-01 public routes.
  return Boolean(process.env.CATALOG_SERVICE_URL || process.env.CINEMA_CORE_URL)
    || (process.env.DISCOVERY_STRICT_OWNERS !== 'false' && resolveDiscoveryOwnerUrls().strictOwners);
}

function resolveLeaseSecret(explicit?: string): string {
  const secret = (explicit ?? process.env.DISCOVERY_LEASE_SIGNING_SECRET ?? '').trim();
  if (secret.length >= 32) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('DISCOVERY_LEASE_SIGNING_SECRET must be >= 32 chars in production.');
  }
  return DEFAULT_DEV_LEASE_SECRET;
}

function shortMarkerHash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

export function parseCookies(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        map.set(key, decodeURIComponent(val));
      } catch {
        map.set(key, val);
      }
    }
  }
  return map;
}

export function signGuestLeaseToken(leaseId: string, secret?: string): string {
  const resolved = resolveLeaseSecret(secret);
  const sig = createHmac('sha256', resolved).update(leaseId).digest('hex');
  return `${leaseId}.${sig}`;
}

export function verifyGuestLeaseToken(
  token: string | undefined | null,
  secret?: string,
): string | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const leaseId = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(leaseId) || !/^[a-f0-9]{64}$/i.test(sig)) {
    return null;
  }
  try {
    const expectedSig = createHmac('sha256', resolveLeaseSecret(secret))
      .update(leaseId)
      .digest('hex');
    const actualBuf = Buffer.from(sig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (actualBuf.length !== expectedBuf.length) return null;
    return timingSafeEqual(actualBuf, expectedBuf) ? leaseId : null;
  } catch {
    return null;
  }
}

export function buildGuestLeaseSetCookie(
  leaseId: string,
  request: Request,
  options: { secret?: string; maxAgeSeconds?: number } = {},
): string {
  const token = signGuestLeaseToken(leaseId, options.secret);
  const maxAge = options.maxAgeSeconds ?? 86_400;
  const isHttps = (() => {
    try {
      return new URL(request.url).protocol === 'https:';
    } catch {
      return false;
    }
  })();
  const parts = [
    `${GUEST_LEASE_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps || process.env.NODE_ENV === 'production') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearGuestLeaseSetCookie(request?: Request): string {
  const isHttps = (() => {
    try {
      return request ? new URL(request.url).protocol === 'https:' : false;
    } catch {
      return false;
    }
  })();
  const parts = [
    `${GUEST_LEASE_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (isHttps || process.env.NODE_ENV === 'production') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function hasAuthSessionCookie(cookies: Map<string, string>): boolean {
  for (const key of cookies.keys()) {
    if (
      key.includes('session_token') ||
      key.includes('better-auth') ||
      key === 'auth_session'
    ) {
      return true;
    }
  }
  return false;
}

export async function resolveDiscoveryScope(
  request: Request,
  options: DiscoveryClientOptions = {},
): Promise<DiscoveryScopeContext> {
  const cookies = parseCookies(request.headers.get('cookie'));
  const rawLeaseToken = cookies.get(GUEST_LEASE_COOKIE_NAME);
  let verifiedLeaseId: string | null = null;
  try {
    verifiedLeaseId = verifyGuestLeaseToken(rawLeaseToken, options.leaseSigningSecret);
  } catch {
    verifiedLeaseId = null;
  }
  const hasInvalidLeaseCookie = Boolean(rawLeaseToken) && verifiedLeaseId === null;

  const urls = resolveDiscoveryOwnerUrls(options);
  const incomingCookie = request.headers.get('cookie');
  const hasSessionCookie = Boolean(incomingCookie && hasAuthSessionCookie(cookies));
  if (hasSessionCookie && !urls.identityServiceUrl) {
    return {
      scopeType: 'PUBLIC',
      scopeMarker: 'public:identity_unconfirmed',
      accountId: null,
      guestLeaseId: null,
      accountStatus: 'UNCONFIRMED',
      emailVerified: false,
      identityUnconfirmed: true,
      clearGuestCookie: false,
      issues: ['IDENTITY_UNCONFIRMED'],
    };
  }
  const shouldCheckSession = Boolean(urls.identityServiceUrl && hasSessionCookie);

  if (shouldCheckSession && urls.identityServiceUrl) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(options.timeoutMs ?? DEFAULT_OWNER_TIMEOUT_MS, 2_000),
    );
    try {
      const fetchImpl = resolveIdentityTransportFetch({
        identityBaseUrl: urls.identityServiceUrl,
        fetchImpl: options.fetchImpl,
      });
      const identityHeaders = new Headers({ cookie: incomingCookie! });
      const userAgent = request.headers.get('user-agent');
      if (userAgent) identityHeaders.set('user-agent', userAgent);
      const internalKey = (process.env.WEB_BFF_INTERNAL_SERVICE_KEY ?? process.env.INTERNAL_SERVICE_KEY)?.trim();
      if (internalKey) {
        identityHeaders.set('x-internal-service-key', internalKey);
        identityHeaders.set('x-service-principal', 'web-bff');
      }
      const res = await fetchImpl(`${urls.identityServiceUrl}/api/auth/get-session`, {
        method: 'GET',
        headers: identityHeaders,
        signal: controller.signal,
        cache: 'no-store',
      });

      if (!res.ok) {
        return {
          scopeType: 'PUBLIC',
          scopeMarker: 'public:identity_unconfirmed',
          accountId: null,
          guestLeaseId: null,
          accountStatus: 'UNCONFIRMED',
          emailVerified: false,
          identityUnconfirmed: true,
          clearGuestCookie: false,
          issues: ['IDENTITY_UNCONFIRMED'],
        };
      }

      const raw = await res.json();
      const parsed = IdentityGetSessionResponseSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          scopeType: 'PUBLIC',
          scopeMarker: 'public:identity_unconfirmed',
          accountId: null,
          guestLeaseId: null,
          accountStatus: 'UNCONFIRMED',
          emailVerified: false,
          identityUnconfirmed: true,
          clearGuestCookie: false,
          issues: ['IDENTITY_UNCONFIRMED'],
        };
      }

      if (parsed.data && parsed.data.user) {
        const user = parsed.data.user;
        const accountStatus = (user as { accountStatus?: string }).accountStatus ?? 'ACTIVE';
        const markerId = shortMarkerHash(user.id);

        if (accountStatus === 'PENDING_CLOSURE') {
          return {
            scopeType: 'PUBLIC',
            scopeMarker: `account:${markerId}:pending_closure`,
            accountId: user.id,
            guestLeaseId: null,
            accountStatus: 'PENDING_CLOSURE',
            emailVerified: Boolean(user.emailVerified),
            identityUnconfirmed: false,
            clearGuestCookie: Boolean(rawLeaseToken),
            issues: [],
          };
        }

        if (accountStatus === 'LOCKED' || accountStatus === 'DELETED') {
          return {
            scopeType: 'PUBLIC',
            scopeMarker: 'public:default',
            accountId: null,
            guestLeaseId: null,
            accountStatus,
            emailVerified: false,
            identityUnconfirmed: false,
            clearGuestCookie: Boolean(rawLeaseToken),
            issues: [],
          };
        }

        return {
          scopeType: 'ACCOUNT',
          scopeMarker: `account:${markerId}`,
          accountId: user.id,
          guestLeaseId: null,
          accountStatus: user.emailVerified ? 'ACTIVE' : 'UNVERIFIED',
          emailVerified: Boolean(user.emailVerified),
          identityUnconfirmed: false,
          clearGuestCookie: hasInvalidLeaseCookie,
          issues: [],
        };
      }
    } catch {
      return {
        scopeType: 'PUBLIC',
        scopeMarker: 'public:identity_unconfirmed',
        accountId: null,
        guestLeaseId: null,
        accountStatus: 'UNCONFIRMED',
        emailVerified: false,
        identityUnconfirmed: true,
        clearGuestCookie: false,
        issues: ['IDENTITY_UNCONFIRMED'],
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (verifiedLeaseId) {
    return {
      scopeType: 'GUEST',
      scopeMarker: `guest:${shortMarkerHash(verifiedLeaseId)}`,
      accountId: null,
      guestLeaseId: verifiedLeaseId,
      accountStatus: null,
      emailVerified: false,
      identityUnconfirmed: false,
      clearGuestCookie: false,
      issues: [],
    };
  }

  return {
    scopeType: 'PUBLIC',
    scopeMarker: 'public:default',
    accountId: null,
    guestLeaseId: null,
    accountStatus: null,
    emailVerified: false,
    identityUnconfirmed: false,
    clearGuestCookie: hasInvalidLeaseCookie,
    issues: [],
  };
}

function resolveDiscoveryTrustedOrigins(
  request: Request,
  options: DiscoveryClientOptions = {},
): string[] {
  const base = resolveTrustedOrigins(request, options.trustedWebOrigins);
  if (
    options.trustedWebOrigins?.length ||
    (process.env.WEB_ALLOWED_ORIGINS ?? process.env.IDENTITY_TRUSTED_WEB_ORIGINS ?? '').trim()
  ) {
    return base;
  }

  // Next.js standalone/next-start binds request.url with localhost even when invoked with -H 127.0.0.1.
  // Allow only the exact same port's loopback alias when no explicit origin allowlist is configured.
  const out = new Set(base);
  for (const origin of base) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') {
        out.add(`http://127.0.0.1:${parsed.port || '80'}`.replace(/:80$/, ''));
      } else if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
        out.add(`http://localhost:${parsed.port || '80'}`.replace(/:80$/, ''));
      }
    } catch {
      // Ignore unparseable entries
    }
  }
  return Array.from(out);
}

export function validateMutationRequestCsrf(
  request: Request,
  options: DiscoveryClientOptions = {},
): boolean {
  const trustedOrigins = resolveDiscoveryTrustedOrigins(request, options);
  return checkWebCsrf(request, trustedOrigins).ok;
}

export function validatePostQueryRequestOrigin(
  request: Request,
  options: DiscoveryClientOptions = {},
): boolean {
  const secFetchSite = (request.headers.get('sec-fetch-site') ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }
  const originHeader = (request.headers.get('origin') ?? '').trim();
  const trustedOrigins = resolveDiscoveryTrustedOrigins(request, options);
  if (originHeader) {
    if (!trustedOrigins.includes(originHeader)) {
      return false;
    }
  } else if (secFetchSite !== 'same-origin') {
    return false;
  }
  const contentType =
    (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json') {
    return false;
  }
  return true;
}

export async function readBoundedJsonBody(
  request: Request,
  capBytes = DISCOVERY_BODY_CAP_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; code: string; message: string }> {
  const declared = Number.parseInt(request.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(declared) && declared > capBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds allowed size limit.',
    };
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > capBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds allowed size limit.',
    };
  }

  const rawText = new TextDecoder().decode(bytes).trim();
  if (!rawText) {
    return { ok: true, data: {} };
  }
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'BAD_JSON',
      message: 'Malformed JSON request body.',
    };
  }
}

export function discoveryJsonSuccess<T>(
  data: T,
  status = 200,
  extraHeaders?: HeadersInit,
  setCookies: string[] = [],
): Response {
  const headers = buildSecurityHeaders(extraHeaders);
  for (const cookie of setCookies) {
    if (cookie) headers.append('Set-Cookie', cookie);
  }
  const body: ApiResponse<T> = {
    success: true,
    data,
    timestamp: new Date().toISOString(),
  };
  return new Response(JSON.stringify(body), { status, headers });
}

export function discoveryJsonError(
  code: string,
  message: string,
  status = 400,
  details?: unknown,
  setCookies: string[] = [],
): Response {
  const headers = buildSecurityHeaders();
  for (const cookie of setCookies) {
    if (cookie) headers.append('Set-Cookie', cookie);
  }
  const body: ApiErrorResponse = {
    success: false,
    error: { code, message, details },
    timestamp: new Date().toISOString(),
  };
  return new Response(JSON.stringify(body), { status, headers });
}

export type OwnerCallResult<T> =
  | { ok: true; status: number; data: T; durationMs: number }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      details?: unknown;
      rawBody?: unknown;
      durationMs: number;
      unavailable: boolean;
    };

export async function callOwnerServiceJson<T>(
  baseUrl: string | null,
  path: string,
  init: {
    method?: 'GET' | 'POST';
    body?: unknown;
    scope?: DiscoveryScopeContext;
    diagnosticService?: 'catalog-service' | 'cinema-core' | 'community-service';
    timeoutMs?: number;
    correlationId?: string;
    routeTemplate?: string;
    extraHeaders?: Record<string, string>;
  } = {},
  options: DiscoveryClientOptions = {},
): Promise<OwnerCallResult<T>> {
  const startMs = performance.now();
  const now = options.now ?? (() => new Date());
  const correlationId = init.correlationId ?? randomUUID();
  const routeTemplate = (init.routeTemplate ?? path).split('?')[0]?.slice(0, 160);
  if (!baseUrl) {
    return {
      ok: false,
      status: 503,
      code: 'OWNER_UNCONFIGURED',
      message: `Upstream owner URL for ${init.diagnosticService ?? 'discovery'} is not configured.`,
      durationMs: Math.round(performance.now() - startMs),
      unavailable: true,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = init.timeoutMs ?? options.timeoutMs ?? DEFAULT_OWNER_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const internalKey = (options.internalServiceKey ?? process.env.INTERNAL_SERVICE_KEY ?? '').trim();

  const headers = new Headers({
    accept: 'application/json',
    'x-discovery-correlation-id': correlationId,
  });
  if (internalKey) {
    headers.set('x-internal-service-key', internalKey);
  }
  if (init.extraHeaders) {
    for (const [k, v] of Object.entries(init.extraHeaders)) {
      if (v) headers.set(k, v);
    }
  }
  if (init.scope) {
    headers.set('x-discovery-scope-type', init.scope.scopeType);
    headers.set('x-discovery-scope-marker', init.scope.scopeMarker);
    headers.set('x-discovery-email-verified', String(init.scope.emailVerified));
    if (init.scope.accountId) {
      headers.set('x-discovery-account-id', init.scope.accountId);
    }
    if (init.scope.guestLeaseId) {
      headers.set('x-discovery-guest-lease-id', init.scope.guestLeaseId);
    }
    if (init.scope.accountStatus) {
      headers.set('x-discovery-account-status', init.scope.accountStatus);
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    const testClock = options.testClockIso ?? process.env.D01_TEST_CLOCK_ISO;
    const testFault = options.testFaultInject ?? process.env.D01_FAULT_INJECT;
    if (testClock) headers.set('x-test-clock-iso', testClock);
    if (testFault) headers.set('x-test-fault-inject', testFault);
  }

  let bodyStr: string | undefined;
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json');
    bodyStr = JSON.stringify(init.body);
  }

  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: bodyStr,
      signal: controller.signal,
      cache: 'no-store',
    });
    const durationMs = Math.round(performance.now() - startMs);
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const errObj =
        parsed && typeof parsed.error === 'object' && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      const code =
        typeof errObj?.code === 'string'
          ? errObj.code
          : res.status >= 500
            ? 'OWNER_UNAVAILABLE'
            : 'OWNER_ERROR';
      const message =
        typeof errObj?.message === 'string'
          ? errObj.message
          : `Upstream owner responded with HTTP ${res.status}.`;
      emitEdgeDiscoveryDiagnostic(
        {
          correlationId,
          routeTemplate,
          scopeType: init.scope?.scopeType ?? 'PUBLIC',
          executionMode: 'BROWSE',
          completeness: res.status >= 500 ? 'PARTIAL' : 'COMPLETE',
          outcome: res.status === 429 ? 'RATE_LIMITED' : 'FAILED',
          issueCode:
            init.diagnosticService === 'catalog-service'
              ? 'CATALOG_DEGRADED'
              : init.diagnosticService === 'community-service'
                ? 'COMMUNITY_DEGRADED'
                : 'CORE_DEGRADED',
          httpStatus: res.status,
          durationMs,
          resultCount: 0,
        },
        now(),
      );
      return {
        ok: false,
        status: res.status,
        code,
        message,
        details: errObj?.details,
        rawBody: parsed,
        durationMs,
        unavailable: res.status >= 500,
      };
    }

    const payload =
      parsed && 'data' in parsed && parsed.success === true
        ? (parsed.data as T)
        : (parsed as T);
    return {
      ok: true,
      status: res.status,
      data: payload,
      durationMs,
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - startMs);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    emitEdgeDiscoveryDiagnostic(
      {
        correlationId,
        routeTemplate,
        scopeType: init.scope?.scopeType ?? 'PUBLIC',
        executionMode: 'SOURCE_FALLBACK',
        completeness: 'PARTIAL',
        outcome: 'FAILED',
        issueCode:
          init.diagnosticService === 'catalog-service'
            ? 'CATALOG_DEGRADED'
            : init.diagnosticService === 'community-service'
              ? 'COMMUNITY_DEGRADED'
              : 'CORE_DEGRADED',
        httpStatus: 503,
        durationMs,
        resultCount: 0,
      },
      now(),
    );
    return {
      ok: false,
      status: 503,
      code: isAbort ? 'OWNER_TIMEOUT' : 'OWNER_UNREACHABLE',
      message: isAbort
        ? `Owner service ${init.diagnosticService ?? ''} timed out.`
        : `Owner service ${init.diagnosticService ?? ''} is unreachable.`,
      durationMs,
      unavailable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
