import {
  PersonalizationStateUpdateRequestSchema,
  type PersonalizationState,
} from '@platform/contracts';
import {
  buildClearGuestLeaseSetCookie,
  buildGuestLeaseSetCookie,
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  readBoundedJsonBody,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
  validateMutationRequestCsrf,
} from '../../../../../server/discovery-client.ts';

export async function POST(request: Request): Promise<Response> {
  if (!validateMutationRequestCsrf(request)) {
    return discoveryJsonError('FORBIDDEN', 'Origin or content type rejected.', 403);
  }

  const bodyRes = await readBoundedJsonBody(request);
  if (!bodyRes.ok) {
    return discoveryJsonError(bodyRes.code, bodyRes.message, bodyRes.status);
  }

  const parsed = PersonalizationStateUpdateRequestSchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return discoveryJsonError(
      'VALIDATION_ERROR',
      'Trạng thái cá nhân hóa không hợp lệ.',
      400,
      parsed.error.issues,
    );
  }

  const scope = await resolveDiscoveryScope(request);
  if (scope.identityUnconfirmed) {
    return discoveryJsonError(
      'IDENTITY_UNCONFIRMED',
      'Không thể thay đổi cá nhân hóa khi chưa xác nhận được phiên tài khoản.',
      503,
    );
  }
  if (scope.accountStatus === 'PENDING_CLOSURE' || scope.accountStatus === 'LOCKED' || scope.accountStatus === 'DELETED') {
    return discoveryJsonError(
      'ACCOUNT_ACTION_RESTRICTED',
      'Tài khoản đang bị hạn chế hoặc chờ xóa nên không thể bật cá nhân hóa.',
      403,
    );
  }

  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    return discoveryJsonError(
      'PERSONALIZATION_UNAVAILABLE',
      'Dịch vụ cá nhân hóa chưa được cấu hình.',
      503,
    );
  }

  const ownerRes = await callOwnerServiceJson<
    PersonalizationState & { leaseId?: string }
  >(urls.cinemaCoreUrl, '/internal/discovery/personalization/state', {
    method: 'POST',
    body: parsed.data,
    scope,
    diagnosticService: 'cinema-core',
  });

  if (!ownerRes.ok) {
    return discoveryJsonError(
      ownerRes.unavailable ? 'PERSONALIZATION_UNAVAILABLE' : ownerRes.code,
      ownerRes.message,
      ownerRes.status,
    );
  }

  const { leaseId, ...state } = ownerRes.data;
  const setCookies: string[] = [];
  if (scope.scopeType !== 'ACCOUNT') {
    if (leaseId && state.mode === 'ON') {
      setCookies.push(buildGuestLeaseSetCookie(leaseId, request));
    } else if (!leaseId && state.status === 'EXPIRED') {
      setCookies.push(buildClearGuestLeaseSetCookie(request));
    }
  }

  return discoveryJsonSuccess(state, 200, undefined, setCookies);
}
