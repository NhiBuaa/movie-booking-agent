/**
 * A-05 Password Recovery Contract Definitions (v0.4.0 — Email 6-Digit OTP + 3-Step Flow)
 *
 * Path: docs/05-specs/008-password-recovery/contracts/password-recovery.contract.ts
 * Target Package: packages/contracts/src/auth/password-recovery.ts (sau khi duyệt Plan & cấp quyền triển khai)
 *
 * Ràng buộc kỹ thuật & kiến trúc:
 * - Constitution v2.0.1 Nguyên tắc III & ADR-0014: Wire Schemas thuần túy cấu trúc bằng Zod 4,
 *   sử dụng cú pháp `{ error: '...' }`, tương thích 100% `z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })`
 *   để sinh Pydantic v2 cho Python Agent. Tuyệt đối KHÔNG gọi `.trim()`, `.toLowerCase()`, `.normalize()`, `.email()`
 *   hoặc `.refine()` trong Wire Schema.
 * - Reuse CANONICAL_EMAIL_REGEX từ 007-customer-registration để 100% email hợp lệ ở A-01 / A-03 / A-05 đồng nhất.
 * - Q2 (spec v0.4.0): Mã OTP 6 chữ số (giữ số `0` ở đầu ở dạng chuỗi, lưu HMAC-SHA-256 + `PASSWORD_RECOVERY_OTP_HMAC_KEY`),
 *   hiệu lực 15 phút, tối đa 5 lần sai mỗi OTP, xác thực Bước 2 sinh bằng chứng dùng 1 lần `resetGrantToken` (256-bit, 5 phút)
 *   truyền qua HTTPS JSON vào React RAM (0 Set-Cookie, 0 lưu disk/storage/URL) cho Bước 3 `POST /confirm`.
 * - PWD-002: Chuẩn hóa NFC CẢ HAI chuỗi mật khẩu (newPassword & confirmPassword) tại Application Layer,
 *   GIỮ NGUYÊN khoảng trắng đầu/cuối và phân biệt chữ hoa/chữ thường khi so khớp và kiểm tra độ dài 15–128 code points.
 * - PWD-004 (Fail-secure & Tách Validator): Tách riêng `validateResetPasswordPairClient` (UX, không blocklist)
 *   khỏi `validateResetPasswordPairServer` (tham số `checkBlocklist` BẮT BUỘC; thiếu/lỗi nguồn -> 503 SERVICE_UNAVAILABLE).
 * - FR-003 (Anti-enumeration): Đồng nhất trên CẢ Bước 1 (`accepted` 200) LẪN Bước 2 (`verify-otp` 400 / 503 / 429).
 * - NFR-SEC-01 §9.14.11–15 & NFR-SEC-02: Sự kiện `USER_SESSIONS_REVOKED`, `SECURITY_EMAIL_DISPATCH_REQUESTED`,
 *   và `MandatoryAuditEventSchema` không chứa mật khẩu, OTP thô, `resetGrantToken` hay email/IP/User-Agent thô; tách cô lập phiên BFF.
 */

import { z } from 'zod';
import {
  CANONICAL_EMAIL_REGEX,
  InternalForwardingErrorResponseSchema,
} from './registration.ts';

// ============================================================================
// 1. Canonical Email Rule & OTP Parameters (Đồng bộ A-01 / A-03 / spec v0.4.0)
// ============================================================================

export { CANONICAL_EMAIL_REGEX, InternalForwardingErrorResponseSchema };

export const OTP_CODE_LENGTH = 6 as const;
export const OTP_TTL_MINUTES = 15 as const;
export const OTP_MAX_FAILED_ATTEMPTS = 5 as const;
export const OTP_DEDUP_WINDOW_HOURS = 24 as const;
export const OTP_DEDUP_MAX_GENERATION_RETRIES = 8 as const;
export const CORE_WATERMARK_POLL_SECONDS = 10 as const;
export const CORE_HEARTBEAT_STALE_SECONDS = 15 as const;
export const RESET_GRANT_TTL_MINUTES = 5 as const;
export const OTP_CODE_REGEX = /^\d{6}$/;
export const RESET_GRANT_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;

export const VerifyIntakeMarkerStatusSchema = z.enum([
  'RECEIVED',
  'PROCESSING_OTP',
  'RESOLVED',
  'QUARANTINED',
]);
export type VerifyIntakeMarkerStatus = z.infer<typeof VerifyIntakeMarkerStatusSchema>;

export const VerifyIntakeResolutionOutcomeSchema = z.enum([
  'INVALID_SYNTAX',
  'NO_ACTIVE_CYCLE',
  'WRONG_OTP_RECORDED',
  'ATTEMPTS_EXCEEDED_REVOKED',
  'OTP_VERIFIED_GRANT_ISSUED',
  'REJECTED_NON_ATTEMPT_CAUSE',
  'RECONCILED_REVOKED_UNCERTAIN',
  'RECONCILED_EXPIRED',
]);
export type VerifyIntakeResolutionOutcome = z.infer<typeof VerifyIntakeResolutionOutcomeSchema>;

export const UNIFIED_RECOVERY_ACCEPTED_MESSAGE =
  'Yêu cầu khôi phục mật khẩu đã được tiếp nhận. Nếu địa chỉ email hợp lệ và đủ điều kiện, mã xác thực OTP gồm 6 chữ số dùng một lần sẽ được gửi đến hộp thư của bạn.';

export const PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE =
  'Mật khẩu đã được đặt lại thành công. Toàn bộ phiên đăng nhập trước đó của tài khoản này trên hệ thống danh tính đã được đăng xuất; vui lòng đăng nhập lại bằng mật khẩu mới.';

export const RESEND_COOLDOWN_SECONDS = 60 as const;

// ============================================================================
// 2. Wire Schemas (Pure Structural - Safe for z.toJSONSchema Draft-07)
// ============================================================================

/** Request gửi mã OTP 6 chữ số qua Email (Bước 1) */
export const PasswordRecoveryRequestSchema = z.object({
  email: z
    .string({ error: 'Vui lòng nhập địa chỉ email.' })
    .min(1, { error: 'Địa chỉ email không được để trống.' })
    .max(254, { error: 'Địa chỉ email thô không được vượt quá 254 ký tự.' }),
});
export type PasswordRecoveryRequest = z.infer<typeof PasswordRecoveryRequestSchema>;

/** Request bấm "Gửi lại mã OTP" chủ động phát hành OTP mới (vô hiệu OTP & grant cũ sang SUPERSEDED) */
export const PasswordRecoveryResendSchema = PasswordRecoveryRequestSchema;
export type PasswordRecoveryResendRequest = z.infer<typeof PasswordRecoveryResendSchema>;

/** Request xác thực mã OTP 6 chữ số (Bước 2 -> Tiêu thụ OTP và cấp resetGrantToken 5 phút cho Bước 3) */
export const PasswordRecoveryVerifyOtpRequestSchema = z.object({
  email: z
    .string({ error: 'Vui lòng nhập địa chỉ email.' })
    .min(1, { error: 'Địa chỉ email không được để trống.' })
    .max(254, { error: 'Địa chỉ email thô không được vượt quá 254 ký tự.' }),
  otpCode: z
    .string({ error: 'Vui lòng nhập mã xác thực OTP gồm 6 chữ số.' })
    .min(1, { error: 'Mã OTP không được để trống.' })
    .max(16, { error: 'Độ dài mã OTP vượt giới hạn cho phép.' }),
});
export type PasswordRecoveryVerifyOtpRequest = z.infer<typeof PasswordRecoveryVerifyOtpRequestSchema>;

/** Request xác nhận đặt mật khẩu mới (Bước 3 -> Tiêu thụ resetGrantToken dùng 1 lần) */
export const PasswordRecoveryConfirmRequestSchema = z.object({
  resetGrantToken: z
    .string({ error: 'Thiếu bằng chứng xác thực OTP cho Bước 3.' })
    .min(1, { error: 'Bằng chứng xác thực OTP không được để trống.' })
    .max(256, { error: 'Độ dài bằng chứng xác thực vượt giới hạn cho phép.' }),
  newPassword: z
    .string({ error: 'Vui lòng nhập mật khẩu mới.' })
    .min(1, { error: 'Mật khẩu mới không được để trống.' })
    .max(1024, { error: 'Chuỗi mật khẩu mới vượt giới hạn an toàn truyền tải (tối đa 1024 ký tự).' }),
  confirmPassword: z
    .string({ error: 'Vui lòng nhập lại mật khẩu mới để xác nhận.' })
    .min(1, { error: 'Xác nhận mật khẩu mới không được để trống.' })
    .max(1024, { error: 'Chuỗi xác nhận mật khẩu vượt giới hạn an toàn truyền tải (tối đa 1024 ký tự).' }),
});
export type PasswordRecoveryConfirmRequest = z.infer<typeof PasswordRecoveryConfirmRequestSchema>;

// ============================================================================
// 3. Application Layer Normalization & Policy Validation (PWD-001…PWD-004, OTP)
// ============================================================================

export type PasswordRecoveryDomainErrorCode =
  | 'INVALID_EMAIL_FORMAT'
  | 'INVALID_OTP_FORMAT'
  | 'INVALID_RESET_GRANT_FORMAT'
  | 'PASSWORD_CONFIRM_MISMATCH'
  | 'PWD_LENGTH_INVALID'
  | 'PASSWORD_IN_BLOCKLIST';

export class PasswordRecoveryDomainError extends Error {
  readonly code: PasswordRecoveryDomainErrorCode;

  constructor(code: PasswordRecoveryDomainErrorCode, message: string) {
    super(message);
    this.name = 'PasswordRecoveryDomainError';
    this.code = code;
  }
}

export class PasswordRecoverySystemError extends Error {
  readonly code: 'SERVICE_UNAVAILABLE' | 'INTERNAL_ERROR';

  constructor(code: 'SERVICE_UNAVAILABLE' | 'INTERNAL_ERROR', message: string) {
    super(message);
    this.name = 'PasswordRecoverySystemError';
    this.code = code;
  }
}

export function normalizeAndValidateRecoveryEmail(raw: PasswordRecoveryRequest): { email: string } {
  const normalizedEmail = raw.email.trim().toLowerCase();
  if (!CANONICAL_EMAIL_REGEX.test(normalizedEmail) || normalizedEmail.length > 254) {
    throw new PasswordRecoveryDomainError(
      'INVALID_EMAIL_FORMAT',
      'Vui lòng nhập địa chỉ email hợp lệ (ví dụ: ten@domain.com).'
    );
  }
  return { email: normalizedEmail };
}

/**
 * Chuẩn hóa & kiểm định mã OTP 6 chữ số ở Application Layer.
 * Giữ nguyên số `0` ở đầu dưới dạng chuỗi (ví dụ `'012345'`); không ép kiểu số.
 * Lỗi định dạng thuần bị chặn ngay mà không tiêu tốn lượt thử của mã OTP đang chờ.
 */
export function normalizeAndValidateOtpCode(rawOtp: string): string {
  const normalizedOtp = rawOtp.trim();
  if (!OTP_CODE_REGEX.test(normalizedOtp)) {
    throw new PasswordRecoveryDomainError(
      'INVALID_OTP_FORMAT',
      'Mã OTP phải gồm đúng 6 chữ số (ví dụ: 012345).'
    );
  }
  return normalizedOtp;
}

/**
 * Chuẩn hóa & kiểm định cấu trúc bằng chứng `resetGrantToken` (Bước 2 -> Bước 3) ở Application Layer.
 */
export function normalizeAndValidateResetGrantToken(rawGrantToken: string): string {
  const normalizedGrant = rawGrantToken.trim();
  if (!RESET_GRANT_TOKEN_REGEX.test(normalizedGrant)) {
    throw new PasswordRecoveryDomainError(
      'INVALID_RESET_GRANT_FORMAT',
      'Phiên xác nhận đặt lại mật khẩu cho Bước 3 không hợp lệ hoặc đã hết hạn. Vui lòng thực hiện lại xác thực OTP.'
    );
  }
  return normalizedGrant;
}

/**
 * Định dạng UTC thống nhất (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`) kèm kiểm lịch & năm nhuận thật (`M5`).
 * Loại bỏ các ngày bất hợp lệ như `2026-02-29` (không nhuận), `2026-02-30`, `2026-13-01` hoặc giờ >= 24.
 */
export const STRICT_ISO_UTC_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

export function parseStrictIsoUtcTimestamp(raw: string): string | null {
  const match = STRICT_ISO_UTC_TIMESTAMP_REGEX.exec(raw);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const msStr = match[7] ? match[7].padEnd(3, '0') : '000';
  const millisecond = Number(msStr);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second ||
    dt.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }

  return dt.toISOString();
}

export function isValidStrictIsoUtcTimestamp(raw: string): boolean {
  return parseStrictIsoUtcTimestamp(raw) !== null;
}

/**
 * Helper dùng chung chuẩn hóa NFC hai ô mật khẩu và kiểm tra PWD-001/002/003.
 * KHÔNG trim khoảng trắng đầu/cuối; giữ nguyên hoa/thường.
 */
function validateNormalizedResetPairBase(
  newPasswordRaw: string,
  confirmPasswordRaw: string
): { normalizedPasswordNfc: string } {
  const nfcNew = newPasswordRaw.normalize('NFC');
  const nfcConfirm = confirmPasswordRaw.normalize('NFC');

  if (nfcNew !== nfcConfirm) {
    throw new PasswordRecoveryDomainError(
      'PASSWORD_CONFIRM_MISMATCH',
      'Mật khẩu xác nhận không khớp với mật khẩu mới.'
    );
  }

  const codePointLength = Array.from(nfcNew).length;
  if (codePointLength < 15 || codePointLength > 128) {
    throw new PasswordRecoveryDomainError(
      'PWD_LENGTH_INVALID',
      'Mật khẩu mới phải có độ dài từ 15 đến 128 ký tự (sau khi chuẩn hóa Unicode NFC).'
    );
  }

  return { normalizedPasswordNfc: nfcNew };
}

/**
 * Validator UX dùng riêng ở Client (Customer Web / Customer Mobile).
 * Chỉ kiểm tra so khớp NFC + độ dài 15..128 code points; không chứa bộ kiểm blocklist máy chủ.
 */
