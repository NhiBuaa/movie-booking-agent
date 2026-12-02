import { listCinemas } from '../../../server/catalog-adapter.ts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
} from '../../../server/discovery-client.ts';
import { jsonSuccess } from '../../../server/response.ts';

export async function GET(request: Request) {
  const urls = resolveDiscoveryOwnerUrls();
  if (urls.cinemaCoreUrl || urls.strictOwners) {
    if (!urls.cinemaCoreUrl) {
      return discoveryJsonError('CORE_DEGRADED', 'Cinema Core service is not configured.', 503);
    }
    const reqUrl = new URL(request.url);
    const qs = new URLSearchParams();
    for (const key of ['city', 'format']) {
      const val = reqUrl.searchParams.get(key);
      if (val) qs.set(key, val);
    }
    const path = qs.toString()
      ? `/internal/public/cinemas?${qs.toString()}`
      : '/internal/public/cinemas';
    const ownerRes = await callOwnerServiceJson<{ cinemas: Array<Record<string, unknown>> }>(
      urls.cinemaCoreUrl,
      path,
      { method: 'GET', diagnosticService: 'cinema-core' },
    );
    if (!ownerRes.ok) {
      return discoveryJsonError(ownerRes.code, ownerRes.message, ownerRes.status);
    }
    const cinemas = ownerRes.data.cinemas.map((c) => ({
      ...c,
      id: c.cinemaId,
    }));
    return discoveryJsonSuccess(cinemas, 200);
  }
  const cinemas = listCinemas();
  return jsonSuccess(cinemas);
}
