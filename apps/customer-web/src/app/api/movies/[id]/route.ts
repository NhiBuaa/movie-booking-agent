import { getMovieByIdOrSlug } from '../../../../server/catalog-adapter.ts';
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

  if (urls.catalogServiceUrl || urls.strictOwners) {
    if (!urls.catalogServiceUrl) {
      return discoveryJsonError('CATALOG_DEGRADED', 'Catalog service is not configured.', 503);
    }
    const ownerRes = await callOwnerServiceJson<{ movie: Record<string, unknown> }>(
      urls.catalogServiceUrl,
      `/internal/public/movies/${encodeURIComponent(id)}`,
      { method: 'GET', diagnosticService: 'catalog-service' },
    );
    if (!ownerRes.ok) {
      return discoveryJsonError(ownerRes.code, ownerRes.message, ownerRes.status);
    }
    const movie = {
      ...ownerRes.data.movie,
      id: ownerRes.data.movie.movieId,
      bannerUrl: ownerRes.data.movie.backdropUrl,
      status: ownerRes.data.movie.releaseStatus,
    };
    return discoveryJsonSuccess(movie, 200);
  }
  const movie = getMovieByIdOrSlug(id);

  if (!movie) {
    return jsonError('MOVIE_NOT_FOUND', `Không tìm thấy phim với mã '${id}'.`, 404);
  }

  return jsonSuccess(movie);
}
