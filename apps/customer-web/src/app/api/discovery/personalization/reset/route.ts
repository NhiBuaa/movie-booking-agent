import {
  PersonalizationResetRequestSchema,
  type PersonalizationState,
} from '@platform/contracts';
import {
  buildClearGuestLeaseSetCookie,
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

  const parsed = PersonalizationResetRequestSchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return discoveryJsonError(
      'VALIDATION_ERROR',
      'Tham số đặt lại cá nhân hóa không hợp lệ.',
      400,
    );
  }

  const scope = await resolveDiscoveryScope(request);
  if (scope.identityUnconfirmed) {
    return discoveryJsonError(
      'IDENTITY_UNCONFIRMED',
      'Không thể xác nhận phiên tài khoản để đặt lại cá nhân hóa.',
      503,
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

  const ownerRes = await callOwnerServiceJson<PersonalizationState>(
    urls.cinemaCoreUrl,
    '/internal/discovery/personalization/reset',
    {
      method: 'POST',
      body: parsed.data,
      scope,
      diagnosticService: 'cinema-core',
    },
  );

  if (!ownerRes.ok) {
    return discoveryJsonError(
      ownerRes.unavailable ? 'PERSONALIZATION_UNAVAILABLE' : ownerRes.code,
      ownerRes.message,
      ownerRes.status,
    );
  }

  const setCookies =
    scope.scopeType !== 'ACCOUNT' ? [buildClearGuestLeaseSetCookie(request)] : [];

  return discoveryJsonSuccess(ownerRes.data, 200, undefined, setCookies);
}