export function validateResetPasswordPairClient(
  newPasswordRaw: string,
  confirmPasswordRaw: string
): { normalizedPasswordNfc: string } {
  return validateNormalizedResetPairBase(newPasswordRaw, confirmPasswordRaw);
}

/**
 * Validator BẮT BUỘC ở Máy chủ Identity (`POST /confirm`).
 * Tham số `checkBlocklist` KHÔNG tùy chọn: thiếu hoặc lỗi nguồn -> ném 503 `SERVICE_UNAVAILABLE` (fail-secure,
 * giữ nguyên mật khẩu cũ và giữ bằng chứng bước 3 ở trạng thái `ACTIVE`).
 */
export function validateResetPasswordPairServer(
  newPasswordRaw: string,
  confirmPasswordRaw: string,
  checkBlocklist: (nfcLowerPassword: string) => boolean
): { normalizedPasswordNfc: string } {
  if (typeof checkBlocklist !== 'function') {
    throw new PasswordRecoverySystemError(
      'SERVICE_UNAVAILABLE',
      'Bộ kiểm tra danh sách mật khẩu phổ biến tại máy chủ chưa sẵn sàng. Vui lòng thử lại sau.'
    );
  }

  const { normalizedPasswordNfc } = validateNormalizedResetPairBase(
    newPasswordRaw,
    confirmPasswordRaw
  );

  let matchedBlocklist = false;
  try {
    matchedBlocklist = checkBlocklist(normalizedPasswordNfc.toLowerCase());
  } catch {
    throw new PasswordRecoverySystemError(
      'SERVICE_UNAVAILABLE',
      'Hệ thống tạm thời không thể xác minh an toàn mật khẩu mới. Mật khẩu hiện tại và phiên khôi phục của bạn vẫn được giữ nguyên.'
    );
  }

  if (matchedBlocklist) {
    throw new PasswordRecoveryDomainError(
      'PASSWORD_IN_BLOCKLIST',
      'Mật khẩu này quá phổ biến hoặc từng bị lộ. Vui lòng chọn mật khẩu khác an toàn hơn.'
    );
  }

  return { normalizedPasswordNfc };
}

// ============================================================================
// 4. Public HTTP Response Schemas
// ============================================================================

/** Phản hồi tiếp nhận trung tính (HTTP 200 OK — Anti-enumeration 4 chiều) */
export const PasswordRecoveryAcceptedResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
  cooldownSeconds: z.literal(RESEND_COOLDOWN_SECONDS),
});
export type PasswordRecoveryAcceptedResponse = z.infer<typeof PasswordRecoveryAcceptedResponseSchema>;

/**
 * Phản hồi xác thực OTP 6 chữ số thành công tại Bước 2 (HTTP 200 OK, ZERO Set-Cookie).
 * Cấp `resetGrantToken` (32 bytes = 256 bits CSPRNG, hiệu lực 5 phút) qua HTTPS JSON;
 * Web/Mobile chỉ giữ `resetGrantToken` trong React RAM state ở Bước 3, cấm lưu URL/Cookie/Storage/MMKV/disk.
 */
export const PasswordRecoveryVerifyOtpResponseSchema = z.object({
  success: z.literal(true),
  verified: z.literal(true),
  resetGrantToken: z.string(),
  grantExpiresAt: z.string(),
});
export type PasswordRecoveryVerifyOtpResponse = z.infer<typeof PasswordRecoveryVerifyOtpResponseSchema>;

/**
 * Phản hồi NỘI BỘ từ Identity Service -> Web BFF / Mobile Gateway cho Bước 3 `POST /confirm` (`H3`).
 * Khai báo tách biệt hoàn toàn khỏi schema công khai: mang cờ `revokedClientSessionMatched` BẮT BUỘC
 * (`true` chỉ khi signed cookie / token gửi lên khớp dòng bị `DELETE sessions ... RETURNING id, token` xóa).
 */
export const InternalIdentityConfirmResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
  identityPasswordUpdated: z.literal(true),
  identitySessionsRevoked: z.literal(true),
  coreSyncStatus: z.literal('PENDING_PROPAGATION'),
  nextStep: z.literal('SIGN_IN_REQUIRED'),
  revokedClientSessionMatched: z.boolean(),
});
export type InternalIdentityConfirmResponse = z.infer<typeof InternalIdentityConfirmResponseSchema>;

/**
 * Phản hồi CÔNG KHAI đặt lại mật khẩu thành công tại Bước 3 (HTTP 200 OK, ZERO Set-Cookie — kể cả không phát Max-Age=0).
 * Web BFF / Mobile Gateway ánh xạ tường minh `revokedClientSessionMatched -> currentClientSessionInvalidated` (BẮT BUỘC boolean).
 * Web/Mobile chụp `(confirmSendAuthGen, confirmSendSubject, confirmSendSid)` trước khi gửi `confirm`, đối chiếu
 * bằng read thuần `authClient.getSession()` (`no-store`, KHÔNG gọi `store.refresh()` trong fence) đúng hợp đồng `006`,
 * phối hợp khóa `AUTH_LOCK_NAME` dùng chung với `signIn`/`logout-current`/`refresh` khi có Web Locks, và khi thiếu
 * chỉ khóa/dọn dữ liệu theo đúng `SID` cũ hoặc hoãn dọn cấp tài khoản kèm kiểm lại `(gen, subject, sid)` trước lúc dọn.
 */
export const PasswordRecoveryConfirmResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
  identityPasswordUpdated: z.literal(true),
  identitySessionsRevoked: z.literal(true),
  coreSyncStatus: z.literal('PENDING_PROPAGATION'),
  nextStep: z.literal('SIGN_IN_REQUIRED'),
  currentClientSessionInvalidated: z.boolean(),
});
export type PasswordRecoveryConfirmResponse = z.infer<typeof PasswordRecoveryConfirmResponseSchema>;

/** Hằng số vòng đời OTP / Claim Check & trần đề xuất giữ metadata sau hết hạn/thu hồi (PO + Security/Data Governance chốt) */
export const CLAIM_CHECK_OTP_TTL_MINUTES = OTP_TTL_MINUTES;
export const CLAIM_CHECK_MAX_ATTEMPTS = 5 as const;
export const CLAIM_CHECK_METADATA_RETENTION_PROPOSED_MINUTES_AFTER_EXPIRY = 60 as const;

/** Mã lỗi nghiệp vụ nguồn hợp lệ của Claim Check (CHỈ HTTP 410 GONE khớp schema mới được hủy intent trước hạn) */
export const ClaimCheckInvalidationErrorSchema = z.object({
  success: z.literal(false),
  code: z.enum(['CLAIM_INVALIDATED', 'CLAIM_EXPIRED']),
  message: z.string(),
});
export type ClaimCheckInvalidationError = z.infer<typeof ClaimCheckInvalidationErrorSchema>;

/** Mã lỗi HTTP 404 có cấu trúc của Owner API sau khi metadata 410 đã bị xóa cứng (phân biệt 404 HTML route miss) */
export const ClaimCheckPurgedOrUnknownErrorSchema = z.object({
  success: z.literal(false),
  code: z.literal('CLAIM_PURGED_OR_UNKNOWN'),
  message: z.string(),
});
export type ClaimCheckPurgedOrUnknownError = z.infer<typeof ClaimCheckPurgedOrUnknownErrorSchema>;

export function isClaimCheckSourceInvalidation(httpStatus: number, rawBody: unknown): boolean {
  if (httpStatus !== 410) return false;
  return ClaimCheckInvalidationErrorSchema.safeParse(rawBody).success;
}

export const PasswordRecoveryClientErrorCodeSchema = z.enum([
  'INVALID_EMAIL_FORMAT',
  'INVALID_OTP_FORMAT',
  'INVALID_OR_EXPIRED_OTP',
  'INVALID_OR_EXPIRED_RESET_GRANT',
  'PASSWORD_CONFIRM_MISMATCH',
  'PWD_LENGTH_INVALID',
  'PASSWORD_IN_BLOCKLIST',
  'RATE_LIMIT_EXCEEDED',
]);

export const PasswordRecoveryClientErrorResponseSchema = z.object({
  success: z.literal(false),
  code: PasswordRecoveryClientErrorCodeSchema,
  message: z.string(),
});

export const PasswordRecoverySystemErrorResponseSchema = z.object({
  success: z.literal(false),
  code: z.enum([
    'INTERNAL_ERROR',
    'SERVICE_UNAVAILABLE',
    'AUDIT_PERSISTENCE_UNAVAILABLE',
    'AUTH_VERIFICATION_DEGRADED',
  ]),
  message: z.string(),
});

// ============================================================================
// 5. Internal Service, Outbox Event & Audit Contracts (Zero PII / Secrets)
// ============================================================================

/** Sự kiện phát lên Kafka từ Identity Outbox -> Notification (Claim Check thuần túy) */
export const SecurityEmailDispatchRequestedEventSchema = z.object({
  eventId: z.string(),
  eventType: z.literal('SECURITY_EMAIL_DISPATCH_REQUESTED'),
  eventVersion: z.literal('v1'),
  timestamp: z.string(),
  data: z.object({
    claimId: z.string(),
    referenceId: z.string(),
    purpose: z.literal('PASSWORD_RESET'),
    sourceService: z.literal('IDENTITY'),
    expiresAt: z.string(),
  }),
});

/** Định danh người gửi đóng băng theo profile + templateVersion (chống lệch sender/brand khi rollout deploy) */
export const ClaimCheckSenderIdentitySchema = z.object({
  profile: z.literal('SECURITY_AUTH_NOREPLY'),
  from: z.string().min(1),
  replyTo: z.string().min(1).nullable(),
  brandName: z.string().min(1),
});
export type ClaimCheckSenderIdentity = z.infer<typeof ClaimCheckSenderIdentitySchema>;

/**
 * Phản hồi nội bộ HTTPS Claim Check (Identity -> Notification trong RAM; đóng băng mọi đầu vào render email OTP).
 * Notification BẮT BUỘC gọi lại endpoint này trên MỖI lượt thử 1..5 và không lưu cache nội dung giải mã qua lượt.
 */
export const ClaimCheckPayloadFetchResponseSchema = z.object({
  claimId: z.string(),
  purpose: z.literal('PASSWORD_RESET'),
  templateVersion: z.literal('v1'),
  senderIdentity: ClaimCheckSenderIdentitySchema,
  recipientEmail: z.string(),
  otpCode: z.string(),
  userName: z.string(),
  issuedAt: z.string(),
  expiresAt: z.string(),
});

/**
 * H2 — Chuẩn biểu diễn ổn định và MAC có phiên bản + Key ID ngoài DB cho payload gửi Resend tại Notification.
 * Cấm tuyệt đối dùng bare `SHA-256` cho payload có chứa mã OTP 6 chữ số (dễ bị vét cạn $10^6$ nếu lộ DB Notification).
 */
export const NOTIFICATION_PAYLOAD_MAC_VERSION = 'hmac-sha256-v1' as const;
export const NOTIFICATION_PAYLOAD_MAC_KEYS_ENV_NAME = 'NOTIFICATION_PAYLOAD_MAC_KEYS' as const;
export const NOTIFICATION_MAC_KEY_MIN_RETENTION_MINUTES = 120 as const;

export const CanonicalNotificationDispatchInputSchema = z.object({
  purpose: z.literal('PASSWORD_RESET'),
  templateVersion: z.literal('v1'),
  idempotencyKey: z.string().min(1),
  intentRefTag: z.string().min(1),
  senderIdentity: ClaimCheckSenderIdentitySchema,
  to: z.string().min(1),
  userName: z.string(),
  otpCode: z.string().min(1),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  rendered: z.object({
    subject: z.string().min(1),
    html: z.string().min(1),
    text: z.string().min(1),
  }),
});
export type CanonicalNotificationDispatchInput = z.infer<
  typeof CanonicalNotificationDispatchInputSchema
>;

export function buildCanonicalNotificationDispatchString(
  input: CanonicalNotificationDispatchInput
): string {
  const parsed = CanonicalNotificationDispatchInputSchema.parse(input);
  return JSON.stringify({
    expiresAt: parsed.expiresAt,
    idempotencyKey: parsed.idempotencyKey,
    intentRefTag: parsed.intentRefTag,
    issuedAt: parsed.issuedAt,
    otpCode: parsed.otpCode,
    purpose: parsed.purpose,
    rendered: {
      html: parsed.rendered.html,
      subject: parsed.rendered.subject,
      text: parsed.rendered.text,
    },
    senderIdentity: {
      brandName: parsed.senderIdentity.brandName,
      from: parsed.senderIdentity.from,
      profile: parsed.senderIdentity.profile,
      replyTo: parsed.senderIdentity.replyTo,
    },
    templateVersion: parsed.templateVersion,
    to: parsed.to,
    userName: parsed.userName,
    version: NOTIFICATION_PAYLOAD_MAC_VERSION,
  });
}

export type NotificationPayloadMacCheckResult =
  | { status: 'VALID'; keyId: string }
  | {
      status: 'MISSING_KEY';
      keyId: string;
      retryable: true;
      fireCriticalAlert: true;
      errorCode: 'KEY_RING_UNAVAILABLE';
    }
  | {
      status: 'MAC_MISMATCH';
      keyId: string;
      retryable: false;
      fireCriticalAlert: true;
      terminalStatus: 'FAILED_INVARIANT_MISMATCH';
    };

