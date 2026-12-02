import { z } from 'zod';

/**
 * Planned Zod 4 shared contract for Feature A-02 (009-email-verification).
 * Promoted to packages/contracts/src/auth/email-verification.ts during Phase 1 implementation.
 */

export const EMAIL_VERIFICATION_OTP_LENGTH = 6;
export const EMAIL_VERIFICATION_OTP_TTL_MINUTES = 15;
export const EMAIL_VERIFICATION_MAX_ATTEMPTS = 5;
export const EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS = 60;
export const EMAIL_VERIFICATION_OTP_REGEX = /^\d{6}$/;

export const UNIFIED_VERIFICATION_RESEND_MESSAGE =
  'Nếu địa chỉ email hợp lệ và đủ điều kiện xác minh, mã OTP 6 chữ số mới sẽ được gửi tới hộp thư của bạn.';

export const UNIFIED_VERIFICATION_REJECTED_MESSAGE =
  'Mã xác minh không hợp lệ, đã hết hạn hoặc không còn hiệu lực. Vui lòng kiểm tra lại mã hoặc yêu cầu gửi lại mã mới.';

export const UNIFIED_VERIFICATION_RATE_LIMIT_MESSAGE =
  'Bạn đã thao tác quá nhiều lần. Vui lòng đợi một lúc trước khi thử lại.';

export const UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE =
  'Hệ thống xác minh email tạm thời gián đoạn. Vui lòng thử lại sau ít phút.';

export const VerificationChallengeStatusSchema = z.enum([
  'PENDING',
  'CONSUMED',
  'REVOKED',
  'SUPERSEDED',
]);

export const PublicVerificationRequestSchema = z.object({
  email: z.string().min(1),
});

export const PublicVerificationRequestResponseSchema = z.object({
  accepted: z.literal(true),
  message: z.literal(UNIFIED_VERIFICATION_RESEND_MESSAGE),
  cooldownSeconds: z.number().int().positive(),
});

export const AuthenticatedSendVerificationRequestSchema = z.strictObject({
  email: z.string().min(1).optional(),
});

export const AuthenticatedSendVerificationResponseSchema = z.object({
  sent: z.boolean(),
  alreadyVerified: z.boolean(),
  message: z.string().min(1),
  cooldownSeconds: z.number().int().nonnegative(),
});

export const VerifyEmailOtpRequestSchema = z.object({
  email: z.string().min(1).optional(),
  otp: z.string().min(1),
  sessionMode: z.literal('authenticated').optional(),
});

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

export const PublicVerificationErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'EMAIL_VERIFICATION_REJECTED',
  'RATE_LIMITED',
  'SERVICE_DEGRADED',
]);

export const AuthenticatedVerificationErrorCodeSchema = z.enum([
  'AUTH_REQUIRED',
  'INVALID_INPUT',
  'EMAIL_VERIFICATION_REJECTED',
  'USER_MISMATCH',
  'RATE_LIMITED',
  'SERVICE_DEGRADED',
]);

export const InternalClaimCheckConsumeRequestSchema = z.object({
  claimId: z.string().uuid(),
  attemptNumber: z.number().int().positive(),
});

export const InternalClaimCheckConsumeResponseSchema = z.discriminatedUnion('deliver', [
  z.object({
    deliver: z.literal(true),
    toEmail: z.string().email(),
    otp: z.string().regex(EMAIL_VERIFICATION_OTP_REGEX),
    expiresAt: z.string().datetime(),
  }),
  z.object({
    deliver: z.literal(false),
    reasonCode: z.string().min(1),
  }),
]);
