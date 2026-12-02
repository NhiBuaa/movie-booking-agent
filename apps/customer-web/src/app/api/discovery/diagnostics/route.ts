import {
  callOwnerServiceJson,
  discoveryJsonError,
  discoveryJsonSuccess,
  resolveDiscoveryOwnerUrls,
} from '../../../../server/discovery-client.ts';
import {
  queryEdgeDiagnostics,
  type EdgeDiagnosticActor,
} from '../../../../server/discovery-diagnostics.ts';

function parseDiagnosticActor(request: Request): EdgeDiagnosticActor {
  const roleHeader = (request.headers.get('x-diagnostic-actor-role') ?? '').trim();
  const tokenHeader = (request.headers.get('x-diagnostic-export-token') ?? '').trim();
  const allowedRoles = [
    'PROJECT_OWNER',
    'ORGANIZER_ADMIN',
    'CINEMA_STAFF',
    'CUSTOMER',
    'GUEST',
  ] as const;
  const role = allowedRoles.includes(roleHeader as (typeof allowedRoles)[number])
    ? (roleHeader as EdgeDiagnosticActor['role'])
    : 'GUEST';
  return {
    role,
    token: tokenHeader || undefined,
  };
}

export async function GET(request: Request): Promise<Response> {
  const actor = parseDiagnosticActor(request);
  const edgeRes = queryEdgeDiagnostics(actor);
  if (!edgeRes.ok) {
    return discoveryJsonError(
      edgeRes.code,
      edgeRes.status === 401
        ? 'Cần xác thực chủ dự án để truy cập chẩn đoán D-01.'
        : 'Không có quyền truy cập dữ liệu chẩn đoán vận hành D-01.',
      edgeRes.status,
    );
  }

  const urls = resolveDiscoveryOwnerUrls();
  let coreEvents: unknown[] = [];
  if (urls.cinemaCoreUrl) {
    const extraHeaders: Record<string, string> = {
      'x-diagnostic-actor-role': actor.role,
    };
    if (actor.token) {
      extraHeaders['x-diagnostic-export-token'] = actor.token;
    }
    const coreRes = await callOwnerServiceJson<{ events: unknown[] }>(
      urls.cinemaCoreUrl,
      '/internal/discovery/diagnostics',
      {
        method: 'GET',
        diagnosticService: 'cinema-core',
        routeTemplate: '/api/discovery/diagnostics',
        extraHeaders,
      },
    );
    if (coreRes.ok && Array.isArray(coreRes.data?.events)) {
      coreEvents = coreRes.data.events;
    }
  }

  return discoveryJsonSuccess(
    {
      edgeEvents: edgeRes.events,
      coreEvents,
    },
    200,
  );
}
