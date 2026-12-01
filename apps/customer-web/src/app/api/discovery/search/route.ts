import { createHash } from 'node:crypto';
import {
  DiscoveryPageSchema,
  DiscoveryQuerySchema,
  type DiscoveryPage,
} from '@platform/contracts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  readBoundedJsonBody,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
  validatePostQueryRequestOrigin,
} from '../../../../server/discovery-client.ts';
import { emitEdgeDiscoveryDiagnostic } from '../../../../server/discovery-diagnostics.ts';

interface RateWindowBucket {
  count: number;
  resetAtMs: number;
}

const searchRateBuckets = new Map<string, RateWindowBucket>();
const RATE_WINDOW_MS = 60_000;
const GUEST_RATE_LIMIT = 40;
const ACCOUNT_RATE_LIMIT = 80;

function extractClientIpKey(request: Request): string {
  const fwd = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip')?.trim();
  const raw = fwd || realIp || 'local-client';
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function checkRateLimit(key: string, maxRequests: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const now = Date.now();
  const current = searchRateBuckets.get(key);
  if (!current || current.resetAtMs <= now) {
    searchRateBuckets.set(key, { count: 1, resetAtMs: now + RATE_WINDOW_MS });
    return { allowed: true };
  }
  if (current.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((current.resetAtMs - now) / 1000)),
    };
  }
  current.count += 1;
  return { allowed: true };
}

export function resetDiscoverySearchRateLimitForTest(): void {
  searchRateBuckets.clear();
}

export async function POST(request: Request): Promise<Response> {
  const startMs = performance.now();
  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.has('q') || reqUrl.searchParams.has('query')) {
    return discoveryJsonError(
      'VALIDATION_ERROR',
      'Không truyền truy vấn tìm kiếm trên URL; vui lòng gửi trong thân yêu cầu POST.',
      400,
    );
  }

  if (!validatePostQueryRequestOrigin(request)) {
    return discoveryJsonError('FORBIDDEN', 'Origin or content type rejected.', 403);
  }

  const scope = await resolveDiscoveryScope(request);
  const rateKey =
    scope.scopeType === 'ACCOUNT' && scope.accountId
      ? `acc:${createHash('sha256').update(scope.accountId).digest('hex').slice(0, 16)}`
      : `guest:${extractClientIpKey(request)}`;
  const rateCheck = checkRateLimit(
    rateKey,
    scope.scopeType === 'ACCOUNT' ? ACCOUNT_RATE_LIMIT : GUEST_RATE_LIMIT,
  );
  if (!rateCheck.allowed) {
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'LEXICAL',
      completeness: 'PARTIAL',
      outcome: 'RATE_LIMITED',
      issueCode: 'RATE_LIMITED',
      httpStatus: 429,
      durationMs: Math.round(performance.now() - startMs),
      resultCount: 0,
    });
    const res = discoveryJsonError(
      'RATE_LIMITED',
      'Bạn thao tác tìm kiếm quá nhanh, vui lòng thử lại sau ít giây.',
      429,
    );
    res.headers.set('Retry-After', String(rateCheck.retryAfterSec));
    return res;
  }

  const bodyRes = await readBoundedJsonBody(request);
  if (!bodyRes.ok) {
    return discoveryJsonError(bodyRes.code, bodyRes.message, bodyRes.status);
  }

  const parsed = DiscoveryQuerySchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'BROWSE',
      completeness: 'COMPLETE',
      outcome: 'REJECTED',
      issueCode: 'VALIDATION_ERROR',
      httpStatus: 400,
      durationMs: Math.round(performance.now() - startMs),
      resultCount: 0,
    });
    const hasLocalDateIssue = parsed.error.issues.some((i) =>
      i.path.includes('localDate'),
    );
    return discoveryJsonError(
      'VALIDATION_ERROR',
      hasLocalDateIssue
        ? 'Vui lòng chọn ngày chiếu trước khi lọc theo khoảng giờ.'
        : 'Tham số tìm kiếm không hợp lệ.',
      400,
      parsed.error.issues,
    );
  }

  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'SOURCE_FALLBACK',
      completeness: 'PARTIAL',
      outcome: 'FAILED',
      issueCode: 'CORE_DEGRADED',
      httpStatus: 503,
      durationMs: Math.round(performance.now() - startMs),
      resultCount: 0,
    });
    return discoveryJsonError(
      'CORE_DEGRADED',
      'Dịch vụ tìm kiếm suất chiếu (Cinema Core) chưa được kết nối.',
      503,
    );
  }

  const ownerRes = await callOwnerServiceJson<DiscoveryPage>(
    urls.cinemaCoreUrl,
    '/internal/discovery/search',
    {
      method: 'POST',
      body: parsed.data,
      scope,
      diagnosticService: 'cinema-core',
    },
  );

  if (!ownerRes.ok) {
    return discoveryJsonError(
      ownerRes.unavailable ? 'CORE_DEGRADED' : ownerRes.code,
      ownerRes.message,
      ownerRes.status,
      ownerRes.details,
    );
  }

  const pageParsed = DiscoveryPageSchema.safeParse(ownerRes.data);
  if (!pageParsed.success) {
    return discoveryJsonError(
      'CORE_DEGRADED',
      'Dữ liệu kết quả tìm kiếm không khớp hợp đồng.',
      503,
    );
  }

  const mergedIssues = Array.from(
    new Set([...scope.issues, ...pageParsed.data.issues]),
  );
  const page: DiscoveryPage = {
    ...pageParsed.data,
    issues: mergedIssues,
    scopeMarker: scope.scopeMarker,
  };

  emitEdgeDiscoveryDiagnostic({
    scopeType: scope.scopeType,
    executionMode: page.executionMode,
    completeness: page.completeness,
    outcome: page.completeness === 'PARTIAL' ? 'PARTIAL' : 'SUCCESS',
    issueCode: page.issues[0] ?? 'NONE',
    httpStatus: 200,
    durationMs: ownerRes.durationMs,
    resultCount: page.items.length,
    cursorReset: Boolean(page.cursorResetReason),
  });

  return discoveryJsonSuccess(page, 200);
}
