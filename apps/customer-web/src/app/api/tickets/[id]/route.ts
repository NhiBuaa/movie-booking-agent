import { resolveServerAuthContext, withPrivateNoStore } from '../../../../server/auth-context.ts';
import { getTicketResult } from '../../../../server/order-adapter.ts';
import { jsonError, jsonSuccess } from '../../../../server/response.ts';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await resolveServerAuthContext(request, 'read_or_cancel');
  if (!auth.ok) {
    return auth.response;
  }

  const { id } = await context.params;
  const result = getTicketResult(id, auth.context.userId);

  if (!result.success) {
    return withPrivateNoStore(jsonError(result.code, result.error, result.status));
  }

  return withPrivateNoStore(jsonSuccess(result.ticket));
}
