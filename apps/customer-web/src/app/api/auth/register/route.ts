import { handleRegisterBffRequest } from '../../../../server/register-bff.ts';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleRegisterBffRequest(request);
}