export function evaluateNotificationPayloadMacCheck(params: {
  payloadMacVersion: string | null;
  payloadMacKeyId: string | null;
  expectedMacHex: string | null;
  keyRing: Record<string, string | undefined>;
  canonicalPayload: string;
  computeHmacSha256Hex: (secretKey: string, message: string) => string;
  constantTimeEqualsHex: (aHex: string, bHex: string) => boolean;
}): NotificationPayloadMacCheckResult {
  if (
    params.payloadMacVersion !== NOTIFICATION_PAYLOAD_MAC_VERSION ||
    !params.payloadMacKeyId ||
    !params.expectedMacHex ||
    !/^[0-9a-f]{64}$/.test(params.expectedMacHex)
  ) {
    return {
      status: 'MAC_MISMATCH',
      keyId: params.payloadMacKeyId ?? '',
      retryable: false,
      fireCriticalAlert: true,
      terminalStatus: 'FAILED_INVARIANT_MISMATCH',
    };
  }
  const secretKey = params.keyRing[params.payloadMacKeyId];
  if (!secretKey || secretKey.length < 32) {
    return {
      status: 'MISSING_KEY',
      keyId: params.payloadMacKeyId,
      retryable: true,
      fireCriticalAlert: true,
      errorCode: 'KEY_RING_UNAVAILABLE',
    };
  }
  const recomputedMac = params.computeHmacSha256Hex(secretKey, params.canonicalPayload);
  if (!params.constantTimeEqualsHex(recomputedMac, params.expectedMacHex)) {
    return {
      status: 'MAC_MISMATCH',
      keyId: params.payloadMacKeyId,
      retryable: false,
      fireCriticalAlert: true,
      terminalStatus: 'FAILED_INVARIANT_MISMATCH',
    };
  }
  return { status: 'VALID', keyId: params.payloadMacKeyId };
}

/** Kiểm tra không rò mã OTP thô, email thô hoặc bare SHA-256(otpCode) trên DB/telemetry Notification */
export function detectForbiddenOtpOrUnkeyedHashExposure(
  serializedTarget: string,
  forbiddenTokens: readonly string[]
): string[] {
  return forbiddenTokens.filter((token) => token.length > 0 && serializedTarget.includes(token));
}

/** Phân loại phản hồi HTTP 409 từ Resend và quyết định retry theo ngân sách max_attempts = 5 */
export const ResendConflictErrorNameSchema = z.enum([
  'invalid_idempotent_request',
  'concurrent_idempotent_requests',
]);
export type ResendConflictErrorName = z.infer<typeof ResendConflictErrorNameSchema>;

export function resolveResendHttpConflictBehavior(
  errorName: ResendConflictErrorName
):
  | { retryable: false; terminalStatus: 'FAILED_INVARIANT_MISMATCH'; fireCriticalAlert: true }
  | { retryable: true; keepSameIdempotencyKey: true; maxTotalAttempts: 5 } {
  if (errorName === 'invalid_idempotent_request') {
    return {
      retryable: false,
      terminalStatus: 'FAILED_INVARIANT_MISMATCH',
      fireCriticalAlert: true,
    };
  }
  return {
    retryable: true,
    keepSameIdempotencyKey: true,
    maxTotalAttempts: CLAIM_CHECK_MAX_ATTEMPTS,
  };
}

/** Sự kiện vô hiệu toàn bộ phiên theo epoch tài khoản (reset mật khẩu / khóa bảo mật) */
export const UserSessionsRevokedEventSchema = z.object({
  eventId: z.string(),
  eventType: z.literal('USER_SESSIONS_REVOKED'),
  eventVersion: z.literal('v1'),
  timestamp: z.string(),
  data: z.object({
    userId: z.string(),
    reason: z.enum(['PASSWORD_RESET', 'SECURITY_LOCK']),
    revokedBeforeEpoch: z.number().int().positive(),
    revocationSeq: z.number().int().positive(),
    sourceRecordedAt: z.string(),
  }),
});

/** Sự kiện vô hiệu đúng một phiên theo sid (logout-current S1, giữ nguyên S2 của cùng userId) */
export const SessionSidRevokedEventSchema = z.object({
  eventId: z.string(),
  eventType: z.literal('SESSION_SID_REVOKED'),
  eventVersion: z.literal('v1'),
  timestamp: z.string(),
  data: z.object({
    userId: z.string(),
    sessionId: z.string(),
    reason: z.enum(['LOGOUT_CURRENT', 'ADMIN_SESSION_REVOKE']),
    revocationSeq: z.number().int().positive(),
    sourceRecordedAt: z.string(),
    retainUntil: z.string(),
  }),
});

export const IdentityRevocationStreamEventSchema = z.union([
  UserSessionsRevokedEventSchema,
  SessionSidRevokedEventSchema,
]);

/** Phản hồi nội bộ watermark thu hồi tại Identity (NFR-SEC-01 §9.14.13) */
export const InternalRevocationWatermarkResponseSchema = z.object({
  latestRevocationSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  serverTime: z.string(),
});

export const InternalRevocationBatchResponseSchema = z.object({
  events: z.array(IdentityRevocationStreamEventSchema),
  latestRevocationSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
});

/**
 * ĐỀ XUẤT HỢP ĐỒNG NỘI BỘ MỚI CẦN CHỐT TRƯỚC KHI BẬT:
 * (1) Phản hồi 410 GONE khi projection Core gửi `afterSeq < earliestRetainedSeq - 1` (outbox đã dọn trước mốc yêu cầu):
 *     Core BẮT BUỘC giữ `DEGRADED_SYNCING` cho tới khi khôi phục baseline tin cậy (reseed), KHÔNG tự đánh dấu HEALTHY.
 */
export const RevocationHistoryPrunedErrorSchema = z.object({
  success: z.literal(false),
  code: z.literal('REVOCATION_HISTORY_PRUNED'),
  requestedAfterSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  reseedRequired: z.literal(true),
  message: z.string(),
});

/**
 * (2) ACK bền vững theo logical consumer/projection (`H5`)
 *     SAU KHI Core đã commit nguyên tử projection + `core_applied_revocation_seqs` + `last_applied_source_seq`.
 *     Bắt buộc ràng buộc danh tính dịch vụ gọi (`mTLS + X-Internal-Service-Key + INTERNAL_NETWORK_CIDRS`) với `ACTIVE` consumer
 *     và kiểm biên `ackedContiguousSeq <= committedLastSeq` trong cùng giao dịch tại Identity.
 */
export const InternalRevocationAckRequestSchema = z.object({
  consumerId: z.string().min(1),
  ackedContiguousSeq: z.number().int().nonnegative(),
});

export const InternalRevocationAckResponseSchema = z.object({
  consumerId: z.string().min(1),
  servicePrincipal: z.string().min(1),
  consumerStatus: z.literal('ACTIVE'),
  lastAckedContiguousSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  committedLastSeq: z.number().int().nonnegative(),
  serverTime: z.string(),
});

export const InternalRevocationAckErrorSchema = z.object({
  success: z.literal(false),
  code: z.enum([
    'UNAUTHORIZED_CONSUMER',
    'UNKNOWN_CONSUMER',
    'CONSUMER_RETIRED',
    'ACK_SEQ_AHEAD_OF_SOURCE',
  ]),
  message: z.string(),
});

export function evaluateInternalRevocationAckRules(input: {
  authenticatedServicePrincipal: string;
  requestedConsumerId: string;
  ackedContiguousSeq: number;
  registeredConsumer: {
    consumerId: string;
    servicePrincipal: string;
    status: 'ACTIVE' | 'RETIRED';
    lastAckedContiguousSeq: number;
  } | null;
  committedSourceLastSeq: number;
}):
  | { ok: true; nextAckedContiguousSeq: number }
  | {
      ok: false;
      httpStatus: 403 | 404 | 409;
      code:
        | 'UNAUTHORIZED_CONSUMER'
        | 'UNKNOWN_CONSUMER'
        | 'CONSUMER_RETIRED'
        | 'ACK_SEQ_AHEAD_OF_SOURCE';
    } {
  if (!input.registeredConsumer) {
    return { ok: false, httpStatus: 404, code: 'UNKNOWN_CONSUMER' };
  }
  if (input.registeredConsumer.servicePrincipal !== input.authenticatedServicePrincipal) {
    return { ok: false, httpStatus: 403, code: 'UNAUTHORIZED_CONSUMER' };
  }
  if (input.registeredConsumer.status !== 'ACTIVE') {
    return { ok: false, httpStatus: 409, code: 'CONSUMER_RETIRED' };
  }
  if (input.ackedContiguousSeq > input.committedSourceLastSeq) {
    return { ok: false, httpStatus: 409, code: 'ACK_SEQ_AHEAD_OF_SOURCE' };
  }
  return {
    ok: true,
    nextAckedContiguousSeq: Math.max(
      input.registeredConsumer.lastAckedContiguousSeq,
      input.ackedContiguousSeq
    ),
  };
}

/**
 * R7 — Bộ chọn OTP 6 chữ số không trùng với các chu kỳ lịch sử còn trong `otpDedupWindow` (24h đề xuất)
 * dưới khóa `users FOR UPDATE`, dùng khóa HMAC có phiên bản (`otpHmacKeyId`), 0 lưu OTP thô / hash không khóa.
 */
export interface HistoricalOtpCycleDigest {
  verificationId: string;
  otpHmacKeyId: string;
  otpHmacHex: string;
}

export function selectUniqueOtpWithDedup(params: {
  nextVerificationId: string;
  activeKeyId: string;
  keyRing: Record<string, string>;
  historicalCyclesInWindow: readonly HistoricalOtpCycleDigest[];
  drawCandidateOtp: () => string;
  computeOtpHmacHex: (secretKey: string, verificationId: string, rawOtp: string) => string;
  timingSafeHexEqual: (aHex: string, bHex: string) => boolean;
  maxAttempts?: number;
}):
  | {
      ok: true;
      rawOtp: string;
      nextOtpHmacKeyId: string;
      nextOtpHmacHex: string;
      drawsUsed: number;
    }
  | {
      ok: false;
      reason: 'MISSING_ACTIVE_HMAC_KEY' | 'MISSING_HISTORICAL_HMAC_KEY' | 'DEDUP_RETRY_EXHAUSTED';
      drawsUsed: number;
    } {
  const activeKey = params.keyRing[params.activeKeyId];
  if (!activeKey) {
    return { ok: false, reason: 'MISSING_ACTIVE_HMAC_KEY', drawsUsed: 0 };
  }
  for (const entry of params.historicalCyclesInWindow) {
    if (!params.keyRing[entry.otpHmacKeyId]) {
      return { ok: false, reason: 'MISSING_HISTORICAL_HMAC_KEY', drawsUsed: 0 };
    }
  }
  const limit = params.maxAttempts ?? OTP_DEDUP_MAX_GENERATION_RETRIES;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const candidateOtp = params.drawCandidateOtp();
    let matchedHistorical = false;
    for (const entry of params.historicalCyclesInWindow) {
      const histKey = params.keyRing[entry.otpHmacKeyId]!;
      const probeHex = params.computeOtpHmacHex(histKey, entry.verificationId, candidateOtp);
      if (params.timingSafeHexEqual(probeHex, entry.otpHmacHex)) {
        matchedHistorical = true;
        break;
      }
    }
    if (!matchedHistorical) {
      return {
        ok: true,
        rawOtp: candidateOtp,
        nextOtpHmacKeyId: params.activeKeyId,
        nextOtpHmacHex: params.computeOtpHmacHex(
          activeKey,
          params.nextVerificationId,
          candidateOtp
        ),
        drawsUsed: attempt,
      };
    }
  }
  return { ok: false, reason: 'DEDUP_RETRY_EXHAUSTED', drawsUsed: limit };
}

/**
 * R9 — Sự kiện heartbeat nguồn `Identity DB -> Debezium CDC -> Kafka -> Core` (`0` tăng `watermark.last_seq`).
 * Bắt buộc kiểm tuổi dựa trên `sourceEmittedAt` gắn tại Identity DB (`clock_timestamp()`), không dùng clock local Core.
 */
export const RevocationStreamHeartbeatEventSchema = z.object({
  eventId: z.string(),
  eventType: z.literal('REVOCATION_STREAM_HEARTBEAT'),
  eventVersion: z.literal('v1'),
  data: z.object({
    heartbeatId: z.string(),
    sourceEmittedAt: z.string(),
    latestRevocationSeq: z.number().int().nonnegative(),
    earliestRetainedSeq: z.number().int().nonnegative(),
  }),
});

export function evaluateCoreSyncHealthRecovery(input: {
  lastAppliedSourceSeq: number;
  targetSourceWatermark: number;
  hasContiguousSequenceGap: boolean;
  sourceHeartbeatEmittedAtUtcSeconds: number | null;
  nowUtcSeconds: number;
  allCoreInstanceCachesUpdated: boolean;
  ackPersistedToIdentity: boolean;
  pendingReseedAfter410: boolean;
}): {
  nextSyncHealth: 'HEALTHY' | 'DEGRADED_SYNCING';
  unmetConditions: Array<
    | 'WATERMARK_OR_SEQUENCE_GAP'
    | 'STALE_OR_MISSING_SOURCE_HEARTBEAT'
    | 'CACHE_OR_ACK_INCOMPLETE'
    | 'UNRESOLVED_410_RESEED_REQUIRED'
  >;
} {
  const unmetConditions: Array<
    | 'WATERMARK_OR_SEQUENCE_GAP'
    | 'STALE_OR_MISSING_SOURCE_HEARTBEAT'
    | 'CACHE_OR_ACK_INCOMPLETE'
    | 'UNRESOLVED_410_RESEED_REQUIRED'
  > = [];

  if (
    input.hasContiguousSequenceGap ||
    input.lastAppliedSourceSeq < input.targetSourceWatermark
  ) {
    unmetConditions.push('WATERMARK_OR_SEQUENCE_GAP');
  }

  const heartbeatAge =
    input.sourceHeartbeatEmittedAtUtcSeconds === null
      ? Number.POSITIVE_INFINITY
      : input.nowUtcSeconds - input.sourceHeartbeatEmittedAtUtcSeconds;
  if (heartbeatAge < -300 || heartbeatAge > CORE_HEARTBEAT_STALE_SECONDS) {
    unmetConditions.push('STALE_OR_MISSING_SOURCE_HEARTBEAT');
  }

  if (!input.allCoreInstanceCachesUpdated || !input.ackPersistedToIdentity) {
    unmetConditions.push('CACHE_OR_ACK_INCOMPLETE');
  }

  if (input.pendingReseedAfter410) {
    unmetConditions.push('UNRESOLVED_410_RESEED_REQUIRED');
  }

  return {
    nextSyncHealth: unmetConditions.length === 0 ? 'HEALTHY' : 'DEGRADED_SYNCING',
    unmetConditions,
  };
}

/**
 * R4 — Chính sách query string trên `node:http` (`services/identity-service/src/server.ts:128-138`):
 * chỉ duy nhất `GET /api/v1/internal/revocations/since` cho phép tham số query (`afterSeq`, `limit`);
 * mọi tuyến OTP & nội bộ khác giữ nguyên từ chối `400 BAD_REQUEST` khi có query string.
 */
