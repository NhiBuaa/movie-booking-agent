import type { NextRequest } from 'next/server';
import { forwardRecoveryBffRequest } from '../_shared';

export async function POST(request: NextRequest) {
  return forwardRecoveryBffRequest({
    request,
    identityPath: '/api/v1/identity/password-recovery/confirm',
    dispatchKind: 'confirm',
    forwardCookieAndAuth: true,
  });
}
