import { DiscoverySignalRequestSchema } from '@platform/contracts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  readBoundedJsonBody,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
  validateMutationRequestCsrf,
} from '../../../../server/discovery-client.ts';

export async function POST(request: Request): Promise<Response> {
  if (!validateMutationRequestCsrf(request)) {
    return discoveryJsonError('FORBIDDEN', 'Origin or content type rejected.', 403);
  }

  const bodyRes = await readBoundedJsonBody(request);
  if (!bodyRes.ok) {
    return discoveryJsonError(bodyRes.code, bodyRes.message, bodyRes.status);
  }

  const parsed = DiscoverySignalRequestSchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return discoveryJsonError(
      'VALIDATION_ERROR',
      'Tín hiệu khám phá không hợp lệ.',
      400,
      parsed.error.issues,
    );
  }

  const scope = await resolveDiscoveryScope(request);
  if (
    scope.identityUnconfirmed ||
    scope.accountStatus === 'PENDING_CLOSURE' ||
    scope.accountStatus === 'LOCKED' ||
    scope.accountStatus === 'DELETED' ||
    scope.scopeType === 'PUBLIC'
  ) {
    return discoveryJsonSuccess({ accepted: false, reason: 'OPT_OUT_OR_UNCONFIRMED' }, 200);
  }
  if (
    parsed.data.snapshot.scopeMarker !== scope.scopeMarker ||
    (scope.scopeType === 'ACCOUNT' && parsed.data.snapshot.resetEpoch === undefined)
  ) {
    return discoveryJsonSuccess({ accepted: false, reason: 'STALE_PERSONALIZATION_STATE' }, 200);
  }

  const urls = resolveDiscoveryOwnerUrls();
  if (!urls.cinemaCoreUrl) {
    return discoveryJsonSuccess({ accepted: false, reason: 'OWNER_UNCONFIGURED' }, 200);
  }

  const ownerRes = await callOwnerServiceJson<{ accepted: boolean; reason?: string }>(
    urls.cinemaCoreUrl,
    '/internal/discovery/signals',
    {
      method: 'POST',
      body: parsed.data,
      scope,
      diagnosticService: 'cinema-core',
    },
  );

  if (!ownerRes.ok) {
    return discoveryJsonSuccess({ accepted: false, reason: ownerRes.code }, 200);
  }

  return discoveryJsonSuccess(ownerRes.data, 200);
}