export const InternalRevocationSinceQuerySchema = z.object({
  afterSeq: z.coerce.number().int().nonnegative(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const IDENTITY_HTTP_QUERY_POLICY_MAP = {
  'POST /api/v1/identity/password-recovery/request': false,
  'POST /api/v1/identity/password-recovery/resend': false,
  'POST /api/v1/identity/password-recovery/verify-otp': false,
  'POST /api/v1/identity/password-recovery/confirm': false,
  'GET /api/v1/internal/claim-check/:claimId': false,
  'POST /api/v1/internal/auth/issue-core-assertion': false,
  'POST /api/v1/internal/auth/authorize-core-action': false,
  'GET /api/v1/internal/revocations/watermark': false,
  'GET /api/v1/internal/revocations/since': true,
  'POST /api/v1/internal/revocations/ack': false,
} as const;

/**
 * (3) Kiểm quyền hiện hành từ Cinema Core -> Identity cho các lệnh cầu nối CREATE_HOLD / CREATE_ORDER / CREATE_PAYMENT_INTENT (`H4`).
 *     Bắt buộc thỏa đồng thời `mTLS AND X-Internal-Service-Key AND INTERNAL_NETWORK_CIDRS`; CHỈ HTTP 200 + `ALLOWED`
 *     khớp chính xác `(action, sub, sid, sessionEpoch)` mới cho đi tiếp (0 fallback sang claims cũ).
 */
export const CoreWriteActionSchema = z.enum([
  'CREATE_HOLD',
  'CREATE_ORDER',
  'CREATE_PAYMENT_INTENT',
  'REVISE_ORDER',
]);
export type CoreWriteAction = z.infer<typeof CoreWriteActionSchema>;

export function isCoreWriteAction(action: CoreTransactionAction): action is CoreWriteAction {
  return (
    action === 'CREATE_HOLD' ||
    action === 'CREATE_ORDER' ||
    action === 'CREATE_PAYMENT_INTENT' ||
    action === 'REVISE_ORDER'
  );
}

export const InternalCoreAuthorizeActionRequestSchema = z.object({
  sub: z.string().min(1),
  sid: z.string().min(1),
  sessionEpoch: z.number().int().positive(),
  action: CoreWriteActionSchema,
});

/** Union phân biệt theo literal `code`: CHỈ nhánh `ALLOWED` (HTTP 200) mang `allowed: true, action, sub, sid, authorizedSessionEpoch, ACTIVE, emailVerified: true` */
// Approved for the isolated Booking evidence trial.
export const BOOKING_LIVE_DECISION_TRIAL_MAX_MS = 450;

export const InternalCoreAuthorizeActionResponseSchema = z.discriminatedUnion('code', [
  z.object({
    code: z.literal('ALLOWED'),
    allowed: z.literal(true),
    action: CoreWriteActionSchema,
    sub: z.string().min(1),
    sid: z.string().min(1),
    authorizedSessionEpoch: z.number().int().positive(),
    accountStatus: z.literal('ACTIVE'),
    emailVerified: z.literal(true),
    validForMs: z.number().int().positive().max(BOOKING_LIVE_DECISION_TRIAL_MAX_MS).optional(),
  }),
  z.object({
    code: z.literal('INVALID_AUTH_CLAIM'),
    allowed: z.literal(false),
    accountStatus: z.enum(['ACTIVE', 'PENDING_CLOSURE', 'LOCKED', 'DELETED']).nullable(),
    emailVerified: z.boolean(),
    currentSessionEpoch: z.number().int().positive().nullable(),
  }),
  z.object({
    code: z.literal('SESSION_REVOKED'),
    allowed: z.literal(false),
    accountStatus: z.enum(['ACTIVE', 'PENDING_CLOSURE', 'LOCKED', 'DELETED']).nullable(),
    emailVerified: z.boolean(),
    currentSessionEpoch: z.number().int().positive().nullable(),
  }),
  z.object({
    code: z.literal('ACCOUNT_ACTION_RESTRICTED'),
    allowed: z.literal(false),
    accountStatus: z.literal('PENDING_CLOSURE'),
    emailVerified: z.boolean(),
    currentSessionEpoch: z.number().int().positive(),
  }),
  z.object({
    code: z.literal('EMAIL_VERIFICATION_REQUIRED'),
    allowed: z.literal(false),
    accountStatus: z.literal('ACTIVE'),
    emailVerified: z.literal(false),
    currentSessionEpoch: z.number().int().positive(),
  }),
  z.object({
    code: z.literal('FORBIDDEN'),
    allowed: z.literal(false),
    accountStatus: z.enum(['LOCKED', 'DELETED']),
    emailVerified: z.boolean(),
    currentSessionEpoch: z.number().int().positive(),
  }),
]);
export type InternalCoreAuthorizeActionResponse = z.infer<
  typeof InternalCoreAuthorizeActionResponseSchema
>;

/** Hằng số và validator ranh giới Caddy Ingress -> Edge Signer -> Web BFF (`H6`, dùng duy nhất EDGE_PROXY_HMAC_SECRET) */
export const EDGE_PROXY_CADDY_VERIFIED_IP_HEADER = 'X-Caddy-Verified-Client-IP' as const;
export const EDGE_PROXY_VERIFIED_CLIENT_IP_HEADER = 'X-Verified-Client-IP' as const;
export const EDGE_PROXY_TIMESTAMP_HEADER = 'X-Edge-Proxy-Timestamp' as const;
export const EDGE_PROXY_SIGNATURE_HEADER = 'X-Edge-Proxy-Signature' as const;
export const EDGE_PROXY_SIGNING_VERSION = 'v1' as const;
export const EDGE_PROXY_HMAC_SECRET_ENV_NAME = 'EDGE_PROXY_HMAC_SECRET' as const;
export const EDGE_PROXY_TIMESTAMP_MIN_AGE_SECONDS = 0 as const;
export const EDGE_PROXY_TIMESTAMP_MAX_AGE_SECONDS = 30 as const;
export const EDGE_PROXY_TIMESTAMP_UTC_SECONDS_REGEX = /^[1-9]\d{9,11}$/;
export const EDGE_PROXY_SIGNATURE_HEX_REGEX = /^[0-9a-f]{64}$/;

function isValidStrictIpv4(value: string): boolean {
  const octets = value.split('.');
  if (octets.length !== 4) return false;
  for (const octet of octets) {
    if (!/^(0|[1-9]\d{0,2})$/.test(octet)) return false;
    if (Number(octet) > 255) return false;
  }
  return true;
}

function isValidHexGroup(group: string): boolean {
  return /^[0-9a-fA-F]{1,4}$/.test(group);
}

function parseIpv6GroupWords(groups: string[], allowEmbeddedIpv4: boolean): number[] | null {
  if (groups.length === 0) return [];
  const words: number[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i]!;
    if (allowEmbeddedIpv4 && i === groups.length - 1 && g.includes('.')) {
      if (!isValidStrictIpv4(g)) return null;
      const parts = g.split('.').map(Number);
      words.push((parts[0]! << 8) | parts[1]!);
      words.push((parts[2]! << 8) | parts[3]!);
    } else {
      if (!isValidHexGroup(g)) return null;
      words.push(Number.parseInt(g, 16));
    }
  }
  return words;
}

function expandIpv6Words(value: string): number[] | null {
  const halves = value.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const words = parseIpv6GroupWords(halves[0]!.split(':'), true);
    if (!words || words.length !== 8) return null;
    return words;
  }
  const leftGroups = halves[0] === '' ? [] : halves[0]!.split(':');
  const rightGroups = halves[1] === '' ? [] : halves[1]!.split(':');
  const leftWords = parseIpv6GroupWords(leftGroups, false);
  const rightWords = parseIpv6GroupWords(rightGroups, true);
  if (!leftWords || !rightWords) return null;
  const zeroFillCount = 8 - (leftWords.length + rightWords.length);
  if (zeroFillCount < 1) return null;
  return [...leftWords, ...new Array<number>(zeroFillCount).fill(0), ...rightWords];
}

function formatCanonicalIpv6Rfc5952(words: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return words.map((w) => w.toString(16)).join(':');
  }
  const left = words.slice(0, bestStart).map((w) => w.toString(16)).join(':');
  const right = words
    .slice(bestStart + bestLen)
    .map((w) => w.toString(16))
    .join(':');
  return `${left}::${right}`;
}

/**
 * Chuẩn hóa IP canonical duy nhất dùng trước khi ký Edge Signer, kiểm chứng tại BFF và tạo khóa quota Redis tại Identity (`H6`):
 * - Giải bọc IPv4-mapped IPv6 (`::ffff:a.b.c.d` và `0:0:0:0:0:ffff:xxxx:yyyy`) về IPv4 thuần `a.b.c.d`;
 * - Định dạng IPv6 theo chuẩn RFC 5952 (lowercase hex, bỏ 0 dẫn đầu, nén chuỗi >= 2 nhóm 0 dài nhất bên trái nhất);
 * - Cấm port, CIDR, zone `%eth0`, khoảng trắng, dấu phẩy, số 0 dẫn đầu octet IPv4.
 */
export function normalizeCanonicalIpLiteral(value: string): string | null {
  if (!value || /[\s,/%[\]]/.test(value)) return null;
  if (!value.includes(':')) {
    return isValidStrictIpv4(value) ? value : null;
  }
  const words = expandIpv6Words(value);
  if (!words || words.length !== 8) return null;
  const isIpv4Mapped =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff;
  if (isIpv4Mapped) {
    const o0 = (words[6]! >> 8) & 0xff;
    const o1 = words[6]! & 0xff;
    const o2 = (words[7]! >> 8) & 0xff;
    const o3 = words[7]! & 0xff;
    return `${o0}.${o1}.${o2}.${o3}`;
  }
  return formatCanonicalIpv6Rfc5952(words);
}

/** Bộ phân tích IP đơn trị chuẩn RFC (IPv4 / IPv6 / IPv4-mapped IPv6), cấm port/zone/CIDR/số 0 đầu/khoảng trắng */
export function isValidStrictIpLiteral(value: string): boolean {
  if (!value || /[\s,/%[\]]/.test(value)) return false;
  if (!value.includes(':')) {
    return isValidStrictIpv4(value);
  }
  return expandIpv6Words(value) !== null;
}

export function validateEdgeProxyProofMetadata(params: {
  verifiedClientIpValues: string[];
  timestampValues: string[];
  signatureValues: string[];
  nowUtcSeconds: number;
}):
  | { ok: true; verifiedClientIp: string; timestampSec: number; signatureHex: string }
  | {
      ok: false;
      status: 503;
      reason:
        | 'MISSING_OR_MULTIVALUE_HEADER'
        | 'MALFORMED_TIMESTAMP'
        | 'TIMESTAMP_OUT_OF_RANGE'
        | 'MALFORMED_SIGNATURE_SHAPE'
        | 'INVALID_CLIENT_IP';
    } {
  if (
    params.verifiedClientIpValues.length !== 1 ||
    params.timestampValues.length !== 1 ||
    params.signatureValues.length !== 1
  ) {
    return { ok: false, status: 503, reason: 'MISSING_OR_MULTIVALUE_HEADER' };
  }
  const rawIp = params.verifiedClientIpValues[0]!;
  const verifiedClientIp = rawIp.trim();
  const canonicalIp = normalizeCanonicalIpLiteral(verifiedClientIp);
  const rawTs = params.timestampValues[0]!.trim();
  const signatureHex = params.signatureValues[0]!.trim();

  if (rawIp !== verifiedClientIp || canonicalIp === null || canonicalIp !== verifiedClientIp) {
    return { ok: false, status: 503, reason: 'INVALID_CLIENT_IP' };
  }
  if (!EDGE_PROXY_TIMESTAMP_UTC_SECONDS_REGEX.test(rawTs)) {
    return { ok: false, status: 503, reason: 'MALFORMED_TIMESTAMP' };
  }
  const timestampSec = Number(rawTs);
  const ageSeconds = params.nowUtcSeconds - timestampSec;
  if (
    !Number.isSafeInteger(timestampSec) ||
    ageSeconds < EDGE_PROXY_TIMESTAMP_MIN_AGE_SECONDS ||
    ageSeconds > EDGE_PROXY_TIMESTAMP_MAX_AGE_SECONDS
  ) {
    return { ok: false, status: 503, reason: 'TIMESTAMP_OUT_OF_RANGE' };
  }
  if (!EDGE_PROXY_SIGNATURE_HEX_REGEX.test(signatureHex)) {
    return { ok: false, status: 503, reason: 'MALFORMED_SIGNATURE_SHAPE' };
  }
  return { ok: true, verifiedClientIp: canonicalIp, timestampSec, signatureHex };
}

/**
 * Dựng payload ký HMAC-SHA256 chuẩn cho ranh giới Edge Signer -> Web BFF (`endpoints.md` §1.1):
 * `"v1\n${timestamp}\n${canonicalIp}\n${method}\n${pathname}"`.
 */
export function buildEdgeProxySigningMessage(params: {
  timestampUtcSeconds: number;
  canonicalIp: string;
  method: string;
  pathname: string;
}): string | null {
  const canonicalIp = normalizeCanonicalIpLiteral(params.canonicalIp);
  if (!canonicalIp || params.canonicalIp !== canonicalIp) {
    return null;
  }
  if (
    !Number.isSafeInteger(params.timestampUtcSeconds) ||
    !EDGE_PROXY_TIMESTAMP_UTC_SECONDS_REGEX.test(String(params.timestampUtcSeconds))
  ) {
    return null;
  }
  if (/[\r\n\s]/.test(params.method)) {
    return null;
  }
  const normalizedMethod = params.method.toUpperCase();
  if (!/^[A-Z]+$/.test(normalizedMethod)) {
    return null;
  }
  if (
    !params.pathname.startsWith('/') ||
    params.pathname.startsWith('//') ||
    /[\s\r\n?#\\]/.test(params.pathname)
  ) {
    return null;
  }
  return `${EDGE_PROXY_SIGNING_VERSION}\n${params.timestampUtcSeconds}\n${canonicalIp}\n${normalizedMethod}\n${params.pathname}`;
}

/** Claims tối thiểu trên JWT/Short-lived Assertion gửi từ Identity / Cầu nối 006 sang Core (ADR-0008, BR-02, BR-38) */
export const CoreAccountStatusClaimSchema = z.enum([
  'ACTIVE',
  'PENDING_CLOSURE',
  'LOCKED',
  'DELETED',
]);

export const InternalCoreSessionAssertionClaimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.literal('cinema-core'),
  sub: z.string().min(1),
  sid: z.string().min(1),
  sessionEpoch: z.number().int().positive(),
  claimVersion: z.literal(1),
  accountStatus: CoreAccountStatusClaimSchema,
  emailVerified: z.boolean(),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
});
export type InternalCoreSessionAssertionClaims = z.infer<
  typeof InternalCoreSessionAssertionClaimsSchema
