import { handleProfileBffRequest } from '../../../server/profile-bff.ts';

export async function GET(request: Request): Promise<Response> {
  return handleProfileBffRequest(request, 'profile_get');
}

export async function PATCH(request: Request): Promise<Response> {
  return handleProfileBffRequest(request, 'profile_patch');
}
