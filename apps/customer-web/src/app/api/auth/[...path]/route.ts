import { handleAuthFacadeRequest } from '../../../../server/identity-client.ts';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const { path } = await params;
  return handleAuthFacadeRequest(request, { pathSegments: path });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const { path } = await params;
  return handleAuthFacadeRequest(request, { pathSegments: path });
}