>;

export type CoreTransactionAction =
  | 'READ_OWNED_RESOURCE'
  | 'CANCEL_OWNED_HOLD'
  | CoreWriteAction;

export type CoreAuthorizeHttpResolution =
  | {
      kind: 'ALLOWED';
      liveDecision: Extract<InternalCoreAuthorizeActionResponse, { code: 'ALLOWED' }>;
    }
  | {
      kind: 'EARLY_DENY';
      status: 401 | 503;
      code: 'INVALID_AUTH_CLAIM' | 'SESSION_REVOKED' | 'AUTH_VERIFICATION_DEGRADED';
    }
  | {
      kind: 'BUSINESS_DENY';
      liveDecision: Extract<
        InternalCoreAuthorizeActionResponse,
        { code: 'ACCOUNT_ACTION_RESTRICTED' | 'EMAIL_VERIFICATION_REQUIRED' | 'FORBIDDEN' }
      >;
    };

/**
 * Bộ đối soát ma trận HTTP status + code + ngữ cảnh `(action, sub, sid, sessionEpoch)` từ Identity `/authorize-core-action` (`H4`).
 * - CHỈ `HTTP 200` + `code: 'ALLOWED'` + `allowed: true` khớp chính xác `action`, `sub`, `sid`, `authorizedSessionEpoch`
 *   mới trả `ALLOWED`.
 * - Sai cặp HTTP status/code (vd `200 + FORBIDDEN`, `403 + ALLOWED`, `500 + ALLOWED`), sai ngữ cảnh, hoặc sai schema -> `503`.
 */
