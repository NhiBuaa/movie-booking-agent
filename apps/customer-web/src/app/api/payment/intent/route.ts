import type { CreatePaymentIntentRequest } from '@platform/contracts';
import { resolveServerAuthContext, withPrivateNoStore } from '../../../../server/auth-context.ts';
import { createPaymentIntent } from '../../../../server/order-adapter.ts';
import { jsonError, jsonSuccess } from '../../../../server/response.ts';

export async function POST(request: Request) {
  const auth = await resolveServerAuthContext(request, 'mutate');
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as CreatePaymentIntentRequest;
    if (!body || typeof body !== 'object') {
      return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu yêu cầu thanh toán không hợp lệ.', 400));
    }

    const result = createPaymentIntent(body, auth.context.userId);
    if (!result.success) {
      return withPrivateNoStore(jsonError(result.code, result.error, result.status));
    }

    return withPrivateNoStore(jsonSuccess(result.paymentIntent, 201, 'Khởi tạo thanh toán thành công.'));
  } catch {
    return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu JSON yêu cầu thanh toán không hợp lệ.', 400));
  }
}
