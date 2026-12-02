import { handleProfileBffRequest } from '../../../../server/profile-bff.ts';

export async function POST(request: Request): Promise<Response> {
  return handleProfileBffRequest(request, 'profile_password');
}
