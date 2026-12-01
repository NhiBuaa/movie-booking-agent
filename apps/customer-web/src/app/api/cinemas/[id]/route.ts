import { getCinemaByIdOrSlug } from '../../../../server/catalog-adapter.ts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
} from '../../../../server/discovery-client.ts';
import { jsonError, jsonSuccess } from '../../../../server/response.ts';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const urls = resolveDiscoveryOwnerUrls();

  if (urls.cinemaCoreUrl || urls.strictOwners) {
    if (!urls.cinemaCoreUrl) {
      return discoveryJsonError('CORE_DEGRADED', 'Cinema Core service is not configured.', 503);
    }
    const ownerRes = await callOwnerServiceJson<{ cinema: Record<string, unknown> }>(
      urls.cinemaCoreUrl,
      `/internal/public/cinemas/${encodeURIComponent(id)}`,
      { method: 'GET', diagnosticService: 'cinema-core' },
    );
    if (!ownerRes.ok) {
      return discoveryJsonError(ownerRes.code, ownerRes.message, ownerRes.status);
    }
    const cinema = {
      ...ownerRes.data.cinema,
      id: ownerRes.data.cinema.cinemaId,
    };
    return discoveryJsonSuccess(cinema, 200);
  }
  const cinema = getCinemaByIdOrSlug(id);

  if (!cinema) {
    return jsonError('CINEMA_NOT_FOUND', `Không tìm thấy rạp với mã '${id}'.`, 404);
  }

  return jsonSuccess(cinema);
}
