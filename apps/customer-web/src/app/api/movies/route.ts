import type { MovieFormat, MovieStatus } from '@platform/contracts';
import { listMovies } from '../../../server/catalog-adapter.ts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
} from '../../../server/discovery-client.ts';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const urls = resolveDiscoveryOwnerUrls();

  if (urls.catalogServiceUrl || urls.strictOwners) {
    if (searchParams.has('q') || searchParams.has('query')) {
      return discoveryJsonError(
        'VALIDATION_ERROR',
        'Không truyền truy vấn tìm kiếm trên URL; vui lòng dùng POST /api/discovery/search.',
        400,
      );
    }
    if (!urls.catalogServiceUrl) {
      return discoveryJsonError('CATALOG_DEGRADED', 'Catalog service is not configured.', 503);
    }
    const qs = new URLSearchParams();
    const releaseStatus = searchParams.get('releaseStatus') ?? searchParams.get('status');
    const genre = searchParams.get('genre');
    const format = searchParams.get('format');
    const ids = searchParams.get('ids');
    if (releaseStatus) qs.set('releaseStatus', releaseStatus);
    if (genre) qs.set('genre', genre);
    if (format) qs.set('format', format);
    if (ids) qs.set('ids', ids);
    const path = qs.toString()
      ? `/internal/public/movies?${qs.toString()}`
      : '/internal/public/movies';
    const ownerRes = await callOwnerServiceJson<{ movies: Array<Record<string, unknown>> }>(
      urls.catalogServiceUrl,
      path,
      { method: 'GET', diagnosticService: 'catalog-service' },
    );
    if (!ownerRes.ok) {
      return discoveryJsonError(ownerRes.code, ownerRes.message, ownerRes.status);
    }
    const movies = ownerRes.data.movies.map((m) => ({
      ...m,
      id: m.movieId,
      bannerUrl: m.backdropUrl,
      status: m.releaseStatus,
    }));
    return discoveryJsonSuccess(movies, 200);
  }
  const q = searchParams.get('q') || undefined;
  const genre = searchParams.get('genre') || undefined;
  const cinemaId = searchParams.get('cinemaId') || undefined;
  const format = (searchParams.get('format') as MovieFormat) || undefined;
  const date = searchParams.get('date') || undefined;
  const status = (searchParams.get('status') as MovieStatus) || undefined;
  const page = searchParams.get('page') ? parseInt(searchParams.get('page')!, 10) : undefined;
  const limit = searchParams.get('limit') ? parseInt(searchParams.get('limit')!, 10) : undefined;

  const movies = listMovies({ q, genre, cinemaId, format, date, status, page, limit });
  return discoveryJsonSuccess(movies, 200);
}