export function resolveCoreAuthorizeHttpDecision(params: {
  expectedAction: CoreWriteAction;
  claims: InternalCoreSessionAssertionClaims;
  httpStatus: number;
  rawResponse: unknown;
}): CoreAuthorizeHttpResolution {
  const parsed = InternalCoreAuthorizeActionResponseSchema.safeParse(params.rawResponse);
  if (!parsed.success) {
    return { kind: 'EARLY_DENY', status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
  }
  const decision = parsed.data;
  if (params.httpStatus === 200 && decision.code === 'ALLOWED') {
    if (
      decision.allowed !== true ||
      decision.action !== params.expectedAction ||
      decision.sub !== params.claims.sub ||
      decision.sid !== params.claims.sid ||
      decision.authorizedSessionEpoch !== params.claims.sessionEpoch ||
      decision.accountStatus !== 'ACTIVE' ||
      decision.emailVerified !== true
    ) {
      return { kind: 'EARLY_DENY', status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
    }
    return { kind: 'ALLOWED', liveDecision: decision };
  }
  if (params.httpStatus === 401 && decision.code === 'INVALID_AUTH_CLAIM') {
    return { kind: 'EARLY_DENY', status: 401, code: 'INVALID_AUTH_CLAIM' };
  }
  if (params.httpStatus === 401 && decision.code === 'SESSION_REVOKED') {
    return { kind: 'EARLY_DENY', status: 401, code: 'SESSION_REVOKED' };
  }
  if (
    params.httpStatus === 403 &&
    (decision.code === 'ACCOUNT_ACTION_RESTRICTED' ||
      decision.code === 'EMAIL_VERIFICATION_REQUIRED' ||
      decision.code === 'FORBIDDEN')
  ) {
    return { kind: 'BUSINESS_DENY', liveDecision: decision };
  }
  return { kind: 'EARLY_DENY', status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
}

/**
 * Đánh giá thẩm quyền hành động phía Cinema Core sau khi đã qua:
 * 401 INVALID_AUTH_CLAIM -> 401 SESSION_REVOKED (cục bộ hoặc Identity) -> 503 AUTH_VERIFICATION_DEGRADED.
 * Với 3 lệnh ghi (`CREATE_HOLD`, `CREATE_ORDER`, `CREATE_PAYMENT_INTENT`), TUYỆT ĐỐI KHÔNG fallback sang claims cũ (`H4`).
 */
export function evaluateCoreAccountEntitlement(
  claims: InternalCoreSessionAssertionClaims,
  resourceOwnerUserId: string,
  action: CoreTransactionAction,
  identityLiveDecision?: InternalCoreAuthorizeActionResponse
):
  | { allowed: true }
  | {
      allowed: false;
      status: 403 | 503;
      code:
        | 'FORBIDDEN'
        | 'EMAIL_VERIFICATION_REQUIRED'
        | 'ACCOUNT_ACTION_RESTRICTED'
        | 'AUTH_VERIFICATION_DEGRADED';
    } {
  const isWriteAction = isCoreWriteAction(action);

  if (isWriteAction) {
    if (!identityLiveDecision) {
      return { allowed: false, status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
    }
    if (resourceOwnerUserId !== claims.sub) {
      return { allowed: false, status: 403, code: 'FORBIDDEN' };
    }
    if (identityLiveDecision.code === 'ACCOUNT_ACTION_RESTRICTED') {
      return { allowed: false, status: 403, code: 'ACCOUNT_ACTION_RESTRICTED' };
    }
    if (identityLiveDecision.code === 'EMAIL_VERIFICATION_REQUIRED') {
      return { allowed: false, status: 403, code: 'EMAIL_VERIFICATION_REQUIRED' };
    }
    if (identityLiveDecision.code === 'FORBIDDEN') {
      return { allowed: false, status: 403, code: 'FORBIDDEN' };
    }
    if (
      identityLiveDecision.code === 'ALLOWED' &&
      identityLiveDecision.allowed === true &&
      identityLiveDecision.action === action &&
      identityLiveDecision.sub === claims.sub &&
      identityLiveDecision.sid === claims.sid &&
      identityLiveDecision.authorizedSessionEpoch === claims.sessionEpoch &&
      identityLiveDecision.accountStatus === 'ACTIVE' &&
      identityLiveDecision.emailVerified === true
    ) {
      return { allowed: true };
    }
    return { allowed: false, status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
  }

  if (resourceOwnerUserId !== claims.sub) {
    return { allowed: false, status: 403, code: 'FORBIDDEN' };
  }
  if (claims.accountStatus === 'LOCKED' || claims.accountStatus === 'DELETED') {
    return { allowed: false, status: 403, code: 'FORBIDDEN' };
  }
  if (action === 'CANCEL_OWNED_HOLD' && !claims.emailVerified) {
    return { allowed: false, status: 403, code: 'EMAIL_VERIFICATION_REQUIRED' };
  }
  return { allowed: true };
}

/**
 * Bộ đánh giá thứ tự ưu tiên toàn cục tại Cinema Core khi nhiều điều kiện lỗi cùng xảy ra (`H4`):
 * 401 INVALID_AUTH_CLAIM -> 401 SESSION_REVOKED -> 503 AUTH_VERIFICATION_DEGRADED -> 403 (owner -> status/email).
 * Khi sai owner đi kèm 503 suy giảm / sai ngữ cảnh / sai cặp HTTP+code -> PHẢI trả 503;
 * khi sai owner đi kèm 401 thu hồi -> PHẢI trả 401. Zero fallback sang claims cho 3 lệnh ghi.
 */
export function evaluateCoreGuardPrecedence(input: {
  includeLiveDecision?: boolean;
  claimsValid: boolean;
  localRevoked: boolean;
  localFreshnessHealthy: boolean;
  action: CoreTransactionAction;
  claims?: InternalCoreSessionAssertionClaims;
  resourceOwnerUserId: string;
  identityAuthorizeCall?:
    | { reachable: true; httpStatus: number; rawResponse: unknown }
    | { reachable: false };
}):
  | { allowed: true; liveDecision?: Extract<InternalCoreAuthorizeActionResponse, { code: 'ALLOWED' }> }
  | {
      allowed: false;
      status: 401 | 503 | 403;
      code:
        | 'INVALID_AUTH_CLAIM'
        | 'SESSION_REVOKED'
        | 'AUTH_VERIFICATION_DEGRADED'
        | 'FORBIDDEN'
        | 'ACCOUNT_ACTION_RESTRICTED'
        | 'EMAIL_VERIFICATION_REQUIRED';
    } {
  if (!input.claimsValid || !input.claims) {
    return { allowed: false, status: 401, code: 'INVALID_AUTH_CLAIM' };
  }
  if (input.localRevoked) {
    return { allowed: false, status: 401, code: 'SESSION_REVOKED' };
  }
  if (!input.localFreshnessHealthy) {
    return { allowed: false, status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
  }

  let parsedLive: InternalCoreAuthorizeActionResponse | undefined;
  if (isCoreWriteAction(input.action)) {
    if (!input.identityAuthorizeCall || !input.identityAuthorizeCall.reachable) {
      return { allowed: false, status: 503, code: 'AUTH_VERIFICATION_DEGRADED' };
    }
    const resolution = resolveCoreAuthorizeHttpDecision({
      expectedAction: input.action,
      claims: input.claims,
      httpStatus: input.identityAuthorizeCall.httpStatus,
      rawResponse: input.identityAuthorizeCall.rawResponse,
    });
    if (resolution.kind === 'EARLY_DENY') {
      return { allowed: false, status: resolution.status, code: resolution.code };
    }
    parsedLive = resolution.liveDecision;
  }

  const entitlement = evaluateCoreAccountEntitlement(
    input.claims,
    input.resourceOwnerUserId,
    input.action,
    parsedLive
  );
  return entitlement.allowed && input.includeLiveDecision && parsedLive?.code === 'ALLOWED'
    ? { allowed: true, liveDecision: parsedLive }
    : entitlement;
}

/**
 * Sự kiện kiểm toán bắt buộc 5 nhóm (NFR-SEC-02 — 0 mật khẩu/token/email/IP/UA thô).
 * Lưu ý: tên sự kiện `SESSION_LOGOUT_COMPLETED` là chuyên biệt hóa danh mục sự kiện cho `logout-current` theo `NFR-SEC-02`.
 * `PASSWORD_RESET_OTP_VERIFIED` là sự kiện chuyển giao Bước 2 -> Bước 3 (bắt buộc lưu bền tại nguồn theo AUD-03).
 */
export const MandatoryAuditEventSchema = z.object({
  eventId: z.string(),
  eventType: z.enum([
    'PASSWORD_RESET_REQUESTED',
    'PASSWORD_RESET_OTP_ISSUED',
    'PASSWORD_RESET_OTP_VERIFIED',
    'PASSWORD_RESET_COMPLETED',
    'PASSWORD_RESET_REJECTED',
    'SESSION_LOGOUT_COMPLETED',
  ]),
  requestId: z.string(),
  occurredAt: z.string(),
  recordedAt: z.string(),
  actorUserId: z.string().nullable(),
  actorScope: z.string(),
  targetType: z.enum(['USER', 'SESSION', 'VERIFICATION_OTP', 'RESET_GRANT', 'UNIDENTIFIED']),
  targetId: z.string().nullable(),
  outcome: z.enum(['SUCCESS', 'DENIED', 'ERROR', 'UNKNOWN']),
  reasonCode: z.string(),
  expiresAt: z.string(),
});

/** Union schema mọi phản hồi lỗi từ Identity tới Web BFF */
export const PasswordRecoveryUpstreamErrorSchema = z.union([
  PasswordRecoveryClientErrorResponseSchema,
  PasswordRecoverySystemErrorResponseSchema,
  InternalForwardingErrorResponseSchema,
]);

export interface BffDispatchResult {
  clientStatus: 400 | 429 | 500 | 503;
  clientPayload: Record<string, unknown>;
  retryAfterHeader?: string;
  internalLoggedAsError: boolean;
}

/**
 * Từ điển thông điệp công khai cố định phía Web BFF theo từng mã lỗi allowlist (v0.4.0).
 * Tuyệt đối KHÔNG lấy `upstream.message` để tránh lọt chuỗi sentinel/chi tiết nội bộ ngay cả khi payload hợp schema.
 */
export const PUBLIC_RECOVERY_ERROR_MESSAGES = {
  INVALID_EMAIL_FORMAT: 'Vui lòng nhập địa chỉ email hợp lệ (ví dụ: ten@domain.com).',
  INVALID_OTP_FORMAT: 'Mã OTP phải gồm đúng 6 chữ số (ví dụ: 012345).',
  INVALID_OR_EXPIRED_OTP:
    'Mã xác thực OTP không hợp lệ, đã được sử dụng, đã vượt quá số lần thử cho phép hoặc đã hết hạn.',
  INVALID_OR_EXPIRED_RESET_GRANT:
    'Phiên xác nhận đặt lại mật khẩu cho Bước 3 không hợp lệ hoặc đã hết hạn. Vui lòng thực hiện lại xác thực OTP.',
  PASSWORD_CONFIRM_MISMATCH: 'Mật khẩu xác nhận không khớp với mật khẩu mới.',
  PWD_LENGTH_INVALID: 'Mật khẩu mới phải có độ dài từ 15 đến 128 ký tự (sau khi chuẩn hóa Unicode NFC).',
  PASSWORD_IN_BLOCKLIST: 'Mật khẩu này quá phổ biến hoặc từng bị lộ. Vui lòng chọn mật khẩu khác an toàn hơn.',
  RATE_LIMIT_EXCEEDED: 'Bạn đã gửi quá nhiều yêu cầu. Vui lòng đợi trước khi thử lại.',
  SERVICE_UNAVAILABLE: 'Dịch vụ đang tạm gián đoạn để bảo đảm an toàn. Vui lòng thử lại sau ít phút.',
  AUDIT_PERSISTENCE_UNAVAILABLE: 'Hệ thống tạm thời chưa thể ghi nhận giao dịch bảo mật. Vui lòng thử lại sau.',
  AUTH_VERIFICATION_DEGRADED: 'Hệ thống tạm thời chưa xác minh được trạng thái phiên của bạn, vui lòng thử lại sau.',
  INTERNAL_ERROR: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau ít phút.',
} as const;

export interface BffSuccessDispatchResult {
  clientStatus: 200 | 500;
  clientPayload: Record<string, unknown>;
  internalLoggedAsError: boolean;
}

/**
 * Chuẩn hóa header Retry-After tại Web BFF: chỉ chấp nhận chuỗi số nguyên dương giây (1..86400),
 * loại bỏ ký tự lạ / injection / chuỗi sentinel từ upstream (fallback an toàn về '60').
 */
export function normalizeRetryAfterHeader(rawHeader?: string): string {
  if (!rawHeader) return String(RESEND_COOLDOWN_SECONDS);
  const trimmed = rawHeader.trim();
  if (!/^[1-9]\d{0,4}$/.test(trimmed)) {
    return String(RESEND_COOLDOWN_SECONDS);
  }
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) {
    return String(RESEND_COOLDOWN_SECONDS);
  }
  return String(seconds);
}

/**
 * Dựng lại phản hồi 200 thành công phía Web BFF từ các hằng số cố định & allowlist trường chặt chẽ
 * (không lấy rawBody.message hay trường thừa để chặn 100% chuỗi sentinel kể cả khi upstream khớp Zod Schema).
 */
export function resolveRecoveryBffSuccessDispatch(
  kind: 'accepted' | 'verifyOtp' | 'confirm',
  identityStatus: number,
  rawBody: unknown
): BffSuccessDispatchResult {
  if (identityStatus !== 200) {
    return {
      clientStatus: 500,
      clientPayload: {
        success: false,
        code: 'INTERNAL_ERROR',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
      },
      internalLoggedAsError: true,
    };
  }

  if (kind === 'accepted') {
    const parsed = PasswordRecoveryAcceptedResponseSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        clientStatus: 500,
        clientPayload: {
          success: false,
          code: 'INTERNAL_ERROR',
          message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
        },
        internalLoggedAsError: true,
      };
    }
    return {
      clientStatus: 200,
      clientPayload: {
        success: true,
        message: UNIFIED_RECOVERY_ACCEPTED_MESSAGE,
        cooldownSeconds: RESEND_COOLDOWN_SECONDS,
      },
      internalLoggedAsError: false,
    };
  }

  if (kind === 'verifyOtp') {
    const parsed = PasswordRecoveryVerifyOtpResponseSchema.safeParse(rawBody);
    const normalizedGrantExpiresAt = parsed.success
      ? parseStrictIsoUtcTimestamp(parsed.data.grantExpiresAt)
      : null;
    if (
      !parsed.success ||
      normalizedGrantExpiresAt === null ||
      !RESET_GRANT_TOKEN_REGEX.test(parsed.data.resetGrantToken)
    ) {
      return {
        clientStatus: 500,
        clientPayload: {
          success: false,
          code: 'INTERNAL_ERROR',
          message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
        },
        internalLoggedAsError: true,
      };
    }
    return {
      clientStatus: 200,
      clientPayload: {
        success: true,
        verified: true,
        resetGrantToken: parsed.data.resetGrantToken,
        grantExpiresAt: normalizedGrantExpiresAt,
      },
      internalLoggedAsError: false,
    };
  }

  /**
   * H3 — Phải parse theo InternalIdentityConfirmResponseSchema (bắt buộc `revokedClientSessionMatched: boolean`)
   * và ánh xạ tường minh `revokedClientSessionMatched -> currentClientSessionInvalidated` (0 `Set-Cookie`).
   */
  const parsed = InternalIdentityConfirmResponseSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      clientStatus: 500,
      clientPayload: {
        success: false,
        code: 'INTERNAL_ERROR',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
      },
      internalLoggedAsError: true,
    };
  }
  return {
    clientStatus: 200,
    clientPayload: {
      success: true,
      message: PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE,
      identityPasswordUpdated: true,
      identitySessionsRevoked: true,
      coreSyncStatus: 'PENDING_PROPAGATION',
      nextStep: 'SIGN_IN_REQUIRED',
      currentClientSessionInvalidated: parsed.data.revokedClientSessionMatched,
    },
    internalLoggedAsError: false,
  };
}

/**
 * Phân nhánh phản hồi từ Identity tại Next.js Web BFF theo CẢ HTTP Status + Zod Schema + Code.
 * Dựng lại thông điệp công khai từ `PUBLIC_RECOVERY_ERROR_MESSAGES` theo allowlist `code` (vứt bỏ `rawBody.message`
 * và chuẩn hóa `Retry-After` qua `normalizeRetryAfterHeader` để chống rò rỉ sentinel).
 */
export function resolveRecoveryBffErrorDispatch(
  identityStatus: number,
  rawBody: unknown,
  headers?: { retryAfter?: string }
): BffDispatchResult {
  const internalParsed = InternalForwardingErrorResponseSchema.safeParse(rawBody);
  if (
    internalParsed.success &&
    ((identityStatus === 401 && internalParsed.data.code === 'UNAUTHORIZED_INTERNAL_CALL') ||
      (identityStatus === 400 && internalParsed.data.code === 'MALFORMED_FORWARDED_IP'))
  ) {
    return {
      clientStatus: 500,
      clientPayload: {
        success: false,
        code: 'INTERNAL_ERROR',
        message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
      },
      internalLoggedAsError: true,
    };
  }

  const clientParsed = PasswordRecoveryClientErrorResponseSchema.safeParse(rawBody);
  if (clientParsed.success) {
    const code = clientParsed.data.code;
    if (identityStatus === 429 && code === 'RATE_LIMIT_EXCEEDED') {
      return {
        clientStatus: 429,
        clientPayload: {
          success: false,
          code,
          message: PUBLIC_RECOVERY_ERROR_MESSAGES[code],
        },
        retryAfterHeader: normalizeRetryAfterHeader(headers?.retryAfter),
        internalLoggedAsError: false,
      };
    }
    if (identityStatus === 400 && code !== 'RATE_LIMIT_EXCEEDED') {
      return {
        clientStatus: 400,
        clientPayload: {
          success: false,
          code,
          message: PUBLIC_RECOVERY_ERROR_MESSAGES[code],
        },
        internalLoggedAsError: false,
      };
    }
  }

  const sysParsed = PasswordRecoverySystemErrorResponseSchema.safeParse(rawBody);
  if (sysParsed.success && identityStatus === 503 && sysParsed.data.code !== 'INTERNAL_ERROR') {
    const code = sysParsed.data.code;
    return {
      clientStatus: 503,
      clientPayload: {
        success: false,
        code,
        message: PUBLIC_RECOVERY_ERROR_MESSAGES[code],
      },
      internalLoggedAsError: true,
    };
  }

  return {
    clientStatus: 500,
    clientPayload: {
      success: false,
      code: 'INTERNAL_ERROR',
      message: PUBLIC_RECOVERY_ERROR_MESSAGES.INTERNAL_ERROR,
    },
    internalLoggedAsError: true,
  };
}

/**
 * Helper xuất JSON Schema Draft-07 chuẩn ADR-0014 dùng native Zod 4 (giữ đủ 4 input + 3 response contracts công khai).
 */
export function exportPasswordRecoveryJsonSchemas() {
  const opts = { target: 'draft-07', io: 'input' } as const;
  return {
    PasswordRecoveryRequest: z.toJSONSchema(PasswordRecoveryRequestSchema, opts),
    PasswordRecoveryResendRequest: z.toJSONSchema(PasswordRecoveryResendSchema, opts),
    PasswordRecoveryVerifyOtpRequest: z.toJSONSchema(PasswordRecoveryVerifyOtpRequestSchema, opts),
    PasswordRecoveryConfirmRequest: z.toJSONSchema(PasswordRecoveryConfirmRequestSchema, opts),
    PasswordRecoveryAcceptedResponse: z.toJSONSchema(PasswordRecoveryAcceptedResponseSchema, opts),
    PasswordRecoveryVerifyOtpResponse: z.toJSONSchema(PasswordRecoveryVerifyOtpResponseSchema, opts),
    PasswordRecoveryConfirmResponse: z.toJSONSchema(PasswordRecoveryConfirmResponseSchema, opts),
  };
}

/**
 * Helper xuất JSON Schema Draft-07 cho các hợp đồng nội bộ VPC (`H3`, `H4`, `H5`).
 */
export function exportInternalServiceJsonSchemas() {
  const opts = { target: 'draft-07', io: 'input' } as const;
  return {
    InternalIdentityConfirmResponse: z.toJSONSchema(InternalIdentityConfirmResponseSchema, opts),
    InternalCoreAuthorizeActionRequest: z.toJSONSchema(
      InternalCoreAuthorizeActionRequestSchema,
      opts
    ),
    InternalCoreAuthorizeActionResponse: z.toJSONSchema(
      InternalCoreAuthorizeActionResponseSchema,
      opts
    ),
    InternalRevocationAckRequest: z.toJSONSchema(InternalRevocationAckRequestSchema, opts),
    InternalRevocationAckResponse: z.toJSONSchema(InternalRevocationAckResponseSchema, opts),
  };
}

/**
 * Bộ Fixtures kiểm chứng chéo TypeScript Wire Schema <-> JSON Schema Draft-07 <-> Python Pydantic v2
 * (bao gồm biên NFD/NFC, UTF-16 vs code points, OTP 6 số giữ số 0 đầu `012345`, `resetGrantToken` và cấu trúc tối đa 16/254/256/1024).
 */
export const PASSWORD_RECOVERY_CONTRACT_FIXTURES = [
  {
    name: 'Request valid email với khoảng trắng đầu/cuối vẫn lọt Wire Schema (App layer tự trim)',
    schema: 'PasswordRecoveryRequest' as const,
    input: { email: '  KhachHang@Example.COM  ' },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: true,
  },
  {
    name: 'Request email rỗng bị từ chối đồng nhất TS & Python Wire Schema',
    schema: 'PasswordRecoveryRequest' as const,
    input: { email: '' },
    wireValid: false,
    pythonPydanticValid: false,
    appValid: false,
  },
  {
    name: 'Resend giữ nguyên cấu trúc PasswordRecoveryRequestSchema (JSON Schema & Pydantic tương đương)',
    schema: 'PasswordRecoveryResendRequest' as const,
    input: { email: 'user.test@example.com' },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: true,
  },
  {
    name: 'Verify OTP giữ nguyên số 0 ở đầu "012345" dưới dạng chuỗi (TS & Python Wire + App đều hợp lệ)',
    schema: 'PasswordRecoveryVerifyOtpRequest' as const,
    input: { email: 'user.test@example.com', otpCode: '012345' },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: true,
  },
  {
    name: 'Verify OTP quá 16 ký tự bị chặn ngay tầng Wire trước xử lý Redis/crypto/DB',
    schema: 'PasswordRecoveryVerifyOtpRequest' as const,
    input: { email: 'user.test@example.com', otpCode: '0'.repeat(17) },
    wireValid: false,
    pythonPydanticValid: false,
    appValid: false,
  },
  {
    name: 'Verify OTP sai định dạng chữ cái lọt Wire <= 16 nhưng bị App chặn INVALID_OTP_FORMAT (0 đốt attempt OTP)',
    schema: 'PasswordRecoveryVerifyOtpRequest' as const,
    input: { email: 'user.test@example.com', otpCode: '01ab45' },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: false,
    expectedAppErrorCode: 'INVALID_OTP_FORMAT' as const,
  },
  {
    name: 'Confirm chuỗi NFD 256 code units (sau NFC = 128 code points) lọt Wire <= 1024 và đạt App PWD-001',
    schema: 'PasswordRecoveryConfirmRequest' as const,
    input: {
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      newPassword: 'e\u0301'.repeat(128),
      confirmPassword: '\u00e9'.repeat(128),
    },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: true,
  },
  {
    name: 'Confirm lệch khoảng trắng đầu/cuối: lọt Wire cả TS & Python, bị App layer chặn PASSWORD_CONFIRM_MISMATCH',
    schema: 'PasswordRecoveryConfirmRequest' as const,
    input: {
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      newPassword: ' chuyen tau 2026 ',
      confirmPassword: 'chuyen tau 2026',
    },
    wireValid: true,
    pythonPydanticValid: true,
    appValid: false,
    expectedAppErrorCode: 'PASSWORD_CONFIRM_MISMATCH' as const,
  },
] as const;

/** Bộ Fixtures phân nhánh phản hồi qua Web BFF theo Status + Zod Schema + Code */
export const PASSWORD_RECOVERY_BFF_DISPATCH_FIXTURES = [
  {
    name: '400 PASSWORD_IN_BLOCKLIST -> Giữ nguyên client 400',
    identityStatus: 400,
    identityBody: { success: false, code: 'PASSWORD_IN_BLOCKLIST', message: 'Mật khẩu thuộc danh sách bị lộ.' },
    expectedClientStatus: 400,
    expectedClientCode: 'PASSWORD_IN_BLOCKLIST',
    expectedInternalErrorLogged: false,
  },
  {
    name: '400 INVALID_OR_EXPIRED_OTP -> Giữ nguyên client 400 đồng nhất 9 ca Bước 2',
    identityStatus: 400,
    identityBody: {
      success: false,
      code: 'INVALID_OR_EXPIRED_OTP',
      message: 'Mã OTP không hợp lệ hoặc đã hết hạn.',
    },
    expectedClientStatus: 400,
    expectedClientCode: 'INVALID_OR_EXPIRED_OTP',
    expectedInternalErrorLogged: false,
  },
  {
    name: '400 INVALID_OR_EXPIRED_RESET_GRANT -> Giữ nguyên client 400 Bước 3',
    identityStatus: 400,
    identityBody: {
      success: false,
      code: 'INVALID_OR_EXPIRED_RESET_GRANT',
      message: 'Bằng chứng Bước 3 hết hạn.',
    },
    expectedClientStatus: 400,
    expectedClientCode: 'INVALID_OR_EXPIRED_RESET_GRANT',
    expectedInternalErrorLogged: false,
  },
  {
    name: '503 SERVICE_UNAVAILABLE (blocklist thiếu, AUD-03 Bước 2/3, hoặc Redis outage) -> Giữ nguyên 503',
    identityStatus: 503,
    identityBody: { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Dịch vụ tạm gián đoạn.' },
    expectedClientStatus: 503,
    expectedClientCode: 'SERVICE_UNAVAILABLE',
    expectedInternalErrorLogged: true,
  },
  {
    name: '503 AUDIT_PERSISTENCE_UNAVAILABLE (NFR-SEC-02 lỗi lưu bền nguồn) -> Giữ nguyên 503',
    identityStatus: 503,
    identityBody: { success: false, code: 'AUDIT_PERSISTENCE_UNAVAILABLE', message: 'Không thể ghi nhận kiểm toán bảo mật.' },
    expectedClientStatus: 503,
    expectedClientCode: 'AUDIT_PERSISTENCE_UNAVAILABLE',
    expectedInternalErrorLogged: true,
  },
  {
    name: '401 UNAUTHORIZED_INTERNAL_CALL -> Chuyển thành client 500 INTERNAL_ERROR (cấm lộ 401)',
    identityStatus: 401,
    identityBody: { success: false, code: 'UNAUTHORIZED_INTERNAL_CALL', message: 'Sai internal key.' },
    expectedClientStatus: 500,
    expectedClientCode: 'INTERNAL_ERROR',
    expectedInternalErrorLogged: true,
  },
  {
    name: '400 MALFORMED_FORWARDED_IP -> Chuyển thành client 500 INTERNAL_ERROR',
    identityStatus: 400,
    identityBody: { success: false, code: 'MALFORMED_FORWARDED_IP', message: 'IP chuyển tiếp không hợp lệ.' },
    expectedClientStatus: 500,
    expectedClientCode: 'INTERNAL_ERROR',
    expectedInternalErrorLogged: true,
  },
  {
    name: '429 RATE_LIMIT_EXCEEDED -> Giữ nguyên 429 kèm Retry-After',
    identityStatus: 429,
    identityBody: { success: false, code: 'RATE_LIMIT_EXCEEDED', message: 'Quá giới hạn yêu cầu.' },
    headers: { retryAfter: '60' },
    expectedClientStatus: 429,
    expectedClientCode: 'RATE_LIMIT_EXCEEDED',
    expectedRetryAfter: '60',
    expectedInternalErrorLogged: false,
  },
  {
    name: 'Response sai schema / 502 kèm SENTINEL secret -> Fail-safe 500 INTERNAL_ERROR không rò sentinel',
    identityStatus: 502,
    identityBody: { unexpected: 'bad_gateway', debug: { otp: '012345', secret: 'SENTINEL_SECRET' } },
    expectedClientStatus: 500,
    expectedClientCode: 'INTERNAL_ERROR',
    expectedInternalErrorLogged: true,
    mustNotContainSentinels: ['012345', 'SENTINEL_SECRET'],
  },
  {
    name: '400 hợp schema nhưng upstream message chứa SENTINEL -> Dựng lại message từ allowlist, 0 rò sentinel hay số lần thử còn lại',
    identityStatus: 400,
    identityBody: {
      success: false,
      code: 'INVALID_OR_EXPIRED_OTP',
      message: 'DEBUG_LEAK: otp=SENTINEL_RAW_OTP attempts_left=2 secret=SENTINEL_SECRET',
    },
    expectedClientStatus: 400,
    expectedClientCode: 'INVALID_OR_EXPIRED_OTP',
    expectedClientMessage: PUBLIC_RECOVERY_ERROR_MESSAGES.INVALID_OR_EXPIRED_OTP,
    expectedInternalErrorLogged: false,
    mustNotContainSentinels: ['SENTINEL_RAW_OTP', 'attempts_left', 'SENTINEL_SECRET'],
  },
  {
    name: '429 hợp schema nhưng upstream message chứa SENTINEL -> Dựng lại từ allowlist + giữ Retry-After',
    identityStatus: 429,
    identityBody: {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Redis key=ident:SENTINEL_SECRET exceeded',
    },
    headers: { retryAfter: '60' },
    expectedClientStatus: 429,
    expectedClientCode: 'RATE_LIMIT_EXCEEDED',
    expectedClientMessage: PUBLIC_RECOVERY_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
    expectedRetryAfter: '60',
    expectedInternalErrorLogged: false,
    mustNotContainSentinels: ['SENTINEL_SECRET'],
  },
  {
    name: '503 hợp schema nhưng upstream message chứa SENTINEL -> Dựng lại từ allowlist, 0 rò sentinel',
    identityStatus: 503,
    identityBody: {
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'PG_URI=postgres://user:SENTINEL_SECRET@db',
    },
    expectedClientStatus: 503,
    expectedClientCode: 'SERVICE_UNAVAILABLE',
    expectedClientMessage: PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE,
    expectedInternalErrorLogged: true,
    mustNotContainSentinels: ['SENTINEL_SECRET'],
  },
  {
    name: '429 Retry-After header chứa SENTINEL / injection -> Sanitize và dựng lại Retry-After = 60, 0 rò sentinel',
    identityStatus: 429,
    identityBody: { success: false, code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limited' },
    headers: { retryAfter: '60; debug=SENTINEL_SECRET\r\nX-Inject: 1' },
    expectedClientStatus: 429,
    expectedClientCode: 'RATE_LIMIT_EXCEEDED',
    expectedClientMessage: PUBLIC_RECOVERY_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
    expectedRetryAfter: '60',
    expectedInternalErrorLogged: false,
    mustNotContainSentinels: ['SENTINEL_SECRET', 'X-Inject'],
  },
] as const;

/** Bộ Fixtures kiểm chứng dựng lại thông điệp HTTP 200 thành công phía Web BFF (`H3` & `M5`) */
export const PASSWORD_RECOVERY_BFF_SUCCESS_FIXTURES = [
  {
    name: '200 accepted hợp schema nhưng upstream message chứa SENTINEL -> Dựng lại UNIFIED_RECOVERY_ACCEPTED_MESSAGE',
    kind: 'accepted' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      message: 'INTERNAL_DEBUG: SENTINEL_SECRET account_exists=true',
      cooldownSeconds: 60,
    },
    expectedClientStatus: 200,
    expectedClientMessage: UNIFIED_RECOVERY_ACCEPTED_MESSAGE,
    mustNotContainSentinels: ['SENTINEL_SECRET', 'account_exists'],
  },
  {
    name: '200 verifyOtp hợp schema nhưng upstream trả thêm trường SENTINEL -> Lọc allowlist giữ đúng resetGrantToken & grantExpiresAt',
    kind: 'verifyOtp' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      verified: true,
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      grantExpiresAt: '2026-11-29T15:10:00.000Z',
      internalDebugLeak: 'SENTINEL_USER_UUID_SECRET',
    },
    expectedClientStatus: 200,
    expectedGrantExpiresAt: '2026-11-29T15:10:00.000Z',
    mustNotContainSentinels: ['SENTINEL_USER_UUID_SECRET', 'internalDebugLeak'],
  },
  {
    name: '200 verifyOtp năm nhuận hợp lệ 2024-02-29T23:59:59Z -> Chấp nhận & chuẩn hóa ISO UTC .000Z (M5)',
    kind: 'verifyOtp' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      verified: true,
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      grantExpiresAt: '2024-02-29T23:59:59Z',
    },
    expectedClientStatus: 200,
    expectedGrantExpiresAt: '2024-02-29T23:59:59.000Z',
  },
  {
    name: '200 verifyOtp mang timestamp 2026-02-29 (không nhuận) -> BFF fail-safe 500 INTERNAL_ERROR (M5)',
    kind: 'verifyOtp' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      verified: true,
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      grantExpiresAt: '2026-02-29T12:00:00.000Z',
    },
    expectedClientStatus: 500,
    mustNotContainSentinels: ['valid_opaque_grant_token_sample_43chars_abc'],
  },
  {
    name: '200 verifyOtp mang timestamp tháng/ngày sai 2026-02-30 / 2026-13-01 -> BFF fail-safe 500 INTERNAL_ERROR (M5)',
    kind: 'verifyOtp' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      verified: true,
      resetGrantToken: 'valid_opaque_grant_token_sample_43chars_abc',
      grantExpiresAt: '2026-02-30T12:00:00.000Z',
    },
    expectedClientStatus: 500,
    mustNotContainSentinels: ['valid_opaque_grant_token_sample_43chars_abc'],
  },
  {
    name: '200 confirm upstream với revokedClientSessionMatched=true + SENTINEL -> Ánh xạ currentClientSessionInvalidated=true (H3)',
    kind: 'confirm' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      message: 'PG_OK: hash=SENTINEL_SECRET',
      identityPasswordUpdated: true,
      identitySessionsRevoked: true,
      coreSyncStatus: 'PENDING_PROPAGATION',
      nextStep: 'SIGN_IN_REQUIRED',
      revokedClientSessionMatched: true,
    },
    expectedClientStatus: 200,
    expectedClientMessage: PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE,
    expectedCurrentClientSessionInvalidated: true,
    mustNotContainSentinels: ['SENTINEL_SECRET', 'PG_OK', 'revokedClientSessionMatched'],
  },
  {
    name: '200 confirm upstream với revokedClientSessionMatched=false -> Ánh xạ currentClientSessionInvalidated=false (H3)',
    kind: 'confirm' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      message: 'OK',
      identityPasswordUpdated: true,
      identitySessionsRevoked: true,
      coreSyncStatus: 'PENDING_PROPAGATION',
      nextStep: 'SIGN_IN_REQUIRED',
      revokedClientSessionMatched: false,
    },
    expectedClientStatus: 200,
    expectedClientMessage: PUBLIC_RECOVERY_CONFIRM_SUCCESS_MESSAGE,
    expectedCurrentClientSessionInvalidated: false,
  },
  {
    name: '200 confirm upstream THIẾU trường bắt buộc revokedClientSessionMatched -> BFF fail-safe 500 INTERNAL_ERROR (H3)',
    kind: 'confirm' as const,
    identityStatus: 200,
    identityBody: {
      success: true,
      message: 'OK',
      identityPasswordUpdated: true,
      identitySessionsRevoked: true,
      coreSyncStatus: 'PENDING_PROPAGATION',
      nextStep: 'SIGN_IN_REQUIRED',
    },
    expectedClientStatus: 500,
  },
] as const;

