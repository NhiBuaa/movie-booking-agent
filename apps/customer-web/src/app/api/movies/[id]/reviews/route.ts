import {
  PublicReviewsPageSchema,
  type DiscoveryMovieDetailDto,
  type PublicReviewsPage,
} from '@platform/contracts';
import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
  resolveDiscoveryScope,
} from '../../../../../server/discovery-client.ts';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  const urls = resolveDiscoveryOwnerUrls();

  if (!urls.communityServiceUrl) {
    return discoveryJsonError(
      'COMMUNITY_DEGRADED',
      'Dịch vụ đánh giá cộng đồng chưa được kết nối.',
      503,
    );
  }

  const scope = await resolveDiscoveryScope(request);
  let targetMovieId = id;

  // Always verify publication status with Catalog when configured so unpublished movie reviews cannot leak
  if (urls.catalogServiceUrl) {
    const movieRes = await callOwnerServiceJson<{ movie: DiscoveryMovieDetailDto }>(
      urls.catalogServiceUrl,
      `/internal/public/movies/${encodeURIComponent(id)}`,
      { method: 'GET', scope, diagnosticService: 'catalog-service', timeoutMs: 1_500 },
    );
    if (movieRes.ok && movieRes.data?.movie?.movieId) {
      targetMovieId = movieRes.data.movie.movieId;
    } else if (!movieRes.ok && movieRes.status === 404) {
      return discoveryJsonError(
        'MOVIE_NOT_FOUND',
        'Phim không tồn tại hoặc không còn phát hành.',
        404,
      );
    } else {
      return discoveryJsonError(
        'CATALOG_DEGRADED',
        'Không thể xác minh trạng thái phát hành phim từ Catalog.',
        503,
      );
    }
  }

  const reqUrl = new URL(request.url);
  const qs = new URLSearchParams();
  const limit = reqUrl.searchParams.get('limit');
  const cursor = reqUrl.searchParams.get('cursor');
  if (limit) qs.set('limit', limit);
  if (cursor) qs.set('cursor', cursor);

  const path = qs.toString()
    ? `/internal/public/movies/${encodeURIComponent(targetMovieId)}/reviews?${qs.toString()}`
    : `/internal/public/movies/${encodeURIComponent(targetMovieId)}/reviews`;

  const revRes = await callOwnerServiceJson<PublicReviewsPage>(
    urls.communityServiceUrl,
    path,
    {
      method: 'GET',
      scope,
      diagnosticService: 'community-service',
      timeoutMs: 2_000,
    },
  );

  if (!revRes.ok) {
    return discoveryJsonError(
      revRes.unavailable ? 'COMMUNITY_DEGRADED' : revRes.code,
      'Tạm thời không tải được đánh giá cộng đồng.',
      revRes.status,
    );
  }

  const parsed = PublicReviewsPageSchema.safeParse(revRes.data);
  if (!parsed.success) {
    return discoveryJsonError(
      'COMMUNITY_DEGRADED',
      'Dữ liệu đánh giá cộng đồng không hợp lệ.',
      503,
    );
  }

  return discoveryJsonSuccess(parsed.data, 200);
}
