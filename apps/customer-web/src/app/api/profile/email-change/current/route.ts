import { handleProfileBffRequest } from '../../../../../server/profile-bff.ts';

export async function GET(request: Request): Promise<Response> {
  return handleProfileBffRequest(request, 'email_change_current');
}
