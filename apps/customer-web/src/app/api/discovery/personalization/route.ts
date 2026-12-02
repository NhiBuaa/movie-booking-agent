import type { PersonalizationState } from '@platform/contracts';
import {
  buildClearGuestLeaseSetCookie,
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
} from '../../../../server/discovery-client.ts';

export async function GET(request: Request): Promise<Response> {
  const scope = await resolveDiscoveryScope(request);
  const urls = resolveDiscoveryOwnerUrls();
  const clearCookies = scope.clearGuestCookie
    ? [buildClearGuestLeaseSetCookie(request)]
    : [];

  if (scope.identityUnconfirmed) {
    const state: PersonalizationState = {
      scopeType: 'PUBLIC',
      scopeMarker: scope.scopeMarker,
      stateRevision: 0,
      mode: 'OFF',
      status: 'UNCONFIRMED',
      accountStatus: 'UNCONFIRMED',
      guestLease: null,
      learnedSummary: {
        preferredGenres: [],
        preferredCinemas: [],
        preferredFormats: [],
        signalCount: 0,
      },
      issues: ['IDENTITY_UNCONFIRMED'],
    };
    return discoveryJsonSuccess(state, 200, undefined, clearCookies);
  }

  if (!urls.cinemaCoreUrl) {
    return discoveryJsonError(
      'PERSONALIZATION_UNAVAILABLE',
      'Dịch vụ cá nhân hóa chưa được cấu hình.',
      503,
      undefined,
      clearCookies,
    );
  }

  const ownerRes = await callOwnerServiceJson<PersonalizationState>(
    urls.cinemaCoreUrl,
    '/internal/discovery/personalization',
    { method: 'GET', scope, diagnosticService: 'cinema-core' },
  );

  if (!ownerRes.ok) {
    return discoveryJsonError(
      'PERSONALIZATION_UNAVAILABLE',
      'Không thể đọc trạng thái cá nhân hóa lúc này.',
      ownerRes.status,
      undefined,
      clearCookies,
    );
  }

  if (
    scope.scopeType === 'GUEST' &&
    ownerRes.data.status === 'EXPIRED'
  ) {
    clearCookies.push(buildClearGuestLeaseSetCookie(request));
  }

  return discoveryJsonSuccess(ownerRes.data, 200, undefined, clearCookies);
}
