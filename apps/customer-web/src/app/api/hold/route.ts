import type {
  CreateHoldRequest,
  ReleaseHoldRequest,
} from '@platform/contracts';
import { resolveServerAuthContext, withPrivateNoStore } from '../../../server/auth-context.ts';
import { createSeatHold, releaseSeatHold } from '../../../server/hold-adapter.ts';
import { jsonError, jsonSuccess } from '../../../server/response.ts';

export async function POST(request: Request) {
  const auth = await resolveServerAuthContext(request, 'mutate');
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as CreateHoldRequest;
    if (!body || typeof body !== 'object') {
      return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu yêu cầu không hợp lệ.', 400));
    }

    const result = createSeatHold(body, auth.context);
    if (!result.success) {
      return withPrivateNoStore(jsonError(result.code, result.error, result.status));
    }

    return withPrivateNoStore(jsonSuccess(result.hold, 201, 'Giữ ghế thành công (TTL 5 phút).'));
  } catch {
    return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu JSON yêu cầu không hợp lệ.', 400));
  }
}

export async function DELETE(request: Request) {
  const auth = await resolveServerAuthContext(request, 'read_or_cancel');
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = (await request.json()) as ReleaseHoldRequest;
    if (!body || !body.holdId) {
      return withPrivateNoStore(jsonError('MISSING_HOLD_ID', 'Vui lòng cung cấp mã giữ chỗ (holdId).', 400));
    }

    const result = releaseSeatHold(body.holdId, auth.context.userId);
    if (!result.success) {
      return withPrivateNoStore(jsonError(result.code, result.error, result.status));
    }

    return withPrivateNoStore(jsonSuccess({ released: true }, 200, 'Hủy giữ chỗ thành công.'));
  } catch {
    return withPrivateNoStore(jsonError('BAD_REQUEST', 'Dữ liệu JSON yêu cầu không hợp lệ.', 400));
  }
}
