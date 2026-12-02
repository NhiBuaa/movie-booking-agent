import { handleProfileBffRequest } from '../../../../../server/profile-bff.ts';

export async function POST(request: Request): Promise<Response> {
  return handleProfileBffRequest(request, 'email_change_verify_otp');
}
