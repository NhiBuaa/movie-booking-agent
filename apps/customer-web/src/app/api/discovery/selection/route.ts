import { SelectionRequestSchema, SelectionResultSchema } from '@platform/contracts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  readBoundedJsonBody,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
  validateMutationRequestCsrf,
} from '../../../../server/discovery-client.ts';
import { emitEdgeDiscoveryDiagnostic } from '../../../../server/discovery-diagnostics.ts';

export async function POST(request: Request): Promise<Response> {
  const start = performance.now();
  if (!validateMutationRequestCsrf(request)) {
    return discoveryJsonError(
      'FORBIDDEN',
      'Origin or content type rejected.',
      403,
    );
  }

  const parsedBody = await readBoundedJsonBody(request);
  if (!parsedBody.ok) {
    return discoveryJsonError(parsedBody.code, parsedBody.message, parsedBody.status);
  }

  const validated = SelectionRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return discoveryJsonError(
      'VALIDATION_ERROR',
      'Thông tin phim, rạp hoặc suất chiếu không hợp lệ.',
      400,
      validated.error.issues,
    );
  }

  const scope = await resolveDiscoveryScope(request);
  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'SELECTION_CHECK',
      completeness: 'PARTIAL',
      outcome: 'FAILED',
      issueCode: 'CORE_DEGRADED',
      httpStatus: 503,
      durationMs: Math.round(performance.now() - start),
      resultCount: 0,
    });
    return discoveryJsonError(
      'OWNER_UNCONFIGURED',
      'Không thể xác minh suất chiếu do dịch vụ Cinema Core chưa được cấu hình.',
      503,
    );
  }

  const ownerRes = await callOwnerServiceJson<unknown>(
    urls.cinemaCoreUrl,
    '/internal/public/selection/check',
    {
      method: 'POST',
      body: validated.data,
      scope,
      diagnosticService: 'cinema-core',
    },
  );

  if (ownerRes.ok) {
    const parsedResult = SelectionResultSchema.safeParse(ownerRes.data);
    if (!parsedResult.success) {
      return discoveryJsonError(
        'SOURCE_UNAVAILABLE',
        'Dữ liệu xác minh suất chiếu từ Cinema Core không hợp lệ.',
        503,
      );
    }
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'SELECTION_CHECK',
      completeness: 'COMPLETE',
      outcome: 'SUCCESS',
      issueCode: 'NONE',
      httpStatus: 200,
      durationMs: ownerRes.durationMs,
      resultCount: 1,
    });
    return discoveryJsonSuccess(parsedResult.data, 200);
  }

  const candidateSelection = SelectionResultSchema.safeParse(ownerRes.rawBody);
  if (candidateSelection.success) {
    emitEdgeDiscoveryDiagnostic({
      scopeType: scope.scopeType,
      executionMode: 'SELECTION_CHECK',
      completeness: ownerRes.status >= 500 ? 'PARTIAL' : 'COMPLETE',
      outcome: ownerRes.status >= 500 ? 'FAILED' : 'REJECTED',
      issueCode: ownerRes.status >= 500 ? 'CORE_DEGRADED' : 'SELECTION_REJECTED',
      httpStatus: ownerRes.status,
      durationMs: ownerRes.durationMs,
      resultCount: 0,
    });
    return discoveryJsonError(
      candidateSelection.data.status,
      candidateSelection.data.nextStep?.message ??
        'Suất chiếu không đủ điều kiện chuyển sang bước chọn ghế.',
      ownerRes.status,
      candidateSelection.data,
    );
  }

  return discoveryJsonError(
    ownerRes.unavailable ? 'SOURCE_UNAVAILABLE' : ownerRes.code,
    ownerRes.message,
    ownerRes.status,
    ownerRes.details,
  );
}