/** M5 — Bộ Fixtures kiểm lịch & năm nhuận cho chuỗi timestamp ISO UTC (TS/Python tương đương) */
export const PASSWORD_RECOVERY_TIMESTAMP_FIXTURES = [
  { input: '2026-11-29T15:10:00.000Z', valid: true, normalized: '2026-11-29T15:10:00.000Z' },
  { input: '2024-02-29T00:00:00Z', valid: true, normalized: '2024-02-29T00:00:00.000Z' },
  { input: '2026-02-29T00:00:00Z', valid: false, normalized: null },
  { input: '2026-02-30T12:00:00.000Z', valid: false, normalized: null },
  { input: '2026-13-01T00:00:00Z', valid: false, normalized: null },
  { input: '2026-11-29T24:00:00Z', valid: false, normalized: null },
  { input: '2026-11-29T15:10:00+07:00', valid: false, normalized: null },
] as const;

/** H6 — Bộ Fixtures chuẩn hóa IP canonical trước ký Edge Signer, kiểm BFF & băm khóa quota Identity */
export const PASSWORD_RECOVERY_IP_NORMALIZATION_FIXTURES = [
  { raw: '203.0.113.5', canonical: '203.0.113.5', validProofIp: true },
  { raw: '::ffff:203.0.113.5', canonical: '203.0.113.5', validProofIp: false },
  { raw: '0:0:0:0:0:ffff:cb00:7105', canonical: '203.0.113.5', validProofIp: false },
  { raw: '2001:0DB8:0000:0000:0000:0000:0000:0001', canonical: '2001:db8::1', validProofIp: false },
  { raw: '2001:db8::1', canonical: '2001:db8::1', validProofIp: true },
  { raw: '01.2.3.4', canonical: null, validProofIp: false },
  { raw: '203.0.113.5:443', canonical: null, validProofIp: false },
  { raw: 'fe80::1%eth0', canonical: null, validProofIp: false },
] as const;

