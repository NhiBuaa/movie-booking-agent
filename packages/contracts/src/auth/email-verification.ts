import { z } from 'zod';

export const EMAIL_VERIFICATION_OTP_LENGTH = 6;
export const EMAIL_VERIFICATION_OTP_TTL_MINUTES = 15;
export const EMAIL_VERIFICATION_OTP_TTL_MS = EMAIL_VERIFICATION_OTP_TTL_MINUTES * 60 * 1000;
export const EMAIL_VERIFICATION_MAX_ATTEMPTS = 5;
export const EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS = 60;
export const EMAIL_VERIFICATION_PURPOSE = 'EMAIL_VERIFICATION' as const;
export const EMAIL_VERIFICATION_OTP_REGEX = /^\d{6}$/;

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UNSUPPORTED_EMAIL_CODE_POINT = /[\p{Cc}\p{Cs}]/u;

export const UNIFIED_VERIFICATION_RESEND_MESSAGE =
  'Nếu địa chỉ email hợp lệ và đủ điều kiện xác minh, mã OTP 6 chữ số mới sẽ được gửi tới hộp thư của bạn.';

export const AUTHENTICATED_VERIFICATION_SENT_MESSAGE =
  'Hệ thống đã tiếp nhận yêu cầu gửi mã OTP 6 chữ số tới hộp thư tài khoản của bạn. Vui lòng kiểm tra hộp thư sau ít giây.';

export const AUTHENTICATED_VERIFICATION_ALREADY_VERIFIED_MESSAGE =
  'Email tài khoản của bạn đã được xác minh trước đó. Bạn có thể tiếp tục đặt vé ngay.';

export const UNIFIED_VERIFICATION_REJECTED_MESSAGE =
  'Mã xác minh không hợp lệ, đã hết hạn hoặc không còn hiệu lực. Vui lòng kiểm tra lại mã hoặc yêu cầu gửi lại mã mới.';

export const UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE =
  'Bạn đã thao tác quá nhiều lần. Vui lòng đợi một lúc trước khi thử lại.';

export const UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE =
  'Hệ thống xác minh email tạm thời gián đoạn. Vui lòng thử lại sau ít phút.';

export const VERIFICATION_USER_MISMATCH_MESSAGE =
  'Địa chỉ email không khớp với tài khoản đang đăng nhập. Vui lòng xác minh bằng email của phiên hiện tại hoặc đăng xuất trước khi xác minh tài khoản khác.';

export const VERIFICATION_UNAUTHENTICATED_SUCCESS_MESSAGE =
  'Email của bạn đã được xác minh thành công. Vui lòng đăng nhập để sử dụng đầy đủ tính năng giữ ghế và đặt vé.';

export const VERIFICATION_AUTHENTICATED_SUCCESS_MESSAGE =
  'Email của bạn đã được xác minh thành công. Phiên đăng nhập hiện tại đã được cập nhật để tiếp tục đặt vé.';

export function normalizeVerificationEmailInput(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidVerificationEmail(raw: string): boolean {
  const normalized = normalizeVerificationEmailInput(raw);
  if (normalized.length < 3 || normalized.length > 254) {
    return false;
  }
  return !UNSUPPORTED_EMAIL_CODE_POINT.test(normalized) && EMAIL_FORMAT_REGEX.test(normalized);
}

/**
 * Strips whitespace, non-breaking spaces, and hyphens from pasted/typed OTP input
 * while preserving leading zeros (e.g. "042-819" -> "042819").
 */
export function normalizeVerificationOtpInput(raw: string): string {
  return raw.replace(/[\s\u00A0-]+/g, '').trim();
}

const ALLOWED_VERIFICATION_RETURN_PATHS = [
  /^\/profile$/,
  /^\/booking\/[A-Za-z0-9._-]+\/seats$/,
  /^\/showtimes\/[A-Za-z0-9._-]+\/seats$/,
];
const SEAT_ROUTE_QUERY_VALIDATORS = {
  showtimeId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  movie: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  movieId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  cinema: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  cinemaId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  time: /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/,
};

export function normalizeSeatRouteQueryValue(
  key: keyof typeof SEAT_ROUTE_QUERY_VALIDATORS,
  value: string | string[] | null | undefined
): string | undefined {
  return typeof value === 'string' && SEAT_ROUTE_QUERY_VALIDATORS[key].test(value)
    ? value
    : undefined;
}

/**
 * Strictly validates relative in-app return paths (`#13`):
 * allows `/profile`, `/booking/<slug>/seats`, and `/showtimes/<id>/seats`,
 * rejects encoded paths/schemes/backslashes/control chars and keeps only recognized seat query values.
 */
export function sanitizeInternalReturnPath(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    /[\u0000-\u001f\u007f\\]/.test(trimmed)
  ) {
    return null;
  }

  const rawPathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (!ALLOWED_VERIFICATION_RETURN_PATHS.some((re) => re.test(rawPathOnly))) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'http://local.cinora');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://local.cinora' || parsed.pathname !== rawPathOnly) return null;

  const allowedKeys: Array<keyof typeof SEAT_ROUTE_QUERY_VALIDATORS> =
    rawPathOnly.startsWith('/booking/')
      ? ['showtimeId', 'cinema', 'cinemaId', 'time']
      : rawPathOnly.startsWith('/showtimes/')
        ? ['movie', 'cinema', 'time', 'movieId', 'cinemaId']
        : [];
  const query = new URLSearchParams();
  for (const key of allowedKeys) {
    const values = parsed.searchParams.getAll(key);
    const value = normalizeSeatRouteQueryValue(key, values.length === 1 ? values[0] : undefined);
    if (value !== undefined) {
      query.set(key, value);
    }
  }
  const search = query.toString();
  return search ? `${parsed.pathname}?${search}` : parsed.pathname;
}

