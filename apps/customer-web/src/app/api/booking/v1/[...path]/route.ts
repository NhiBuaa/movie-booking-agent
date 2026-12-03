import { proxyBookingCoreBffRequest } from '../../../../../server/booking-core-client.ts';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const { path } = await params;
  return proxyBookingCoreBffRequest(request, path);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const { path } = await params;
  return proxyBookingCoreBffRequest(request, path);
}
