import { handleVerifyEmailOtpBff } from '../../../../../server/verification-bff.ts';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleVerifyEmailOtpBff(request);
}