/** H4 — Bộ Fixtures kiểm hợp đồng sống Cinema Core <-> Identity (0 fallback claims, mismatch -> 503 trước 403 owner) */
export const PASSWORD_RECOVERY_CORE_AUTHORIZE_FIXTURES = [
  {
    name: 'HTTP 200 + ALLOWED khớp (action, sub, sid, sessionEpoch) và đúng owner -> ALLOWED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_HOLD' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-a',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 200,
        rawResponse: {
          code: 'ALLOWED',
          allowed: true,
          action: 'CREATE_HOLD',
          sub: 'user-a',
          sid: 'sid-a1',
          authorizedSessionEpoch: 2,
          accountStatus: 'ACTIVE',
          emailVerified: true,
        },
      },
    },
    expectedAllowed: true,
  },
  {
    name: 'HTTP 200 + ALLOWED SAI action (CREATE_ORDER thay cho CREATE_HOLD) kể cả sai owner -> 503 AUTH_VERIFICATION_DEGRADED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_HOLD' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-b',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 200,
        rawResponse: {
          code: 'ALLOWED',
          allowed: true,
          action: 'CREATE_ORDER',
          sub: 'user-a',
          sid: 'sid-a1',
          authorizedSessionEpoch: 2,
          accountStatus: 'ACTIVE',
          emailVerified: true,
        },
      },
    },
    expectedAllowed: false,
    expectedStatus: 503 as const,
    expectedCode: 'AUTH_VERIFICATION_DEGRADED' as const,
  },
  {
    name: 'HTTP 200 + ALLOWED SAI sub/sid/epoch -> 503 AUTH_VERIFICATION_DEGRADED (0 fallback claims)',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_PAYMENT_INTENT' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-a',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 200,
        rawResponse: {
          code: 'ALLOWED',
          allowed: true,
          action: 'CREATE_PAYMENT_INTENT',
          sub: 'user-a',
          sid: 'sid-a1',
          authorizedSessionEpoch: 1,
          accountStatus: 'ACTIVE',
          emailVerified: true,
        },
      },
    },
    expectedAllowed: false,
    expectedStatus: 503 as const,
    expectedCode: 'AUTH_VERIFICATION_DEGRADED' as const,
  },
  {
    name: 'Sai cặp HTTP status/code (HTTP 403 + ALLOWED hoặc HTTP 200 + FORBIDDEN) kể cả sai owner -> 503 AUTH_VERIFICATION_DEGRADED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_HOLD' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-b',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 200,
        rawResponse: {
          code: 'FORBIDDEN',
          allowed: false,
          accountStatus: 'LOCKED',
          emailVerified: true,
          currentSessionEpoch: 2,
        },
      },
    },
    expectedAllowed: false,
    expectedStatus: 503 as const,
    expectedCode: 'AUTH_VERIFICATION_DEGRADED' as const,
  },
  {
    name: 'HTTP 401 SESSION_REVOKED từ Identity đi kèm sai owner -> 401 SESSION_REVOKED (ưu tiên 401 > 403 owner)',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_HOLD' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-b',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 401,
        rawResponse: {
          code: 'SESSION_REVOKED',
          allowed: false,
          accountStatus: 'ACTIVE',
          emailVerified: true,
          currentSessionEpoch: 3,
        },
      },
    },
    expectedAllowed: false,
    expectedStatus: 401 as const,
    expectedCode: 'SESSION_REVOKED' as const,
  },
  {
    name: 'HTTP 403 ACCOUNT_ACTION_RESTRICTED đúng owner (chuyển PENDING_CLOSURE sau khi cấp assertion) -> 403 ACCOUNT_ACTION_RESTRICTED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CREATE_ORDER' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-a',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 403,
        rawResponse: {
          code: 'ACCOUNT_ACTION_RESTRICTED',
          allowed: false,
          accountStatus: 'PENDING_CLOSURE',
          emailVerified: true,
          currentSessionEpoch: 2,
        },
      },
    },
    expectedAllowed: false,
    expectedStatus: 403 as const,
    expectedCode: 'ACCOUNT_ACTION_RESTRICTED' as const,
  },
  {
    name: 'REVISE_ORDER hợp lệ qua Identity -> ALLOWED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'REVISE_ORDER' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: true,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-a',
      identityAuthorizeCall: {
        reachable: true as const,
        httpStatus: 200,
        rawResponse: {
          code: 'ALLOWED',
          allowed: true,
          action: 'REVISE_ORDER',
          sub: 'user-a',
          sid: 'sid-a1',
          authorizedSessionEpoch: 2,
          accountStatus: 'ACTIVE',
          emailVerified: true,
        },
      },
    },
    expectedAllowed: true,
  },
  {
    name: 'CANCEL_OWNED_HOLD chưa xác minh email -> 403 EMAIL_VERIFICATION_REQUIRED',
    input: {
      claimsValid: true,
      localRevoked: false,
      localFreshnessHealthy: true,
      action: 'CANCEL_OWNED_HOLD' as const,
      claims: {
        iss: 'https://identity.internal',
        aud: 'cinema-core' as const,
        sub: 'user-a',
        sid: 'sid-a1',
        sessionEpoch: 2,
        claimVersion: 1 as const,
        accountStatus: 'ACTIVE' as const,
        emailVerified: false,
        iat: 1_764_400_000,
        exp: 1_764_400_120,
      },
      resourceOwnerUserId: 'user-a',
    },
    expectedAllowed: false,
    expectedStatus: 403 as const,
    expectedCode: 'EMAIL_VERIFICATION_REQUIRED' as const,
  },
] as const;

/** H5 — Bộ Fixtures ràng buộc ACK dịch vụ / consumer ACTIVE / ACK tương lai & cũ */
export const PASSWORD_RECOVERY_ACK_RULES_FIXTURES = [
  {
    name: 'ACK hợp lệ từ cinema-core cho consumer ACTIVE với acked <= last_seq',
    input: {
      authenticatedServicePrincipal: 'cinema-core',
      requestedConsumerId: 'cinema-core-revocation-projection',
      ackedContiguousSeq: 12,
      registeredConsumer: {
        consumerId: 'cinema-core-revocation-projection',
        servicePrincipal: 'cinema-core',
        status: 'ACTIVE' as const,
        lastAckedContiguousSeq: 10,
      },
      committedSourceLastSeq: 15,
    },
    expectedOk: true,
    expectedNextSeq: 12,
  },
  {
    name: 'ACK tương lai ackedContiguousSeq > committedSourceLastSeq -> 409 ACK_SEQ_AHEAD_OF_SOURCE',
    input: {
      authenticatedServicePrincipal: 'cinema-core',
      requestedConsumerId: 'cinema-core-revocation-projection',
      ackedContiguousSeq: 16,
      registeredConsumer: {
        consumerId: 'cinema-core-revocation-projection',
        servicePrincipal: 'cinema-core',
        status: 'ACTIVE' as const,
        lastAckedContiguousSeq: 10,
      },
      committedSourceLastSeq: 15,
    },
    expectedOk: false,
    expectedStatus: 409 as const,
    expectedCode: 'ACK_SEQ_AHEAD_OF_SOURCE' as const,
  },
  {
    name: 'ACK cũ/trùng acked < lastAcked -> Giữ đơn điệu GREATEST (idempotent)',
    input: {
      authenticatedServicePrincipal: 'cinema-core',
      requestedConsumerId: 'cinema-core-revocation-projection',
      ackedContiguousSeq: 8,
      registeredConsumer: {
        consumerId: 'cinema-core-revocation-projection',
        servicePrincipal: 'cinema-core',
        status: 'ACTIVE' as const,
        lastAckedContiguousSeq: 10,
      },
      committedSourceLastSeq: 15,
    },
    expectedOk: true,
    expectedNextSeq: 10,
  },
  {
    name: 'Sai danh tính dịch vụ gọi -> 403 UNAUTHORIZED_CONSUMER',
    input: {
      authenticatedServicePrincipal: 'notification-service',
      requestedConsumerId: 'cinema-core-revocation-projection',
      ackedContiguousSeq: 10,
      registeredConsumer: {
        consumerId: 'cinema-core-revocation-projection',
        servicePrincipal: 'cinema-core',
        status: 'ACTIVE' as const,
        lastAckedContiguousSeq: 10,
      },
      committedSourceLastSeq: 15,
    },
    expectedOk: false,
    expectedStatus: 403 as const,
    expectedCode: 'UNAUTHORIZED_CONSUMER' as const,
  },
  {
    name: 'Consumer RETIRED -> 409 CONSUMER_RETIRED',
    input: {
      authenticatedServicePrincipal: 'cinema-core',
      requestedConsumerId: 'legacy-projection',
      ackedContiguousSeq: 10,
      registeredConsumer: {
        consumerId: 'legacy-projection',
        servicePrincipal: 'cinema-core',
        status: 'RETIRED' as const,
        lastAckedContiguousSeq: 10,
      },
      committedSourceLastSeq: 15,
    },
    expectedOk: false,
    expectedStatus: 409 as const,
    expectedCode: 'CONSUMER_RETIRED' as const,
  },
  {
    name: 'Consumer lạ chưa đăng ký -> 404 UNKNOWN_CONSUMER',
    input: {
      authenticatedServicePrincipal: 'cinema-core',
      requestedConsumerId: 'unknown-projection',
      ackedContiguousSeq: 1,
      registeredConsumer: null,
      committedSourceLastSeq: 15,
    },
    expectedOk: false,
    expectedStatus: 404 as const,
    expectedCode: 'UNKNOWN_CONSUMER' as const,
  },
] as const;

/** H2 — Bộ Fixture mẫu tổng hợp kiểm MAC payload Notification (luân chuyển khóa, thiếu khóa, lệch MAC & 0 rò OTP) */
export const PASSWORD_RECOVERY_NOTIFICATION_MAC_SAMPLE = {
  purpose: 'PASSWORD_RESET' as const,
  templateVersion: 'v1' as const,
  idempotencyKey: 'pwd-reset/01937654-0000-7000-8000-000000000001',
  intentRefTag: 'intent_01937654_01',
  senderIdentity: {
    profile: 'SECURITY_AUTH_NOREPLY' as const,
    from: 'Cinora <no-reply@cinora.vn>',
    replyTo: 'hotro@cinora.vn',
    brandName: 'CINORA',
  },
  to: 'khachhang@example.com',
  userName: 'Nguyễn Văn A',
  otpCode: '012345',
  issuedAt: '2026-11-29T15:00:00.000Z',
  expiresAt: '2026-11-29T15:15:00.000Z',
  rendered: {
    subject: 'Mã xác thực OTP khôi phục mật khẩu CINORA',
    html: '<p>Mã OTP của bạn là <strong>012345</strong></p>',
    text: 'Mã OTP của bạn là 012345',
  },
} as const;

/** R7 — Bộ Fixture xác định (deterministic RNG) kiểm chống trùng mã OTP 6 số qua các lần phát hành */
export const PASSWORD_RECOVERY_OTP_DEDUP_FIXTURES = [
  {
    name: 'request/resend lượt RNG 1 trùng mã cũ 012345 -> bỏ qua, chọn lượt 2 654321 không trùng (0 lưu thô)',
    draws: ['012345', '654321'] as const,
    existingOtpsInWindow: [{ verificationId: 'verif-prev-1', otpHmacKeyId: 'otp-k1', rawOtp: '012345' }],
    expectedOk: true as const,
    expectedRawOtp: '654321',
    expectedDrawsUsed: 2,
  },
  {
    name: 'cạn 8 lượt RNG đều trùng trong cửa sổ 24h -> hủy phát hành an toàn (DEDUP_RETRY_EXHAUSTED)',
    draws: [
      '012345',
      '012345',
      '012345',
      '012345',
      '012345',
      '012345',
      '012345',
      '012345',
    ] as const,
    existingOtpsInWindow: [{ verificationId: 'verif-prev-1', otpHmacKeyId: 'otp-k1', rawOtp: '012345' }],
    expectedOk: false as const,
    expectedReason: 'DEDUP_RETRY_EXHAUSTED' as const,
  },
  {
    name: 'thiếu phiên bản khóa HMAC lịch sử trong cửa sổ 24h -> dừng an toàn không đè OTP đang chờ',
    draws: ['654321'] as const,
    existingOtpsInWindow: [{ verificationId: 'verif-prev-1', otpHmacKeyId: 'otp-retired-missing', rawOtp: '012345' }],
    expectedOk: false as const,
    expectedReason: 'MISSING_HISTORICAL_HMAC_KEY' as const,
  },
] as const;

/** R9 — Bộ Fixture kiểm đủ 4 điều kiện hồi phục HEALTHY và heartbeat gắn dấu thời gian nguồn */
export const PASSWORD_RECOVERY_CORE_HEALTH_RECOVERY_FIXTURES = [
  {
    name: 'tuyến khỏe với 0 sự kiện thu hồi mới (chỉ có heartbeat nguồn <= 15s + đủ 4 điều kiện) -> HEALTHY',
    input: {
      lastAppliedSourceSeq: 12,
      targetSourceWatermark: 12,
      hasContiguousSequenceGap: false,
      sourceHeartbeatEmittedAtUtcSeconds: 1000,
      nowUtcSeconds: 1012,
      allCoreInstanceCachesUpdated: true,
      ackPersistedToIdentity: true,
      pendingReseedAfter410: false,
    },
    expectedSyncHealth: 'HEALTHY' as const,
    expectedUnmet: [] as const,
  },
  {
    name: 'Debezium CDC dừng > 15s (sourceEmittedAt cũ 20s) dù watermark không đổi -> DEGRADED_SYNCING',
    input: {
      lastAppliedSourceSeq: 12,
      targetSourceWatermark: 12,
      hasContiguousSequenceGap: false,
      sourceHeartbeatEmittedAtUtcSeconds: 980,
      nowUtcSeconds: 1000,
      allCoreInstanceCachesUpdated: true,
      ackPersistedToIdentity: true,
      pendingReseedAfter410: false,
    },
    expectedSyncHealth: 'DEGRADED_SYNCING' as const,
    expectedUnmet: ['STALE_OR_MISSING_SOURCE_HEARTBEAT'] as const,
  },
  {
    name: 'lỗi ACK chưa persist (ackPersistedToIdentity=false) -> giữ DEGRADED_SYNCING dù projection cục bộ đủ',
    input: {
      lastAppliedSourceSeq: 13,
      targetSourceWatermark: 13,
      hasContiguousSequenceGap: false,
      sourceHeartbeatEmittedAtUtcSeconds: 1005,
      nowUtcSeconds: 1010,
      allCoreInstanceCachesUpdated: true,
      ackPersistedToIdentity: false,
      pendingReseedAfter410: false,
    },
    expectedSyncHealth: 'DEGRADED_SYNCING' as const,
    expectedUnmet: ['CACHE_OR_ACK_INCOMPLETE'] as const,
  },
  {
    name: 'instance cache phụ cập nhật chậm (allCoreInstanceCachesUpdated=false) -> chưa chuyển HEALTHY',
    input: {
      lastAppliedSourceSeq: 13,
      targetSourceWatermark: 13,
      hasContiguousSequenceGap: false,
      sourceHeartbeatEmittedAtUtcSeconds: 1005,
      nowUtcSeconds: 1010,
      allCoreInstanceCachesUpdated: false,
      ackPersistedToIdentity: true,
      pendingReseedAfter410: false,
    },
    expectedSyncHealth: 'DEGRADED_SYNCING' as const,
    expectedUnmet: ['CACHE_OR_ACK_INCOMPLETE'] as const,
  },
  {
    name: 'vướng 410 chưa hoàn tất reseed -> giữ DEGRADED_SYNCING dù nhận heartbeat mới',
    input: {
      lastAppliedSourceSeq: 13,
      targetSourceWatermark: 13,
      hasContiguousSequenceGap: false,
      sourceHeartbeatEmittedAtUtcSeconds: 1008,
      nowUtcSeconds: 1010,
      allCoreInstanceCachesUpdated: true,
      ackPersistedToIdentity: true,
      pendingReseedAfter410: true,
    },
    expectedSyncHealth: 'DEGRADED_SYNCING' as const,
    expectedUnmet: ['UNRESOLVED_410_RESEED_REQUIRED'] as const,
  },
] as const;
