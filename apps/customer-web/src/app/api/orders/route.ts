import type { CreateOrderRequest } from '@platform/contracts';
import { resolveServerAuthContext, withPrivateNoStore } from '../../../server/auth-context.ts';
import { createOrder } from '../../../server/order-adapter.ts';
import { jsonError, jsonSuccess } from '../../../server/response.ts';

export async function POST(request: Request) {
  const auth = await resolveServerAuthContext(request, 'mutate');
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as CreateOrderRequest;
    if (!body || typeof body !== 'object') {
      return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu đơn hàng không hợp lệ.', 400));
    }

    const result = createOrder(body, auth.context);
    if (!result.success) {
      return withPrivateNoStore(jsonError(result.code, result.error, result.status));
    }

    return withPrivateNoStore(jsonSuccess(result.order, 201, 'Khởi tạo đơn hàng thành công.'));
  } catch {
    return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu JSON đơn hàng không hợp lệ.', 400));
  }
}