export const VerificationChallengeStatusSchema = z.enum([
  'PENDING',
  'CONSUMED',
  'REVOKED',
  'SUPERSEDED',
]);

export type VerificationChallengeStatus = z.infer<typeof VerificationChallengeStatusSchema>;

export const NotificationDispatchStatusSchema = z.enum([
  'PENDING',
  'SENDING',
  'SENT',
  'DELIVERED',
  'BOUNCED',
  'FAILED_RETRYABLE',
  'CANCELLED',
  'EXHAUSTED',
]);

export type NotificationDispatchStatus = z.infer<typeof NotificationDispatchStatusSchema>;

const verificationEmailSchema = z.string()
  .transform(normalizeVerificationEmailInput)
  .refine(isValidVerificationEmail, {
    message: 'Vui lòng nhập địa chỉ email hợp lệ.',
  });

export const PublicVerificationRequestSchema = z.object({
  email: verificationEmailSchema,
});

export type PublicVerificationRequest = z.infer<typeof PublicVerificationRequestSchema>;

export const PublicVerificationRequestResponseSchema = z.object({
  accepted: z.literal(true),
  message: z.literal(UNIFIED_VERIFICATION_RESEND_MESSAGE),
  cooldownSeconds: z.number().int().positive(),
});

export type PublicVerificationRequestResponse = z.infer<
  typeof PublicVerificationRequestResponseSchema
>;

export const AuthenticatedSendVerificationRequestSchema = z.strictObject({
  email: verificationEmailSchema.optional(),
});

export type AuthenticatedSendVerificationRequest = z.infer<
  typeof AuthenticatedSendVerificationRequestSchema
>;

export const AuthenticatedSendVerificationResponseSchema = z.object({
  sent: z.boolean(),
  alreadyVerified: z.boolean(),
  message: z.string().min(1),
  cooldownSeconds: z.number().int().nonnegative(),
});

export type AuthenticatedSendVerificationResponse = z.infer<
  typeof AuthenticatedSendVerificationResponseSchema
>;

export const VerifyEmailOtpRequestSchema = z.object({
  sessionMode: z.literal('authenticated').optional(),
  email: verificationEmailSchema.optional(),
  otp: z
    .string()
    .transform(normalizeVerificationOtpInput)
    .refine((val) => EMAIL_VERIFICATION_OTP_REGEX.test(val), {
      message: 'Mã OTP phải gồm đúng 6 chữ số.',
    }),
});

export type VerifyEmailOtpRequest = z.infer<typeof VerifyEmailOtpRequestSchema>;

export const VerifyEmailOtpSuccessResponseSchema = z.object({
  verified: z.literal(true),
  sessionMode: z.enum(['unauthenticated', 'authenticated']),
  nextAction: z.enum(['login', 'continue']),
  message: z.string().min(1),
  user: z
    .object({
      id: z.string().min(1),
      emailVerified: z.literal(true),
    })
    .optional(),
});

export type VerifyEmailOtpSuccessResponse = z.infer<typeof VerifyEmailOtpSuccessResponseSchema>;

export const VerificationErrorCodeSchema = z.enum([
  'AUTH_REQUIRED',
  'INVALID_INPUT',
  'EMAIL_VERIFICATION_REJECTED',
  'USER_MISMATCH',
  'RATE_LIMITED',
  'SERVICE_DEGRADED',
]);

export type VerificationErrorCode = z.infer<typeof VerificationErrorCodeSchema>;

export const VerificationErrorResponseSchema = z.object({
  success: z.literal(false),
  error: z.object({
    code: VerificationErrorCodeSchema,
    message: z.string().min(1),
    retryAfterSeconds: z.number().int().positive().optional(),
  }),
});

export type VerificationErrorResponse = z.infer<typeof VerificationErrorResponseSchema>;

export const InternalClaimCheckConsumeRequestSchema = z.object({
  claimId: z.string().uuid(),
  attemptNumber: z.number().int().positive(),
});

export type InternalClaimCheckConsumeRequest = z.infer<
  typeof InternalClaimCheckConsumeRequestSchema
>;

export const InternalClaimCheckConsumeResponseSchema = z.discriminatedUnion('deliver', [
  z.object({
    deliver: z.literal(true),
    toEmail: z.string().email(),
    otp: z.string().regex(EMAIL_VERIFICATION_OTP_REGEX),
    expiresAt: z.iso.datetime(),
  }),
  z.object({
    deliver: z.literal(false),
    reasonCode: z.string().min(1),
  }),
]);

export type InternalClaimCheckConsumeResponse = z.infer<
  typeof InternalClaimCheckConsumeResponseSchema
>;

export const OutboxNotificationClaimCheckEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: z.string().uuid(),
  claimId: z.string().uuid(),
  purpose: z.literal(EMAIL_VERIFICATION_PURPOSE),
  emailVersion: z.number().int().positive(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export type OutboxNotificationClaimCheckEvent = z.infer<
  typeof OutboxNotificationClaimCheckEventSchema
>;
