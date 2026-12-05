import {
  BOOKING_ERROR_HTTP_STATUS,
  BookingErrorCodeSchema,
  type BookingApiError,
  type BookingErrorCode,
  type BookingRecoveryAction,
  type OperationRef,
} from '@platform/contracts';

export type CoreBookingSuccess<T> = {
  ok: true;
  httpStatus: 200 | 201 | 202;
  data: T;
};

export type CoreBookingFailure = {
  ok: false;
  httpStatus: 400 | 401 | 403 | 404 | 409 | 410 | 503;
  error: BookingApiError;
};

export type CoreBookingResult<T> = CoreBookingSuccess<T> | CoreBookingFailure;

const DEFAULT_RECOVERY_BY_CODE: Readonly<Record<BookingErrorCode, { retryable: boolean; nextAction: BookingRecoveryAction }>> = {
  INVALID_INPUT: { retryable: false, nextAction: 'FIX_INPUT' },
  INVALID_OPERATION_ID: { retryable: false, nextAction: 'FIX_INPUT' },
  INVALID_CONFIRMATION_ID: { retryable: false, nextAction: 'FIX_INPUT' },
  SWEETBOX_INCOMPLETE_PAIR: { retryable: false, nextAction: 'FIX_INPUT' },
  SEAT_SELECTION_LIMIT_EXCEEDED: { retryable: false, nextAction: 'FIX_INPUT' },
  INVALID_SEAT_FOR_SHOWTIME: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  INVALID_AUTH_CLAIM: { retryable: false, nextAction: 'SIGN_IN' },
  SESSION_REVOKED: { retryable: false, nextAction: 'SIGN_IN' },
  AUTH_REQUIRED: { retryable: false, nextAction: 'SIGN_IN' },
  EMAIL_VERIFICATION_REQUIRED: { retryable: false, nextAction: 'VERIFY_EMAIL' },
  ACCOUNT_PENDING_CLOSURE: { retryable: false, nextAction: 'NONE' },
  RESOURCE_FORBIDDEN: { retryable: false, nextAction: 'NONE' },
  SHOWTIME_NOT_FOUND: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  ORDER_NOT_FOUND: { retryable: false, nextAction: 'NONE' },
  OPERATION_NOT_FOUND: { retryable: false, nextAction: 'RETRY_LATER' },
  QUOTE_NOT_FOUND: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  SEATS_UNAVAILABLE: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  SEAT_MAINTENANCE: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  ACTIVE_HOLD_EXISTS: { retryable: false, nextAction: 'CONTINUE_ACTIVE_HOLD_OR_RELEASE' },
  SHOWTIME_NOT_BOOKABLE: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  HOLD_EXPIRED: { retryable: false, nextAction: 'REFRESH_SNAPSHOT' },
  QUOTE_STALE: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  QUOTE_CONSUMED: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  QUOTE_EXPIRED: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  CONFIRMATION_ALREADY_BOUND: { retryable: false, nextAction: 'POLL_OPERATION' },
  ORDER_REVISION_CHANGED: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  COMBO_UNAVAILABLE: { retryable: false, nextAction: 'SWITCH_OR_DROP_COMBO' },
  VOUCHER_UNAVAILABLE: { retryable: false, nextAction: 'SWITCH_OR_DROP_VOUCHER' },
  PURCHASE_LOCKED: { retryable: false, nextAction: 'POLL_OPERATION' },
  OPERATION_MISMATCH: { retryable: false, nextAction: 'NONE' },
  OPERATION_WINDOW_ELAPSED: { retryable: false, nextAction: 'REQUOTE_AND_CONFIRM' },
  AUTH_VERIFICATION_DEGRADED: { retryable: true, nextAction: 'RETRY_LATER' },
  AUDIT_SOURCE_UNAVAILABLE: { retryable: true, nextAction: 'RETRY_LATER' },
  BOOKING_TEMPORARILY_UNAVAILABLE: { retryable: true, nextAction: 'RETRY_LATER' },
};

export function buildBookingErrorResult(params: {
  code: BookingErrorCode;
  message: string;
  retryable?: boolean;
  nextAction?: BookingRecoveryAction;
  operationRef?: OperationRef | null;
  serverTime?: Date;
}): CoreBookingFailure {
  const defaults = DEFAULT_RECOVERY_BY_CODE[params.code];
  const httpStatus = BOOKING_ERROR_HTTP_STATUS[params.code];
  return {
    ok: false,
    httpStatus,
    error: {
      code: params.code,
      message: params.message,
      httpStatus,
      retryable: params.retryable ?? defaults.retryable,
      nextAction: params.nextAction ?? defaults.nextAction,
      operationRef: params.operationRef ?? null,
      serverTime: (params.serverTime ?? new Date()).toISOString(),
    },
  };
}

export function mapGuardDenialToBookingError(
  rawCode: string,
  serverTime?: Date
): CoreBookingFailure {
  const normalized = rawCode === 'ACCOUNT_ACTION_RESTRICTED'
    ? 'ACCOUNT_PENDING_CLOSURE'
    : rawCode === 'FORBIDDEN'
      ? 'RESOURCE_FORBIDDEN'
      : rawCode;

  const parsed = BookingErrorCodeSchema.safeParse(normalized);
  const code: BookingErrorCode = parsed.success ? parsed.data : 'INVALID_AUTH_CLAIM';

  const messages: Partial<Record<BookingErrorCode, string>> = {
    INVALID_AUTH_CLAIM: 'Thông tin xác thực phiên làm việc không hợp lệ hoặc đã hết hạn.',
    SESSION_REVOKED: 'Phiên đăng nhập đã bị thu hồi. Vui lòng đăng nhập lại.',
    AUTH_REQUIRED: 'Vui lòng đăng nhập để thực hiện thao tác đặt vé.',
    EMAIL_VERIFICATION_REQUIRED: 'Tài khoản cần xác minh email trước khi thực hiện thao tác này.',
    ACCOUNT_PENDING_CLOSURE: 'Tài khoản đang trong trạng thái chờ đóng, không thể tạo hoặc sửa đơn mới.',
    RESOURCE_FORBIDDEN: 'Bạn không có quyền truy cập tài nguyên này.',
    AUTH_VERIFICATION_DEGRADED: 'Hệ thống xác thực phiên đang tạm thời quá tải, vui lòng thử lại sau.',
  };

  return buildBookingErrorResult({
    code,
    message: messages[code] ?? 'Không thể xác thực quyền thao tác đặt vé.',
    serverTime,
  });
}

export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    return trimmed.slice(7).trim();
  }
  return trimmed.length > 0 ? trimmed : null;
}
