import type { MovieFormat } from '@platform/contracts';
import { getShowtimes } from '../../../server/catalog-adapter.ts';
import { jsonSuccess } from '../../../server/response.ts';

import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
} from '../../../server/discovery-client.ts';

export async function GET(request: Request) {
  const urls = resolveDiscoveryOwnerUrls();
  if (urls.cinemaCoreUrl || urls.strictOwners) {
    if (!urls.cinemaCoreUrl) {
      return discoveryJsonError('CORE_DEGRADED', 'Cinema Core service is not configured.', 503);
    }
    const reqUrl = new URL(request.url);
    const localDate = reqUrl.searchParams.get('localDate') ?? reqUrl.searchParams.get('date') ?? undefined;
    const timeFrom = reqUrl.searchParams.get('timeFrom') ?? undefined;
    const timeTo = reqUrl.searchParams.get('timeTo') ?? undefined;
    if ((timeFrom || timeTo) && !localDate) {
      return discoveryJsonError(
        'VALIDATION_ERROR',
        'Vui lòng chọn ngày chiếu (localDate) trước khi lọc theo khoảng giờ.',
        400,
        { path: ['localDate'] },
      );
    }
    const qs = new URLSearchParams();
    const movieId = reqUrl.searchParams.get('movieId');
    const cinemaId = reqUrl.searchParams.get('cinemaId');
    const format = reqUrl.searchParams.get('format');
    if (movieId) qs.set('movieId', movieId);
    if (cinemaId) qs.set('cinemaId', cinemaId);
    if (localDate) qs.set('localDate', localDate);
    if (timeFrom) qs.set('timeFrom', timeFrom);
    if (timeTo) qs.set('timeTo', timeTo);
    if (format) qs.set('format', format);

    const path = qs.toString() ? `/internal/public/showtimes?${qs.toString()}` : '/internal/public/showtimes';
    const ownerRes = await callOwnerServiceJson<{
      showtimes: Array<Record<string, unknown>>;
      issues?: string[];
    }>(urls.cinemaCoreUrl, path, { method: 'GET', diagnosticService: 'cinema-core' });
    if (!ownerRes.ok) {
      return discoveryJsonError(ownerRes.code, ownerRes.message, ownerRes.status, ownerRes.details);
    }
    const issues = ownerRes.data.issues ?? [];
    if (issues.includes('CATALOG_DEGRADED')) {
      return discoveryJsonError(
        'CATALOG_DEGRADED',
        'Danh mục phim nguồn đang gián đoạn, không thể xác minh lịch chiếu.',
        503,
        { issues },
      );
    }
    const rows = ownerRes.data.showtimes.map((s) => ({
      ...s,
      id: s.showtimeId,
    }));
    return discoveryJsonSuccess(
      rows,
      200,
      issues.length > 0 ? { 'x-discovery-issues': issues.join(',') } : undefined,
    );
  }
  const { searchParams } = new URL(request.url);
  const movieId = searchParams.get('movieId') || undefined;
  const cinemaId = searchParams.get('cinemaId') || undefined;
  const date = searchParams.get('date') || undefined;
  const format = (searchParams.get('format') as MovieFormat) || undefined;
  const status = searchParams.get('status') || undefined;

  const schedules = getShowtimes({ movieId, cinemaId, date, format, status });
  const response = jsonSuccess(schedules);
  response.headers.set('Cache-Control', 'no-store, private');
  return response;
}
