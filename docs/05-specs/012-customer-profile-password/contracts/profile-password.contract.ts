/**
 * A-04 Customer Profile, Password Change & 2-Step Email Change Contract Definitions (v0.3.6 — R1, R2a/R2b, R4a/R4b, R5 Fixed; R3/R6 Kept)
 *
 * Path: docs/05-specs/012-customer-profile-password/contracts/profile-password.contract.ts
 * Target Package: packages/contracts/src/auth/profile.ts (sau khi duyệt Plan & chạy /speckit-tasks)
 *
 * Ràng buộc tuân thủ Constitution v2.0.1 Nguyên tắc III & ADR-0014:
 * - Toàn bộ Wire Schemas thuần túy cấu trúc bằng Zod 4 (`z.strictObject`), tương thích 100%
 *   `z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })` để sinh Pydantic v2 cho Python Agent.
 * - Tuyệt đối KHÔNG gọi `.trim()`, `.toLowerCase()`, `.normalize()`, `.refine()` hay `.transform()`
 *   trực tiếp bên trong Wire Schema; mọi hàm chuẩn hóa/kiểm định đặt tách biệt ở Application Helpers.
 * - Giữ nguyên `AuthUserSnapshotSchema` & `AuthSnapshotSchema` của A-03 (`006`), tái sử dụng `CANONICAL_VN_PHONE_REGEX` & helpers.
 */

import { z } from 'zod';
import {
  AccountStatusSchema,
  AuthSnapshotSchema,
  CANONICAL_VN_PHONE_REGEX,
  normalizeEmail,
  normalizePhoneNumber,
  SessionModeSchema,
} from '../../../../packages/contracts/src/auth/schemas.ts';

// ============================================================================
// 1. Chính sách & Ngưỡng đã khóa (SP-01..SP-06, Q1..Q3, PWD-001..005, N9)
// ============================================================================

export const CUSTOMER_PROFILE_TIMEZONE = 'Asia/Ho_Chi_Minh' as const; // SP-06 = A
export const A03_MAX_LOGIN_BODY_BYTES = 16_384 as const; // N9: Giữ 16 KiB cố định của A-03 (`006`)
export const PASSWORD_FIELD_MAX_UTF16_CODE_UNITS = 16_384 as const; // N9: Khớp `schemas.ts` `z.string().max(16_384)` (UTF-16 code units)
export const LEGACY_SCRYPT_MIN_NFKC_UTF8_BYTES = 6 as const; // N9: `password-hash.ts:112` `[6, 72]` UTF-8 bytes sau NFKC
export const LEGACY_SCRYPT_MAX_NFKC_UTF8_BYTES = 72 as const; // N9: `password-hash.ts:112` không cắt chuỗi
// N9: 3 trường mật khẩu tối đa 16_384 code units/trường; trường hợp xấu nhất JSON escaping `\uXXXX` (6 B/code unit)
// = 3 * 16_384 * 6 + 60 B khung JSON = 294_972 UTF-8 bytes -> chốt 320 KiB = 327_680 bytes đồng bộ Web BFF & Identity.
export const A04_MAX_MUTATION_BODY_BYTES = 327_680 as const;

export const NEW_PASSWORD_MIN_CODEPOINTS = 15 as const; // PWD-001..003
export const NEW_PASSWORD_MAX_CODEPOINTS = 128 as const;

export const REAUTH_MAX_FAILED_ATTEMPTS = 5 as const; // SP-02 & SP-05
export const REAUTH_WINDOW_MINUTES = 15 as const;

export const EMAIL_CHANGE_OTP_LENGTH = 6 as const; // Q2 = B, SP-02
export const EMAIL_CHANGE_OTP_TTL_MINUTES = 15 as const;
export const EMAIL_CHANGE_OTP_MAX_FAILED_ATTEMPTS = 5 as const;
export const EMAIL_CHANGE_MAX_DISTINCT_OTP_GENERATION_ATTEMPTS = 8 as const; // H3: chống 2 OTP trùng nhau
export const EMAIL_CHANGE_ACCOUNT_OTP_FAIL_BUDGET = 15 as const;
export const EMAIL_CHANGE_ACCOUNT_OTP_FAIL_WINDOW_MINUTES = 60 as const;
export const EMAIL_CHANGE_RESEND_COOLDOWN_SECONDS = 60 as const;
export const EMAIL_CHANGE_MAX_REQUESTS_PER_USER_WINDOW = 3 as const;
export const EMAIL_CHANGE_REQUEST_WINDOW_MINUTES = 15 as const;
export const EMAIL_CHANGE_MAX_NEW_INTENTS_PER_RECIPIENT_WINDOW = 3 as const; // SP-02 = A (3A)
export const EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS = 5 as const; // SP-02 = A (1A: 1 đầu + 4 retry)
export const EMAIL_CHANGE_RETRY_DELAYS_SECONDS = [15, 45, 120, 240] as const; // SP-02 = A (2A tuần tự)
export const MFA_SESSION_RECOVERY_TTL_SECONDS = 90 as const; // R1: hạn phục hồi ngắn tại server gắn client gốc
export const MFA_RECOVERY_COOKIE_NAME = '__Host-auth.mfa_recovery' as const; // R1: Secure, HttpOnly, Path=/, 0 Domain
export const AUTH_SHARED_COORD_STORAGE_KEY = 'cinora.auth.coord.v1' as const; // R1: marker không bí mật liên tab đọc dưới AUTH_LOCK_NAME
export const CLAIM_CHECK_HTTP_POST_PROCESS_MARGIN_MS = 1_000 as const; // R2a: biên dự phòng tối thiểu cho chờ ACK + ghi /turn-outcome
export const CORE_REVOCATION_HEARTBEAT_STALE_SECONDS = 15 as const; // R5 khớp 008 CORE_HEARTBEAT_STALE_SECONDS
export const REVOCATION_CDC_OP_HEADER = 'x-cdc-op' as const; // R5: HeaderFrom$Value sao chép trường envelope `op` trước EventRouter
export const REVOCATION_KAFKA_TOPIC = 'outbox.event.revocation' as const; // R5: topic connector revocation tách riêng A-02

export const OTP_CODE_REGEX = /^\d{6}$/;
export const ISO_DATE_YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const VI_DATE_DMY_REGEX = /^(\d{2})\/(\d{2})\/(\d{4})$/;

// ============================================================================
// 2. Enum & Mã lỗi chuẩn hóa (Đồng khớp 100% giữa Contract & endpoints.md)
// ============================================================================

export const ProfileGenderSchema = z.enum(['MALE', 'FEMALE', 'OTHER']);
export type ProfileGender = z.infer<typeof ProfileGenderSchema>;

export const EmailChangeSideSchema = z.enum(['OLD', 'NEW']);
export type EmailChangeSide = z.infer<typeof EmailChangeSideSchema>;

export const EmailChangeRequestStatusSchema = z.enum([
  'PENDING_VERIFICATION',
  'COMPLETED',
  'CANCELLED',
  'SUPERSEDED',
  'EXPIRED',
  'REVOKED',
]);
export type EmailChangeRequestStatus = z.infer<typeof EmailChangeRequestStatusSchema>;

export const ProfileErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  ACCOUNT_READ_ONLY: 'ACCOUNT_READ_ONLY', // Q3 = A: PENDING_CLOSURE chỉ đọc
  PROFILE_CONFLICT: 'PROFILE_CONFLICT', // M1 optimistic version mismatch (kèm latestProfile)
  PROFILE_NAME_INVALID: 'PROFILE_NAME_INVALID', // M1 tên trống sau trim hoặc sai định dạng
  PROFILE_PHONE_INVALID: 'PROFILE_PHONE_INVALID', // M1 SĐT sai định dạng (tuyệt đối không biến thành xóa!)
  PROFILE_PHONE_UNAVAILABLE: 'PROFILE_PHONE_UNAVAILABLE', // Trùng SĐT chuẩn hóa tài khoản khác (trung tính)
  PROFILE_DOB_INVALID: 'PROFILE_DOB_INVALID',
  PROFILE_DOB_IN_FUTURE: 'PROFILE_DOB_IN_FUTURE', // Vượt quá "hôm nay" Asia/Ho_Chi_Minh
  CURRENT_PASSWORD_REQUIRED: 'CURRENT_PASSWORD_REQUIRED', // SP-05 = A khi thêm/đổi/xóa SĐT
  INVALID_CURRENT_PASSWORD: 'INVALID_CURRENT_PASSWORD',
  REAUTH_RATE_LIMITED: 'REAUTH_RATE_LIMITED', // 5 sai / 15m dùng chung
  PASSWORD_POLICY_VIOLATION: 'PASSWORD_POLICY_VIOLATION',
  COMPROMISED_PASSWORD_REUSE: 'COMPROMISED_PASSWORD_REUSE', // HIGH-1
  PASSWORD_UNCHANGED: 'PASSWORD_UNCHANGED', // SP-06 = A chưa lộ + trùng bí mật cũ
  EMAIL_CHANGE_SAME_AS_CURRENT: 'EMAIL_CHANGE_SAME_AS_CURRENT',
  EMAIL_CHANGE_COOLDOWN: 'EMAIL_CHANGE_COOLDOWN',
  EMAIL_CHANGE_QUOTA_EXCEEDED: 'EMAIL_CHANGE_QUOTA_EXCEEDED',
  EMAIL_CHANGE_SESSION_MISMATCH: 'EMAIL_CHANGE_SESSION_MISMATCH', // SP-03 = A (phiên B)
  EMAIL_CHANGE_REQUEST_NOT_FOUND: 'EMAIL_CHANGE_REQUEST_NOT_FOUND', // H2 requestId không tồn tại / sai chủ
  EMAIL_CHANGE_REQUEST_EXPIRED: 'EMAIL_CHANGE_REQUEST_EXPIRED', // H2 yêu cầu quá hạn 15m
  EMAIL_CHANGE_REQUEST_SUPERSEDED: 'EMAIL_CHANGE_REQUEST_SUPERSEDED', // H2 X đã bị Y thay thế / hủy
  EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED: 'EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED',
  EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED: 'EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED',
  EMAIL_CHANGE_OTP_BUDGET_EXCEEDED: 'EMAIL_CHANGE_OTP_BUDGET_EXCEEDED', // 15/60m xuyên chu kỳ
  EMAIL_CHANGE_NOT_READY: 'EMAIL_CHANGE_NOT_READY', // Thiếu 1 trong 2 phía OTP
  EMAIL_CHANGE_TARGET_CONFLICT: 'EMAIL_CHANGE_TARGET_CONFLICT', // SP-01 = A + M3 chốt UNIQUE thất bại
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE', // Fail-closed Redis/blocklist/audit/H3 cạn RNG
} as const;
export type ProfileErrorCode = (typeof ProfileErrorCode)[keyof typeof ProfileErrorCode];

export const ProfileErrorCodeSchema = z.enum([
  ProfileErrorCode.BAD_REQUEST,
  ProfileErrorCode.PAYLOAD_TOO_LARGE,
  ProfileErrorCode.UNAUTHENTICATED,
  ProfileErrorCode.FORBIDDEN,
  ProfileErrorCode.ACCOUNT_READ_ONLY,
  ProfileErrorCode.PROFILE_CONFLICT,
  ProfileErrorCode.PROFILE_NAME_INVALID,
  ProfileErrorCode.PROFILE_PHONE_INVALID,
  ProfileErrorCode.PROFILE_PHONE_UNAVAILABLE,
  ProfileErrorCode.PROFILE_DOB_INVALID,
  ProfileErrorCode.PROFILE_DOB_IN_FUTURE,
  ProfileErrorCode.CURRENT_PASSWORD_REQUIRED,
  ProfileErrorCode.INVALID_CURRENT_PASSWORD,
  ProfileErrorCode.REAUTH_RATE_LIMITED,
  ProfileErrorCode.PASSWORD_POLICY_VIOLATION,
  ProfileErrorCode.COMPROMISED_PASSWORD_REUSE,
  ProfileErrorCode.PASSWORD_UNCHANGED,
  ProfileErrorCode.EMAIL_CHANGE_SAME_AS_CURRENT,
  ProfileErrorCode.EMAIL_CHANGE_COOLDOWN,
  ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED,
  ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH,
  ProfileErrorCode.EMAIL_CHANGE_REQUEST_NOT_FOUND,
  ProfileErrorCode.EMAIL_CHANGE_REQUEST_EXPIRED,
  ProfileErrorCode.EMAIL_CHANGE_REQUEST_SUPERSEDED,
  ProfileErrorCode.EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED,
  ProfileErrorCode.EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED,
  ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED,
  ProfileErrorCode.EMAIL_CHANGE_NOT_READY,
  ProfileErrorCode.EMAIL_CHANGE_TARGET_CONFLICT,
  ProfileErrorCode.SERVICE_UNAVAILABLE,
]);

// ============================================================================
// 3. Wire Schemas thuần túy cấu trúc (Draft-07 JSON Schema Compatible)
// ============================================================================

export const PendingEmailChangeViewSchema = z.strictObject({
  requestId: z.uuid(),
  stateVersion: z.number().int().min(1),
  maskedCurrentEmail: z.string().min(3).max(320),
  maskedNewEmail: z.string().min(3).max(320),
  status: EmailChangeRequestStatusSchema,
  oldVerified: z.boolean(),
  newVerified: z.boolean(),
  readyToCommit: z.boolean(),
  expiresAt: z.iso.datetime(),
  resendAvailableAt: z.iso.datetime(),
  belongsToCurrentSession: z.boolean(),
});
export type PendingEmailChangeView = z.infer<typeof PendingEmailChangeViewSchema>;

/** R1: Phản hồi bước mật khẩu khi tài khoản bật MFA — không chứa mfaRecoveryProof (proof đi qua cookie __Host-auth.mfa_recovery) */
export const SignInMfaChallengeResponseSchema = z.strictObject({
  status: z.literal('MFA_REQUIRED'),
  challengeId: z.uuid(),
  challengeExpiresAt: z.iso.datetime(),
  recoveryTtlSeconds: z.literal(MFA_SESSION_RECOVERY_TTL_SECONDS),
  allowedMethods: z.array(z.enum(['TOTP', 'BACKUP_CODE'])).min(1),
});
export type SignInMfaChallengeResponse = z.infer<typeof SignInMfaChallengeResponseSchema>;

/** R1: Hợp đồng thô Identity cho `sign-in/identifier` & `sign-in/email` (giữ nguyên `AuthSnapshotSchema` 006 khi không MFA) */
export const IdentitySignInResponseSchema = z.union([
  AuthSnapshotSchema,
  SignInMfaChallengeResponseSchema,
]);
export type IdentitySignInResponse = z.infer<typeof IdentitySignInResponseSchema>;

/**
 * R1: Envelope Web BFF `{ success, data, timestamp }` chuyên biệt cho tuyến `POST /api/auth/sign-in/{identifier,email}`.
 * Giữ nguyên `ApiAuthSnapshotResponseSchema` 006 cho nhánh không MFA, `get-session`, `touch` và `POST /api/auth/verify-mfa`.
 */
export const ApiSignInResponseSchema = z.strictObject({
  success: z.literal(true),
  data: IdentitySignInResponseSchema,
  message: z.string().optional(),
  timestamp: z.iso.datetime(),
});
export type ApiSignInResponse = z.infer<typeof ApiSignInResponseSchema>;

/** R1: Tuyến tiếp tục MFA `POST /api/auth/verify-mfa` tách rõ 2 nhánh request (`VERIFY` vs `RECOVER_SESSION`) */
export const VerifyMfaSubmitRequestSchema = z.strictObject({
  action: z.literal('VERIFY'),
  challengeId: z.uuid(),
  method: z.enum(['TOTP', 'BACKUP_CODE']),
  code: z.string().min(6).max(32),
});
export const VerifyMfaRecoverSessionRequestSchema = z.strictObject({
  action: z.literal('RECOVER_SESSION'),
  challengeId: z.uuid(),
});
export const VerifyMfaRequestSchema = z.union([
  VerifyMfaSubmitRequestSchema,
  VerifyMfaRecoverSessionRequestSchema,
]);
export type VerifyMfaRequest = z.infer<typeof VerifyMfaRequestSchema>;

/** Response GET /api/profile (RFC 9110 §9.2.1 Safe Read, no-store, private)
 * R4b: Có duy nhất một `emailChangeRevision` công khai theo phạm vi projection `(userId, session.id)` (không dùng bộ đếm toàn tài khoản).
 */
export const CustomerProfileViewSchema = z.strictObject({
  userId: z.uuid(),
  name: z.string().min(1).max(120),
  email: z.email().max(320),
  emailVerified: z.boolean(),
  phoneNumber: z.string().regex(CANONICAL_VN_PHONE_REGEX).nullable(),
  dateOfBirth: z.string().regex(ISO_DATE_YMD_REGEX).nullable(),
  gender: ProfileGenderSchema.nullable(),
  accountStatus: AccountStatusSchema,
  passwordUpdatedAt: z.iso.datetime().nullable(),
  passwordCompromised: z.boolean(),
  version: z.number().int().min(1),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(), // R4a: clock_timestamp() lấy trong cùng câu SQL snapshot với emailChangeRevision & pendingEmailChange
  session: z.strictObject({
    id: z.uuid(),
    mode: SessionModeSchema,
    expiresAt: z.iso.datetime(),
    absoluteExpiresAt: z.iso.datetime(),
  }),
  pendingEmailChange: PendingEmailChangeViewSchema.nullable(),
});
export type CustomerProfileView = z.infer<typeof CustomerProfileViewSchema>;

/** Request PATCH /api/profile (M1: chỉ `null` tường minh mới là xóa trắng SĐT/DOB/gender) */
export const UpdateCustomerProfileRequestSchema = z.strictObject({
  name: z.string().min(1).max(120),
  phoneNumber: z.string().min(1).max(32).nullable(),
  dateOfBirth: z.string().regex(ISO_DATE_YMD_REGEX).nullable(),
  gender: ProfileGenderSchema.nullable(),
  expectedVersion: z.number().int().min(1),
  currentPassword: z.string().min(1).max(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS).optional(),
});
export type UpdateCustomerProfileRequest = z.infer<typeof UpdateCustomerProfileRequestSchema>;

/** Response 200 OK cho PATCH /api/profile */
export const UpdateCustomerProfileResponseSchema = z.strictObject({
  profile: CustomerProfileViewSchema,
  phoneNumberChanged: z.boolean(),
});
export type UpdateCustomerProfileResponse = z.infer<typeof UpdateCustomerProfileResponseSchema>;

/** Payload lỗi 409 PROFILE_CONFLICT kèm bản hồ sơ mới nhất để người dùng đối chiếu (M1) */
export const ProfileConflictErrorResponseSchema = z.strictObject({
  success: z.literal(false),
  error: z.strictObject({
    code: z.literal(ProfileErrorCode.PROFILE_CONFLICT),
    message: z.string().min(1),
    latestProfile: CustomerProfileViewSchema,
  }),
  timestamp: z.iso.datetime(),
});
export type ProfileConflictErrorResponse = z.infer<typeof ProfileConflictErrorResponseSchema>;

/**
 * Response lỗi chung cho mọi lỗi A-04 còn lại (`N6`: giữ schema chung KHÔNG gắn `requestId` để tránh làm oracle
 * cho yêu cầu chưa xác thực hoặc sai chủ; client dùng `shouldApplyEmailChangeOutcome` gắn kết quả với ngữ cảnh lúc gửi).
 */
export const ProfileErrorResponseSchema = z.strictObject({
  success: z.literal(false),
  error: z.strictObject({
    code: ProfileErrorCodeSchema,
    message: z.string().min(1),
    field: z.string().min(1).optional(),
    retryAfterSeconds: z.number().int().positive().optional(),
  }),
  timestamp: z.iso.datetime(),
});
export type ProfileErrorResponse = z.infer<typeof ProfileErrorResponseSchema>;

/** Request POST /api/profile/password (`N9`: mọi giới hạn `.max` khớp UTF-16 code units `16_384` nằm gọn trong `320 KiB` JSON) */
export const ChangeCustomerPasswordRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS),
  newPassword: z.string().min(1).max(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS),
  confirmPassword: z.string().min(1).max(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS),
});
export type ChangeCustomerPasswordRequest = z.infer<typeof ChangeCustomerPasswordRequestSchema>;

export const ChangeCustomerPasswordResponseSchema = z.strictObject({
  changed: z.literal(true),
  currentSessionRevoked: z.literal(true),
  redirectTo: z.literal('/auth/login'),
});
export type ChangeCustomerPasswordResponse = z.infer<typeof ChangeCustomerPasswordResponseSchema>;

/** Response GET /api/profile/email-change/current (H2, R4a/R4b & SP-03 = A)
 * R4a/R4b: `emailChangeRevision` gắn `(userId, sessionId)` và `observedAt` (`clock_timestamp()`) do Identity đọc cùng 1 câu lệnh SQL snapshot.
 */
export const GetCurrentEmailChangeResponseSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  pendingRequest: PendingEmailChangeViewSchema.nullable(),
});
export type GetCurrentEmailChangeResponse = z.infer<typeof GetCurrentEmailChangeResponseSchema>;

/** Request POST /api/profile/email-change/initiate (`SP-01 = A` trì hoãn xung đột email) */
export const InitiateEmailChangeRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(PASSWORD_FIELD_MAX_UTF16_CODE_UNITS),
  newEmail: z.email().max(254),
});
export type InitiateEmailChangeRequest = z.infer<typeof InitiateEmailChangeRequestSchema>;

export const InitiateEmailChangeResponseSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  request: PendingEmailChangeViewSchema,
  message: z.string().min(1),
});
export type InitiateEmailChangeResponse = z.infer<typeof InitiateEmailChangeResponseSchema>;

/** Request POST /api/profile/email-change/verify-otp (`H2`: BẮT BUỘC `requestId`, `OLD`/`NEW` độc lập hoặc `OLD || NEW`) */
export const VerifyEmailChangeOtpRequestSchema = z.strictObject({
  requestId: z.uuid(),
  side: EmailChangeSideSchema,
  otpCode: z.string().regex(OTP_CODE_REGEX),
});
export type VerifyEmailChangeOtpRequest = z.infer<typeof VerifyEmailChangeOtpRequestSchema>;

export const VerifyEmailChangeOtpResponseSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  requestId: z.uuid(),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  verifiedSide: EmailChangeSideSchema,
  idempotentSideReplay: z.boolean(),
  request: PendingEmailChangeViewSchema,
});
export type VerifyEmailChangeOtpResponse = z.infer<typeof VerifyEmailChangeOtpResponseSchema>;

/** Request POST /api/profile/email-change/cancel (`H2`: BẮT BUỘC `requestId`, chỉ phiên A khởi tạo) */
export const CancelEmailChangeRequestSchema = z.strictObject({
  requestId: z.uuid(),
});
export type CancelEmailChangeRequest = z.infer<typeof CancelEmailChangeRequestSchema>;

export const CancelEmailChangeResponseSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  requestId: z.uuid(),
  cancelled: z.literal(true),
  status: z.literal('CANCELLED'),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
});
export type CancelEmailChangeResponse = z.infer<typeof CancelEmailChangeResponseSchema>;

/** Request POST /api/profile/email-change/commit (`H2`: BẮT BUỘC `requestId`, chỉ phiên A khởi tạo) */
export const CommitEmailChangeRequestSchema = z.strictObject({
  requestId: z.uuid(),
});
export type CommitEmailChangeRequest = z.infer<typeof CommitEmailChangeRequestSchema>;

export const CommitEmailChangeResponseSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  requestId: z.uuid(),
  completed: z.literal(true),
  newEmail: z.email().max(320),
  emailVerified: z.literal(true),
  currentSessionPreserved: z.literal(true),
  otherSessionsRevoked: z.boolean(),
  idempotentReplay: z.boolean(),
  emailChangeRevision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
});
export type CommitEmailChangeResponse = z.infer<typeof CommitEmailChangeResponseSchema>;

// ============================================================================
// 4. Hợp đồng Nội bộ Tương thích `A-02` & `008` (N2, N3, N4, H7, H8, H9, M4)
// ============================================================================

export const SecurityMailPurposeSchema = z.enum([
  'EMAIL_VERIFICATION',
  'EMAIL_CHANGE_OLD',
  'EMAIL_CHANGE_NEW',
  'EMAIL_CHANGE_CONFIRMED_NOTICE',
]);
export type SecurityMailPurpose = z.infer<typeof SecurityMailPurposeSchema>;

/** N3: Outbox Notification v1 (nguyên bản A-02 `EMAIL_VERIFICATION` — 0 phá vỡ reader A-02) */
export const OutboxNotificationClaimCheckV1EventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: z.uuid(),
  claimId: z.uuid(),
  purpose: z.literal('EMAIL_VERIFICATION'),
  emailVersion: z.number().int().positive(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

/** N3: Outbox Notification v2 OTP Đổi email (`EMAIL_CHANGE_OLD` | `EMAIL_CHANGE_NEW`) */
export const OutboxNotificationClaimCheckV2OtpEventSchema = z.strictObject({
  schemaVersion: z.literal(2),
  eventId: z.uuid(),
  claimId: z.uuid(),
  requestId: z.uuid(),
  purpose: z.enum(['EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW']),
  emailVersion: z.number().int().positive(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

/** N3/H8: Outbox Notification v2 Thư xác nhận sau chốt BR-33 (không OTP, ngoài quota OTP) */
export const OutboxNotificationClaimCheckV2NoticeEventSchema = z.strictObject({
  schemaVersion: z.literal(2),
  eventId: z.uuid(),
  claimId: z.uuid(),
  requestId: z.uuid(),
  purpose: z.literal('EMAIL_CHANGE_CONFIRMED_NOTICE'),
  emailVersion: z.number().int().positive(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export const OutboxNotificationClaimCheckEventSchema = z.union([
  OutboxNotificationClaimCheckV1EventSchema,
  OutboxNotificationClaimCheckV2OtpEventSchema,
  OutboxNotificationClaimCheckV2NoticeEventSchema,
]);
export type OutboxNotificationClaimCheckEvent = z.infer<typeof OutboxNotificationClaimCheckEventSchema>;

/**
 * N2/N3/R2a/R2b: Request `POST /api/internal/claim-check/consume`
 * - R2b: Tách schema strict riêng cho `A-02 v1` và từng action `A-04 v2` (`ACQUIRE`, `TAKE_OVER`, `REPLAY_LEASE`),
 *   tuyệt đối không cho thiếu/lẫn trường giữa các action; Identity tự chọn giao thức theo `claim.purpose` trong DB.
 * - Với `A-04 v2`, **Identity là nguồn duy nhất có thẩm quyền cấp `leaseEpoch`, `leaseToken`, `leaseExpiresAt` theo `clock_timestamp()`**:
 *   - `ACQUIRE` (`acquisitionId`, `workerId`): mở lượt và cấp lease lần đầu (hoặc cấp lại idempotent khi mất ACK với đúng `acquisitionId`).
 *   - `TAKE_OVER` (`acquisitionId`, `workerId`): CHỈ được Identity cho phép khi lượt ở `'IN_FLIGHT'`, `dispatch_started_at IS NULL`,
 *     và (`released_at IS NOT NULL` HOẶC `clock_timestamp() >= lease_expires_at`); tăng `leaseEpoch`, sinh `leaseToken` & `leaseExpiresAt` mới
 *     và **đặt lại `released_at = NULL` trong cùng TX**. Nếu `dispatch_started_at IS NOT NULL` → đóng lượt sang `'UNKNOWN_OUTCOME'` (409).
 *   - `REPLAY_LEASE` (`workerId`, `leaseEpoch`, `leaseToken`): kiểm điều kiện lease hiệu lực dùng chung để đọc lại payload khi `IN_FLIGHT`.
 */
export const InternalClaimCheckConsumeActionSchema = z.enum(['ACQUIRE', 'TAKE_OVER', 'REPLAY_LEASE']);
export type InternalClaimCheckConsumeAction = z.infer<typeof InternalClaimCheckConsumeActionSchema>;

export const InternalClaimCheckConsumeV1RequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
});
export type InternalClaimCheckConsumeV1Request = z.infer<typeof InternalClaimCheckConsumeV1RequestSchema>;

export const InternalClaimCheckConsumeAcquireRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  action: z.literal('ACQUIRE'),
  workerId: z.string().min(1).max(128),
  acquisitionId: z.uuid(),
});
export type InternalClaimCheckConsumeAcquireRequest = z.infer<typeof InternalClaimCheckConsumeAcquireRequestSchema>;

export const InternalClaimCheckConsumeTakeOverRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  action: z.literal('TAKE_OVER'),
  workerId: z.string().min(1).max(128),
  acquisitionId: z.uuid(),
});
export type InternalClaimCheckConsumeTakeOverRequest = z.infer<typeof InternalClaimCheckConsumeTakeOverRequestSchema>;

export const InternalClaimCheckConsumeReplayLeaseRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  action: z.literal('REPLAY_LEASE'),
  workerId: z.string().min(1).max(128),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
});
export type InternalClaimCheckConsumeReplayLeaseRequest = z.infer<typeof InternalClaimCheckConsumeReplayLeaseRequestSchema>;

export const InternalClaimCheckConsumeRequestSchema = z.union([
  InternalClaimCheckConsumeV1RequestSchema,
  InternalClaimCheckConsumeAcquireRequestSchema,
  InternalClaimCheckConsumeTakeOverRequestSchema,
  InternalClaimCheckConsumeReplayLeaseRequestSchema,
]);
export type InternalClaimCheckConsumeRequest = z.infer<typeof InternalClaimCheckConsumeRequestSchema>;

/** N3: Phản hồi OTP v1 nguyên bản A-02 (`EMAIL_VERIFICATION` — KHÔNG có `kind`/`purpose` trên wire) */
export const InternalClaimCheckConsumeReadyA02OtpSchema = z.strictObject({
  deliver: z.literal(true),
  toEmail: z.email().max(320),
  otp: z.string().regex(OTP_CODE_REGEX),
  expiresAt: z.iso.datetime(),
});

/** N3/R2: Phản hồi OTP v2 cho Đổi email (`EMAIL_CHANGE_OLD` | `EMAIL_CHANGE_NEW`, kèm lease & idempotencyKey do Identity cấp) */
export const InternalClaimCheckConsumeReadyEmailChangeOtpSchema = z.strictObject({
  deliver: z.literal(true),
  schemaVersion: z.literal(2),
  kind: z.literal('OTP'),
  purpose: z.enum(['EMAIL_CHANGE_OLD', 'EMAIL_CHANGE_NEW']),
  requestId: z.uuid(),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  idempotencyKey: z.string().min(1).max(128),
  toEmail: z.email().max(320),
  otp: z.string().regex(OTP_CODE_REGEX),
  expiresAt: z.iso.datetime(),
});

/** N3/H8/R2: Thư xác nhận sau chốt BR-33 (kiểu riêng không chứa `otp`, kèm lease & idempotencyKey do Identity cấp) */
export const InternalClaimCheckConsumeReadyNoticeSchema = z.strictObject({
  deliver: z.literal(true),
  schemaVersion: z.literal(2),
  kind: z.literal('EMAIL_CHANGE_COMPLETED_NOTICE'),
  purpose: z.literal('EMAIL_CHANGE_CONFIRMED_NOTICE'),
  requestId: z.uuid(),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  idempotencyKey: z.string().min(1).max(128),
  toEmail: z.email().max(320),
  userName: z.string().min(1).max(120),
  completedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export const InternalClaimCheckConsumeDeniedSchema = z.strictObject({
  deliver: z.literal(false),
  reasonCode: z.string().min(1),
});

export const InternalClaimCheckConsumeResponseSchema = z.union([
  InternalClaimCheckConsumeReadyA02OtpSchema,
  InternalClaimCheckConsumeReadyEmailChangeOtpSchema,
  InternalClaimCheckConsumeReadyNoticeSchema,
  InternalClaimCheckConsumeDeniedSchema,
]);
export type InternalClaimCheckConsumeResponse = z.infer<typeof InternalClaimCheckConsumeResponseSchema>;

export const ClaimCheckDeliveryTurnStatusSchema = z.enum([
  'IN_FLIGHT',
  'RETRYABLE_FAILED',
  'UNKNOWN_OUTCOME',
  'SUCCEEDED',
  'TERMINAL_FAILED',
  'EXPIRED_OR_REVOKED',
]);
export type ClaimCheckDeliveryTurnStatus = z.infer<typeof ClaimCheckDeliveryTurnStatusSchema>;

/**
 * R2a: Mốc ghi bền cấp quyền gửi 1 lần `POST /api/internal/claim-check/authorize-send` TRƯỚC KHI mở HTTP Resend:
 * - Nếu chưa đánh dấu gửi (`dispatch_started_at IS NULL`) dưới lease hợp lệ: ghi bền 1 suất trong giới hạn `<= 5` -> trả `authorizedToSend: true`.
 * - Nếu retry mất ACK (đã ghi bền trước đó với cùng `dispatchAttemptId`) -> trả `authorizedToSend: false, alreadyDispatched: true` kèm biên nhận đối soát,
 *   TUYỆT ĐỐI không cấp lại quyền gọi Resend lần thứ 2 cho cùng lượt.
 */
export const InternalClaimCheckAuthorizeSendRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
  workerId: z.string().min(1).max(128),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
  dispatchAttemptId: z.uuid(),
});
export type InternalClaimCheckAuthorizeSendRequest = z.infer<typeof InternalClaimCheckAuthorizeSendRequestSchema>;

export const InternalClaimCheckAuthorizeSendGrantedSchema = z.strictObject({
  authorizedToSend: z.literal(true),
  alreadyDispatched: z.literal(false),
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
  leaseEpoch: z.number().int().min(1),
  dispatchAttemptId: z.uuid(),
  dispatchStartedAt: z.iso.datetime(),
  dbNow: z.iso.datetime(),
  leaseExpiresAt: z.iso.datetime(),
  claimExpiresAt: z.iso.datetime(),
  dispatchDeadlineAt: z.iso.datetime(),
  remainingBudgetMs: z.number().int().nonnegative(),
  idempotencyKey: z.string().min(1).max(128),
});

export const InternalClaimCheckAuthorizeSendReconcileSchema = z.strictObject({
  authorizedToSend: z.literal(false),
  alreadyDispatched: z.literal(true),
  reasonCode: z.literal('DISPATCH_ALREADY_AUTHORIZED'),
  reconciliation: z.strictObject({
    claimId: z.uuid(),
    attemptNumber: z.number().int().min(1).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
    dispatchAttemptId: z.uuid(),
    dispatchStartedAt: z.iso.datetime(),
    turnStatus: ClaimCheckDeliveryTurnStatusSchema,
    providerMessageId: z.string().min(1).nullable(),
    nextRetryAllowedAt: z.iso.datetime().nullable(),
  }),
});

export const InternalClaimCheckAuthorizeSendResponseSchema = z.union([
  InternalClaimCheckAuthorizeSendGrantedSchema,
  InternalClaimCheckAuthorizeSendReconcileSchema,
]);
export type InternalClaimCheckAuthorizeSendResponse = z.infer<typeof InternalClaimCheckAuthorizeSendResponseSchema>;

/** R2b: Hợp đồng bàn giao/trả lease chủ động `POST /api/internal/claim-check/release` (`A-04 v2`) */
export const InternalClaimCheckReleaseRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  workerId: z.string().min(1).max(128),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
});
export type InternalClaimCheckReleaseRequest = z.infer<typeof InternalClaimCheckReleaseRequestSchema>;

export const InternalClaimCheckReleaseResponseSchema = z.strictObject({
  released: z.boolean(),
  alreadyReleasedReplay: z.boolean(),
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  leaseEpoch: z.number().int().min(1),
  releasedAt: z.iso.datetime(),
});
export type InternalClaimCheckReleaseResponse = z.infer<typeof InternalClaimCheckReleaseResponseSchema>;

/** N2/R2a/R2b: Notification báo kết quả từng lượt `A-04 v2` về Identity
 * (`providerCallInitiated` bắt buộc phân biệt hủy trước khi mở socket HTTP vs kết quả provider chưa rõ sau gửi).
 */
export const InternalClaimCheckTurnOutcomeRequestSchema = z.strictObject({
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  workerId: z.string().min(1).max(128),
  leaseEpoch: z.number().int().min(1),
  leaseToken: z.uuid(),
  dispatchAttemptId: z.uuid().optional(),
  providerCallInitiated: z.boolean(),
  outcome: z.enum(['SUCCEEDED', 'RETRYABLE_FAILED', 'UNKNOWN_OUTCOME', 'TERMINAL_FAILED']),
  outcomeCode: z.string().min(1).max(64),
  providerMessageId: z.string().min(1).nullable().optional(),
});
export type InternalClaimCheckTurnOutcomeRequest = z.infer<typeof InternalClaimCheckTurnOutcomeRequestSchema>;

export const InternalClaimCheckTurnOutcomeResponseSchema = z.strictObject({
  recorded: z.boolean(),
  alreadyCommittedReplay: z.boolean(),
  claimId: z.uuid(),
  attemptNumber: z.number().int().min(1),
  leaseEpoch: z.number().int().min(1),
  turnStatus: ClaimCheckDeliveryTurnStatusSchema,
  outcomeRecordedAt: z.iso.datetime(),
  nextRetryAllowedAt: z.iso.datetime().nullable(),
});
export type InternalClaimCheckTurnOutcomeResponse = z.infer<typeof InternalClaimCheckTurnOutcomeResponseSchema>;

export const InternalClaimCheckV2ErrorCodeSchema = z.enum([
  'LEASE_REQUIRED',
  'LEASE_ALREADY_HELD',
  'LEASE_STILL_ACTIVE',
  'STALE_WORKER_LEASE',
  'RETRY_BACKOFF_NOT_ELIGIBLE',
  'TURN_DISPATCH_ALREADY_STARTED',
  'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED',
  'TURN_NOT_FOUND',
  'CONFLICTING_TURN_OUTCOME',
  'PROTOCOL_VERSION_MISMATCH',
  'CHALLENGE_EXPIRED_OR_REVOKED',
]);
export type InternalClaimCheckV2ErrorCode = z.infer<typeof InternalClaimCheckV2ErrorCodeSchema>;

export const InternalClaimCheckV2LeaseContentionErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.enum(['LEASE_ALREADY_HELD', 'LEASE_STILL_ACTIVE']),
  message: z.string().min(1),
  leaseExpiresAt: z.iso.datetime(),
});

export const InternalClaimCheckV2StaleLeaseErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('STALE_WORKER_LEASE'),
  message: z.string().min(1),
});

export const InternalClaimCheckV2BackoffErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('RETRY_BACKOFF_NOT_ELIGIBLE'),
  message: z.string().min(1),
  retryEligibleAt: z.iso.datetime(),
  nextAttemptNumber: z.number().int().min(2).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
});

export const InternalClaimCheckV2DispatchStartedNextTurnErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('TURN_DISPATCH_ALREADY_STARTED'),
  message: z.string().min(1),
  attemptNumber: z.number().int().min(1).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS - 1),
  nextAttemptNumber: z.number().int().min(2).max(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
  retryEligibleAt: z.iso.datetime(),
});

export const InternalClaimCheckV2DispatchCapReachedErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('TURN_DISPATCH_CAP_REACHED_UNCONFIRMED'),
  message: z.string().min(1),
  attemptNumber: z.literal(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS),
  reconciliationOnly: z.literal(true),
  nextAttemptNumber: z.null(),
});

export const InternalClaimCheckV2GenericErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.enum(['LEASE_REQUIRED', 'TURN_NOT_FOUND', 'CONFLICTING_TURN_OUTCOME', 'PROTOCOL_VERSION_MISMATCH']),
  message: z.string().min(1),
});

export const InternalClaimCheckV2TerminalErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('CHALLENGE_EXPIRED_OR_REVOKED'),
  message: z.string().min(1),
});

/** R2b: Hợp đồng lỗi HTTP `400/409/410` phân nhánh rành mạch cho `A-04 v2` (tách biệt `k<5` vs `k=5`, bắt buộc metadata lập lịch hợp lệ) */
export const InternalClaimCheckV2ErrorResponseSchema = z.union([
  InternalClaimCheckV2LeaseContentionErrorSchema,
  InternalClaimCheckV2StaleLeaseErrorSchema,
  InternalClaimCheckV2BackoffErrorSchema,
  InternalClaimCheckV2DispatchStartedNextTurnErrorSchema,
  InternalClaimCheckV2DispatchCapReachedErrorSchema,
  InternalClaimCheckV2GenericErrorSchema,
  InternalClaimCheckV2TerminalErrorSchema,
]);
export type InternalClaimCheckV2ErrorResponse = z.infer<typeof InternalClaimCheckV2ErrorResponseSchema>;

export const InternalClaimCheckTurnOutcomeErrorCodeSchema = InternalClaimCheckV2ErrorCodeSchema;
export type InternalClaimCheckTurnOutcomeErrorCode = InternalClaimCheckV2ErrorCode;
export const InternalClaimCheckTurnOutcomeErrorSchema = InternalClaimCheckV2ErrorResponseSchema;
export type InternalClaimCheckTurnOutcomeError = InternalClaimCheckV2ErrorResponse;

/**
 * H7 — Sự kiện thu hồi phiên thống nhất giữa 006 / 008 / 009 / CoreRevocationSyncHarness.
 * Mở rộng tương thích ngược `eventVersion: 'v1'` gồm lý do của cả A-05 và A-04 (`reader-first`).
 */
export const UserSessionsRevokedEventSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.literal('USER_SESSIONS_REVOKED'),
  eventVersion: z.literal('v1'),
  timestamp: z.iso.datetime(),
  data: z.strictObject({
    userId: z.uuid(),
    reason: z.enum(['PASSWORD_RESET', 'PASSWORD_CHANGED', 'SECURITY_LOCK']),
    revokedBeforeEpoch: z.number().int().positive(),
    revocationSeq: z.number().int().positive(),
    sourceRecordedAt: z.iso.datetime(),
  }),
});

export const SessionSidRevokedEventSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.literal('SESSION_SID_REVOKED'),
  eventVersion: z.literal('v1'),
  timestamp: z.iso.datetime(),
  data: z.strictObject({
    userId: z.uuid(),
    sessionId: z.uuid(),
    reason: z.enum(['LOGOUT_CURRENT', 'EMAIL_CHANGE', 'ADMIN_SESSION_REVOKE']),
    revocationSeq: z.number().int().positive(),
    sourceRecordedAt: z.iso.datetime(),
    retainUntil: z.iso.datetime(),
  }),
});

export const IdentityRevocationStreamEventSchema = z.union([
  UserSessionsRevokedEventSchema,
  SessionSidRevokedEventSchema,
]);
export type IdentityRevocationStreamEvent = z.infer<typeof IdentityRevocationStreamEventSchema>;

/** R5: Tái sử dụng schema heartbeat 008 (dấu thời gian PostgreSQL `clock_timestamp()`, 0 tăng watermark) */
export const RevocationStreamHeartbeatEventSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.literal('REVOCATION_STREAM_HEARTBEAT'),
  eventVersion: z.literal('v1'),
  data: z.strictObject({
    heartbeatId: z.uuid(),
    sourceEmittedAt: z.iso.datetime(),
    latestRevocationSeq: z.number().int().nonnegative(),
    earliestRetainedSeq: z.number().int().nonnegative(),
  }),
});
export type RevocationStreamHeartbeatEvent = z.infer<typeof RevocationStreamHeartbeatEventSchema>;

/** R5: Toàn bộ envelope được phép trên Kafka topic `outbox.event.revocation` (`aggregate_type = 'revocation'`) */
export const IdentityRevocationKafkaEventSchema = z.union([
  UserSessionsRevokedEventSchema,
  SessionSidRevokedEventSchema,
  RevocationStreamHeartbeatEventSchema,
]);
export type IdentityRevocationKafkaEvent = z.infer<typeof IdentityRevocationKafkaEventSchema>;

export const InternalRevocationWatermarkResponseSchema = z.strictObject({
  latestRevocationSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
});

export const InternalRevocationBatchResponseSchema = z.strictObject({
  events: z.array(IdentityRevocationStreamEventSchema),
  latestRevocationSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
});

/** N4: Phản hồi 410 GONE khớp 008 khi `afterSeq < earliestRetainedSeq - 1` */
export const RevocationHistoryPrunedErrorSchema = z.strictObject({
  success: z.literal(false),
  code: z.literal('REVOCATION_HISTORY_PRUNED'),
  requestedAfterSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  reseedRequired: z.literal(true),
  message: z.string().min(1),
});
export type RevocationHistoryPrunedError = z.infer<typeof RevocationHistoryPrunedErrorSchema>;

export const InternalRevocationAckRequestSchema = z.strictObject({
  consumerId: z.string().min(1),
  ackedContiguousSeq: z.number().int().nonnegative(),
});

export const InternalRevocationAckResponseSchema = z.strictObject({
  consumerId: z.string().min(1),
  servicePrincipal: z.string().min(1),
  consumerStatus: z.literal('ACTIVE'),
  lastAckedContiguousSeq: z.number().int().nonnegative(),
  earliestRetainedSeq: z.number().int().nonnegative(),
  committedLastSeq: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
});

export const InternalRevocationAckErrorCodeSchema = z.enum([
  'UNAUTHORIZED_CONSUMER',
  'UNKNOWN_CONSUMER',
  'CONSUMER_RETIRED',
  'ACK_SEQ_AHEAD_OF_SOURCE',
]);
export type InternalRevocationAckErrorCode = z.infer<typeof InternalRevocationAckErrorCodeSchema>;

/** N4: 4 nhánh lỗi ACK đồng bộ 008 */
export const InternalRevocationAckErrorSchema = z.strictObject({
  success: z.literal(false),
  code: InternalRevocationAckErrorCodeSchema,
  message: z.string().min(1),
});
export type InternalRevocationAckError = z.infer<typeof InternalRevocationAckErrorSchema>;

// ============================================================================
// 5. Application Layer Helpers (Tách UI Format vs Server Logic & Asia/Ho_Chi_Minh)
// ============================================================================

/**
 * Lấy ngày lịch hiện tại theo múi giờ Việt Nam (`Asia/Ho_Chi_Minh`) bằng `formatToParts`
 * rồi tự ghép `YYYY-MM-DD`, hoàn toàn không phụ thuộc định dạng chuỗi đầu ra của locale.
 */
export function getVietnamCalendarDateYmd(atDate: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CUSTOMER_PROFILE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(atDate);

  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) {
    throw new Error('Unable to extract Asia/Ho_Chi_Minh calendar parts.');
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * M1: Kiểm tra ngày lịch dương thực (bỏ cận 1900 chưa duyệt, hỗ trợ cả năm 0001..0099 với `setUTCFullYear`),
 * ghép `YYYY-MM-DD` thuần từ thành phần số nguyên và so với "hôm nay" `Asia/Ho_Chi_Minh` (`SP-06 = A`).
 */
export function parseAndValidateCustomerDob(
  rawValue: string,
  referenceNow: Date = new Date()
): { ok: true; isoDate: string } | { ok: false; code: 'PROFILE_DOB_INVALID' | 'PROFILE_DOB_IN_FUTURE' } {
  const trimmed = rawValue.trim();
  let year: number;
  let month: number;
  let day: number;

  const dmy = VI_DATE_DMY_REGEX.exec(trimmed);
  if (dmy) {
    day = Number(dmy[1]);
    month = Number(dmy[2]);
    year = Number(dmy[3]);
  } else if (ISO_DATE_YMD_REGEX.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    year = y;
    month = m;
    day = d;
  } else {
    return { ok: false, code: 'PROFILE_DOB_INVALID' };
  }

  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, code: 'PROFILE_DOB_INVALID' };
  }

  // Dùng setUTCFullYear để tránh quy tắc map năm 0..99 -> 1900..1999 của Date.UTC
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false, code: 'PROFILE_DOB_INVALID' };
  }

  const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const todayVn = getVietnamCalendarDateYmd(referenceNow);
  if (isoDate > todayVn) {
    return { ok: false, code: 'PROFILE_DOB_IN_FUTURE' };
  }

  return { ok: true, isoDate };
}

/**
 * M1: Chuẩn hóa đầu vào cập nhật hồ sơ an toàn:
 * - Tên trống sau trim → lỗi trường `PROFILE_NAME_INVALID`.
 * - Chỉ `null` tường minh ở `phoneNumber` mới mang nghĩa xóa trắng SĐT;
 *   mọi chuỗi SĐT không hợp lệ bị từ chối bằng `PROFILE_PHONE_INVALID` (TUYỆT ĐỐI không biến thành `null`!).
 */
export function prepareProfileUpdateInput(raw: UpdateCustomerProfileRequest):
  | {
      ok: true;
      data: {
        name: string;
        phoneNumber: string | null;
        dateOfBirth: string | null;
        gender: ProfileGender | null;
        expectedVersion: number;
        currentPassword: string | undefined;
      };
    }
  | { ok: false; code: 'PROFILE_NAME_INVALID' | 'PROFILE_PHONE_INVALID'; field: 'name' | 'phoneNumber' } {
  const trimmedName = raw.name.trim();
  if (trimmedName.length === 0) {
    return { ok: false, code: 'PROFILE_NAME_INVALID', field: 'name' };
  }

  let normalizedPhone: string | null;
  if (raw.phoneNumber === null) {
    normalizedPhone = null;
  } else {
    const parsedPhone = normalizePhoneNumber(raw.phoneNumber);
    if (!parsedPhone) {
      return { ok: false, code: 'PROFILE_PHONE_INVALID', field: 'phoneNumber' };
    }
    normalizedPhone = parsedPhone;
  }

  return {
    ok: true,
    data: {
      name: trimmedName,
      phoneNumber: normalizedPhone,
      dateOfBirth: raw.dateOfBirth,
      gender: raw.gender,
      expectedVersion: raw.expectedVersion,
      currentPassword: raw.currentPassword,
    },
  };
}

/**
 * M2 & N8: Đồng bộ UX & ưu tiên Đổi mật khẩu:
 * - Chuẩn hóa NFC giữ nguyên khoảng trắng đầu/cuối & hoa/thường (`PWD-002`) cho mật khẩu mới.
 * - `mayMatchCurrentViaNfkc` CHỈ dùng ở UI để nhận diện khả năng ứng viên ngắn trùng bí mật legacy (`NFKC` per `password-hash.ts:109`)
 *   và cho đi tiếp tới Identity (tuyệt đối KHÔNG chuẩn hóa `NFKC` chuỗi gửi đi và KHÔNG tự quyết định kết quả ở UI);
 *   Identity tự phân loại theo hash thực tế (`legacy-v1-scrypt-nfkc` -> `409 PASSWORD_UNCHANGED` / `422 COMPROMISED_PASSWORD_REUSE`,
 *   còn `pwd2-nfc` / `$argon2id$` không khớp NFC -> `422 PASSWORD_POLICY_VIOLATION`).
 */
export function validateChangePasswordClientFormat(
  newPassword: string,
  confirmPassword: string,
  currentPassword?: string
):
  | {
      ok: true;
      normalizedNewPassword: string;
      matchesCurrentLiteralNfc: boolean;
      mayMatchCurrentViaNfkc: boolean;
    }
  | { ok: false; reason: 'TOO_SHORT' | 'TOO_LONG' | 'MISMATCH' } {
  const normalizedNew = newPassword.normalize('NFC');
  const normalizedConfirm = confirmPassword.normalize('NFC');
  if (normalizedNew !== normalizedConfirm) {
    return { ok: false, reason: 'MISMATCH' };
  }

  const matchesCurrentLiteralNfc =
    currentPassword !== undefined && normalizedNew === currentPassword.normalize('NFC');
  const mayMatchCurrentViaNfkc =
    currentPassword !== undefined && newPassword.normalize('NFKC') === currentPassword.normalize('NFKC');
  if (matchesCurrentLiteralNfc || mayMatchCurrentViaNfkc) {
    return {
      ok: true,
      normalizedNewPassword: normalizedNew,
      matchesCurrentLiteralNfc,
      mayMatchCurrentViaNfkc,
    };
  }

  const codePointCount = Array.from(normalizedNew).length;
  if (codePointCount < NEW_PASSWORD_MIN_CODEPOINTS) {
    return { ok: false, reason: 'TOO_SHORT' };
  }
  if (codePointCount > NEW_PASSWORD_MAX_CODEPOINTS) {
    return { ok: false, reason: 'TOO_LONG' };
  }
  return {
    ok: true,
    normalizedNewPassword: normalizedNew,
    matchesCurrentLiteralNfc: false,
    mayMatchCurrentViaNfkc: false,
  };
}

// ============================================================================
// 6. Pure Client/Stream Helpers: Web MFA (`R1`), Claim Check `v2` (`R2b`), Email Change Sync (`R4a`/`R4b`) & WAL Heartbeat (`R5`)
// ============================================================================

export type WebAuthStoreStatusWithMfa =
  | 'loading'
  | 'authenticated'
  | 'mfa_required'
  | 'unauthenticated'
  | 'pending_logout'
  | 'error';

export interface WebSharedAuthCoordMarker {
  readonly authEpoch: number;
  readonly pendingLogout: boolean;
  readonly activeUserId: string | null;
  readonly lastTransition: 'SIGNED_IN' | 'LOGGED_OUT' | 'PENDING_LOGOUT' | 'PASSWORD_CHANGED' | null;
}

export interface WebPendingMfaState {
  readonly challengeId: string;
  readonly challengeExpiresAt: string;
  readonly recoveryTtlSeconds: number;
  readonly allowedMethods: readonly ('TOTP' | 'BACKUP_CODE')[];
  readonly capturedGeneration: number;
  readonly capturedSharedAuthEpoch: number;
}

export interface WebAuthMfaStoreState {
  readonly status: WebAuthStoreStatusWithMfa;
  readonly snapshot: z.infer<typeof AuthSnapshotSchema> | null;
  readonly pendingMfa: WebPendingMfaState | null;
  readonly generation: number;
  readonly pendingLogout: boolean;
  readonly lockHeldDuringUserInput: boolean;
  readonly lastBroadcast: 'SIGNED_IN' | 'LOGGED_OUT' | 'PENDING_LOGOUT' | null;
  readonly shouldRedirect: boolean;
}

/**
 * R1: Hàm chuyển trạng thái thuần cho bước 1 (`sign-in/*`) trên Web store (`session-state.ts`):
 * - `MFA_REQUIRED` chỉ mở bước chờ MFA, KHÔNG `authenticated`, KHÔNG `SIGNED_IN`, KHÔNG redirect,
 *   và nhả khóa `AUTH_LOCK_NAME` ngay trong lúc người dùng nhập mã.
 */
export function applyWebSignInStepResult(
  state: WebAuthMfaStoreState,
  sentContext: number | { readonly sentGeneration: number; readonly sharedAuthEpoch?: number },
  rawEnvelope: ApiSignInResponse
): { readonly state: WebAuthMfaStoreState; readonly applied: boolean; readonly ignoredReason?: 'STALE_GENERATION' | 'PENDING_LOGOUT' } {
  const sentGeneration = typeof sentContext === 'number' ? sentContext : sentContext.sentGeneration;
  const capturedSharedAuthEpoch = typeof sentContext === 'number' ? 0 : (sentContext.sharedAuthEpoch ?? 0);
  if (state.pendingLogout) {
    return { state, applied: false, ignoredReason: 'PENDING_LOGOUT' };
  }
  if (sentGeneration !== state.generation) {
    return { state, applied: false, ignoredReason: 'STALE_GENERATION' };
  }
  if ('status' in rawEnvelope.data) {
    const ch = rawEnvelope.data;
    return {
      applied: true,
      state: {
        ...state,
        status: 'mfa_required',
        snapshot: null,
        pendingMfa: {
          challengeId: ch.challengeId,
          challengeExpiresAt: ch.challengeExpiresAt,
          recoveryTtlSeconds: ch.recoveryTtlSeconds,
          allowedMethods: ch.allowedMethods,
          capturedGeneration: sentGeneration,
          capturedSharedAuthEpoch,
        },
        lockHeldDuringUserInput: false,
        lastBroadcast: null,
        shouldRedirect: false,
      },
    };
  }
  return {
    applied: true,
    state: {
      ...state,
      status: 'authenticated',
      snapshot: rawEnvelope.data,
      pendingMfa: null,
      lockHeldDuringUserInput: false,
      lastBroadcast: 'SIGNED_IN',
      shouldRedirect: true,
    },
  };
}

/**
 * R1: Chạy SAU KHI lấy khóa `AUTH_LOCK_NAME` và NGAY TRƯỚC KHI gửi HTTP `POST /api/auth/verify-mfa` (`VERIFY` | `RECOVER_SESSION`):
 * - Bảo đảm phát hiện tab khác đã `sign-in`, `logout`, `pending_logout` hoặc đổi mật khẩu ngay cả khi tín hiệu `BroadcastChannel`/storage chưa tới tab hiện tại.
 * - Tuyệt đối không chỉ dựa vào store riêng của tab.
 */
export function evaluateWebMfaLockEntry(
  state: WebAuthMfaStoreState,
  sharedCoord: WebSharedAuthCoordMarker,
  requestedChallengeId: string,
  nowMs: number
):
  | { readonly proceedWithHttp: true; readonly triggerAuthoritativeRefresh: false; readonly nextState: WebAuthMfaStoreState }
  | {
      readonly proceedWithHttp: false;
      readonly triggerAuthoritativeRefresh: boolean;
      readonly nextState: WebAuthMfaStoreState;
      readonly abortReason:
        | 'PENDING_LOGOUT'
        | 'CHALLENGE_MISMATCH'
        | 'CHALLENGE_EXPIRED'
        | 'STALE_TAB_GENERATION'
        | 'CROSS_TAB_AUTH_CHANGED';
    } {
  if (state.pendingLogout || sharedCoord.pendingLogout) {
    return {
      proceedWithHttp: false,
      triggerAuthoritativeRefresh: true,
      nextState: { ...state, pendingMfa: null, lockHeldDuringUserInput: false, shouldRedirect: false },
      abortReason: 'PENDING_LOGOUT',
    };
  }
  if (!state.pendingMfa || state.pendingMfa.challengeId !== requestedChallengeId) {
    return {
      proceedWithHttp: false,
      triggerAuthoritativeRefresh: false,
      nextState: state,
      abortReason: 'CHALLENGE_MISMATCH',
    };
  }
  const expiresMs = Date.parse(state.pendingMfa.challengeExpiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return {
      proceedWithHttp: false,
      triggerAuthoritativeRefresh: false,
      nextState: { ...state, status: 'unauthenticated', pendingMfa: null, lockHeldDuringUserInput: false, shouldRedirect: false },
      abortReason: 'CHALLENGE_EXPIRED',
    };
  }
  if (state.pendingMfa.capturedGeneration !== state.generation) {
    return {
      proceedWithHttp: false,
      triggerAuthoritativeRefresh: true,
      nextState: { ...state, pendingMfa: null, lockHeldDuringUserInput: false, shouldRedirect: false },
      abortReason: 'STALE_TAB_GENERATION',
    };
  }
  if (
    state.pendingMfa.capturedSharedAuthEpoch !== sharedCoord.authEpoch ||
    state.snapshot !== null ||
    sharedCoord.activeUserId !== null
  ) {
    return {
      proceedWithHttp: false,
      triggerAuthoritativeRefresh: true,
      nextState: { ...state, pendingMfa: null, lockHeldDuringUserInput: false, shouldRedirect: false },
      abortReason: 'CROSS_TAB_AUTH_CHANGED',
    };
  }
  return {
    proceedWithHttp: true,
    triggerAuthoritativeRefresh: false,
    nextState: { ...state, lockHeldDuringUserInput: false },
  };
}

export function applyWebVerifyMfaResult(
  state: WebAuthMfaStoreState,
  sentContext: {
    readonly challengeId: string;
    readonly capturedGeneration: number;
    readonly capturedSharedAuthEpoch?: number;
  },
  verifiedSnapshot: z.infer<typeof AuthSnapshotSchema>,
  currentSharedCoord?: WebSharedAuthCoordMarker
): {
  readonly state: WebAuthMfaStoreState;
  readonly applied: boolean;
  readonly triggerAuthoritativeRefresh: boolean;
  readonly nextSharedCoord?: WebSharedAuthCoordMarker;
  readonly ignoredReason?:
    | 'STALE_GENERATION'
    | 'CHALLENGE_MISMATCH'
    | 'SUBJECT_CHANGED'
    | 'PENDING_LOGOUT'
    | 'CROSS_TAB_AUTH_CHANGED';
} {
  if (state.pendingLogout || currentSharedCoord?.pendingLogout) {
    return { state, applied: false, triggerAuthoritativeRefresh: true, ignoredReason: 'PENDING_LOGOUT' };
  }
  if (
    (state.snapshot && state.snapshot.user.id !== verifiedSnapshot.user.id) ||
    (currentSharedCoord?.activeUserId && currentSharedCoord.activeUserId !== verifiedSnapshot.user.id)
  ) {
    return { state, applied: false, triggerAuthoritativeRefresh: true, ignoredReason: 'SUBJECT_CHANGED' };
  }
  if (sentContext.capturedGeneration !== state.generation) {
    return { state, applied: false, triggerAuthoritativeRefresh: true, ignoredReason: 'STALE_GENERATION' };
  }
  if (
    sentContext.capturedSharedAuthEpoch !== undefined &&
    currentSharedCoord &&
    sentContext.capturedSharedAuthEpoch !== currentSharedCoord.authEpoch
  ) {
    return { state, applied: false, triggerAuthoritativeRefresh: true, ignoredReason: 'CROSS_TAB_AUTH_CHANGED' };
  }
  if (!state.pendingMfa || state.pendingMfa.challengeId !== sentContext.challengeId) {
    return { state, applied: false, triggerAuthoritativeRefresh: false, ignoredReason: 'CHALLENGE_MISMATCH' };
  }
  const nextEpoch = (currentSharedCoord?.authEpoch ?? sentContext.capturedSharedAuthEpoch ?? 0) + 1;
  return {
    applied: true,
    triggerAuthoritativeRefresh: false,
    nextSharedCoord: {
      authEpoch: nextEpoch,
      pendingLogout: false,
      activeUserId: verifiedSnapshot.user.id,
      lastTransition: 'SIGNED_IN',
    },
    state: {
      ...state,
      status: 'authenticated',
      snapshot: verifiedSnapshot,
      pendingMfa: null,
      lockHeldDuringUserInput: false,
      lastBroadcast: 'SIGNED_IN',
      shouldRedirect: true,
    },
  };
}

/**
 * R1: Đối soát bằng cookie hiện hành (`getSession()`) NGAY BÊN TRONG khóa `AUTH_LOCK_NAME`
 * khi HTTP `VERIFY` hoặc `RECOVER_SESSION` bị timeout / abort / mất ACK.
 */
export function reconcileWebMfaUncertainOutcome(
  state: WebAuthMfaStoreState,
  sharedCoord: WebSharedAuthCoordMarker,
  sentContext: { readonly challengeId: string; readonly capturedGeneration: number; readonly capturedSharedAuthEpoch: number },
  cookieSessionSnapshot: z.infer<typeof AuthSnapshotSchema> | null,
  nowMs: number
): {
  readonly state: WebAuthMfaStoreState;
  readonly nextSharedCoord: WebSharedAuthCoordMarker;
  readonly resolution:
    | 'PENDING_LOGOUT'
    | 'RECONCILED_COMMITTED_SESSION'
    | 'ADOPTED_OTHER_TAB_COOKIE_SESSION'
    | 'RECOVERY_ELIGIBLE'
    | 'SESSION_ABSENT_OR_EXPIRED';
} {
  if (state.pendingLogout || sharedCoord.pendingLogout) {
    return {
      resolution: 'PENDING_LOGOUT',
      state: {
        ...state,
        status: 'pending_logout',
        pendingLogout: true,
        pendingMfa: null,
        snapshot: null,
        lockHeldDuringUserInput: false,
        shouldRedirect: false,
      },
      nextSharedCoord: sharedCoord,
    };
  }
  if (cookieSessionSnapshot !== null) {
    const crossTabShifted =
      sharedCoord.authEpoch !== sentContext.capturedSharedAuthEpoch ||
      (sharedCoord.activeUserId !== null && sharedCoord.activeUserId !== cookieSessionSnapshot.user.id) ||
      sentContext.capturedGeneration !== state.generation;
    if (crossTabShifted) {
      return {
        resolution: 'ADOPTED_OTHER_TAB_COOKIE_SESSION',
        state: {
          ...state,
          status: 'authenticated',
          snapshot: cookieSessionSnapshot,
          pendingMfa: null,
          lockHeldDuringUserInput: false,
          lastBroadcast: null,
          shouldRedirect: false,
        },
        nextSharedCoord: {
          ...sharedCoord,
          activeUserId: cookieSessionSnapshot.user.id,
        },
      };
    }
    const nextSharedCoord: WebSharedAuthCoordMarker = {
      authEpoch: sharedCoord.authEpoch + 1,
      pendingLogout: false,
      activeUserId: cookieSessionSnapshot.user.id,
      lastTransition: 'SIGNED_IN',
    };
    return {
      resolution: 'RECONCILED_COMMITTED_SESSION',
      state: {
        ...state,
        status: 'authenticated',
        snapshot: cookieSessionSnapshot,
        pendingMfa: null,
        lockHeldDuringUserInput: false,
        lastBroadcast: 'SIGNED_IN',
        shouldRedirect: true,
      },
      nextSharedCoord,
    };
  }
  const expiresMs = state.pendingMfa ? Date.parse(state.pendingMfa.challengeExpiresAt) : NaN;
  const challengeValid =
    state.pendingMfa !== null &&
    state.pendingMfa.challengeId === sentContext.challengeId &&
    Number.isFinite(nowMs) &&
    Number.isFinite(expiresMs) &&
    nowMs < expiresMs &&
    sharedCoord.authEpoch === sentContext.capturedSharedAuthEpoch &&
    sentContext.capturedGeneration === state.generation;
  if (!challengeValid) {
    return {
      resolution: 'SESSION_ABSENT_OR_EXPIRED',
      state: {
        ...state,
        status: 'unauthenticated',
        snapshot: null,
        pendingMfa: null,
        lockHeldDuringUserInput: false,
        shouldRedirect: false,
      },
      nextSharedCoord: sharedCoord,
    };
  }
  return {
    resolution: 'RECOVERY_ELIGIBLE',
    state: {
      ...state,
      status: 'mfa_required',
      snapshot: null,
      lockHeldDuringUserInput: false,
      shouldRedirect: false,
    },
    nextSharedCoord: sharedCoord,
  };
}

export type PreSendGuardDecision =
  | {
      readonly canCallProvider: true;
      readonly providerCallInitiated: false;
      readonly httpTimeoutMs: number;
      readonly effectiveRemainingMs: number;
      readonly recoveryRoute: 'PROCEED_BOUNDED_HTTP';
      readonly canRecordNewOutcome: true;
      readonly regrantAllowed: false;
      readonly extendTtlAllowed: false;
    }
  | {
      readonly canCallProvider: false;
      readonly providerCallInitiated: false;
      readonly httpTimeoutMs: 0;
      readonly effectiveRemainingMs: number;
      readonly recoveryRoute:
        | 'TUPLE_MISMATCH_ABORT'
        | 'LEASE_LOST_RECOVERY'
        | 'ABORT_CLAIM_EXPIRED_NO_EXTEND'
        | 'PRE_SEND_MARGIN_EXHAUSTED';
      readonly canRecordNewOutcome: boolean;
      readonly regrantAllowed: false;
      readonly extendTtlAllowed: false;
    };

/**
 * R2a: Kiểm quyền gửi NGAY TRƯỚC khi mở HTTP Resend bằng đồng hồ đơn điệu cục bộ (không giả định đồng hồ Identity == Notification).
 * - Tính phần còn lại bảo thủ từ ngân sách Identity (`remainingBudgetMs`), đồng hồ đơn điệu từ lúc bắt đầu RPC `authorize-send`,
 *   quyền sở hữu + TTL lease cục bộ và biên xử lý phản hồi/POST `/turn-outcome` (`postProcessMarginMs`).
 * - Grant tới trễ / đúng biên / quá hạn / mất lease cục bộ -> 0 lần gọi Resend, 0 cấp lại suất đã giữ, 0 gia hạn TTL.
 * - Phân biệt rõ chưa gọi provider (`providerCallInitiated: false`) với `POST_SEND_UNKNOWN_OUTCOME`, và chỉ cho ghi kết quả mới khi còn thẩm quyền lease.
 */
export function evaluateClaimCheckPreSendGuard(input: {
  readonly grant: z.infer<typeof InternalClaimCheckAuthorizeSendGrantedSchema>;
  readonly expectedTuple: {
    readonly claimId: string;
    readonly attemptNumber: number;
    readonly leaseEpoch: number;
    readonly dispatchAttemptId: string;
  };
  readonly localLease: {
    readonly owned: boolean;
    readonly remainingLocalLeaseMs: number;
  };
  readonly grantRequestMonoMs: number;
  readonly currentMonoMs: number;
  readonly configuredHttpTimeoutMs: number;
  readonly postProcessMarginMs?: number;
}): PreSendGuardDecision {
  const { grant, expectedTuple, localLease, grantRequestMonoMs, currentMonoMs, configuredHttpTimeoutMs } = input;
  const marginMs = input.postProcessMarginMs ?? CLAIM_CHECK_HTTP_POST_PROCESS_MARGIN_MS;

  if (
    !grant.authorizedToSend ||
    grant.claimId !== expectedTuple.claimId ||
    grant.attemptNumber !== expectedTuple.attemptNumber ||
    grant.leaseEpoch !== expectedTuple.leaseEpoch ||
    grant.dispatchAttemptId !== expectedTuple.dispatchAttemptId
  ) {
    return {
      canCallProvider: false,
      providerCallInitiated: false,
      httpTimeoutMs: 0,
      effectiveRemainingMs: 0,
      recoveryRoute: 'TUPLE_MISMATCH_ABORT',
      canRecordNewOutcome: false,
      regrantAllowed: false,
      extendTtlAllowed: false,
    };
  }

  if (!localLease.owned) {
    return {
      canCallProvider: false,
      providerCallInitiated: false,
      httpTimeoutMs: 0,
      effectiveRemainingMs: 0,
      recoveryRoute: 'LEASE_LOST_RECOVERY',
      canRecordNewOutcome: false,
      regrantAllowed: false,
      extendTtlAllowed: false,
    };
  }

  const dbNowMs = Date.parse(grant.dbNow);
  const claimExpiresMs = Date.parse(grant.claimExpiresAt);
  const leaseExpiresMs = Date.parse(grant.leaseExpiresAt);
  const deadlineMs = Date.parse(grant.dispatchDeadlineAt);

  if (
    !Number.isFinite(dbNowMs) ||
    !Number.isFinite(claimExpiresMs) ||
    !Number.isFinite(leaseExpiresMs) ||
    !Number.isFinite(deadlineMs) ||
    !Number.isFinite(grantRequestMonoMs) ||
    !Number.isFinite(currentMonoMs) ||
    !Number.isFinite(configuredHttpTimeoutMs) ||
    !Number.isFinite(localLease.remainingLocalLeaseMs) ||
    !Number.isFinite(marginMs) ||
    marginMs <= 0 ||
    configuredHttpTimeoutMs <= 0 ||
    currentMonoMs < grantRequestMonoMs
  ) {
    return {
      canCallProvider: false,
      providerCallInitiated: false,
      httpTimeoutMs: 0,
      effectiveRemainingMs: 0,
      recoveryRoute: 'LEASE_LOST_RECOVERY',
      canRecordNewOutcome: false,
      regrantAllowed: false,
      extendTtlAllowed: false,
    };
  }

  const elapsedSinceGrantReqMs = currentMonoMs - grantRequestMonoMs;
  const claimRemainingMs = claimExpiresMs - dbNowMs - elapsedSinceGrantReqMs;
  const identityLeaseRemainingMs = leaseExpiresMs - dbNowMs - elapsedSinceGrantReqMs;
  const budgetFromDbMs = Math.min(grant.remainingBudgetMs, deadlineMs - dbNowMs) - elapsedSinceGrantReqMs;
  const shortestGrossRemainingMs = Math.min(
    budgetFromDbMs,
    claimRemainingMs,
    identityLeaseRemainingMs,
    localLease.remainingLocalLeaseMs
  );
  const effectiveRemainingMs = shortestGrossRemainingMs - marginMs;

  if (effectiveRemainingMs <= 0) {
    if (claimRemainingMs <= 0) {
      return {
        canCallProvider: false,
        providerCallInitiated: false,
        httpTimeoutMs: 0,
        effectiveRemainingMs,
        recoveryRoute: 'ABORT_CLAIM_EXPIRED_NO_EXTEND',
        canRecordNewOutcome: identityLeaseRemainingMs > 0 && localLease.remainingLocalLeaseMs > 0,
        regrantAllowed: false,
        extendTtlAllowed: false,
      };
    }
    if (identityLeaseRemainingMs <= 0 || localLease.remainingLocalLeaseMs <= 0) {
      return {
        canCallProvider: false,
        providerCallInitiated: false,
        httpTimeoutMs: 0,
        effectiveRemainingMs,
        recoveryRoute: 'LEASE_LOST_RECOVERY',
        canRecordNewOutcome: false,
        regrantAllowed: false,
        extendTtlAllowed: false,
      };
    }
    return {
      canCallProvider: false,
      providerCallInitiated: false,
      httpTimeoutMs: 0,
      effectiveRemainingMs,
      recoveryRoute: 'PRE_SEND_MARGIN_EXHAUSTED',
      canRecordNewOutcome: true,
      regrantAllowed: false,
      extendTtlAllowed: false,
    };
  }

  const boundedTimeoutMs = Math.floor(Math.min(configuredHttpTimeoutMs, effectiveRemainingMs));
  if (boundedTimeoutMs <= 0) {
    return {
      canCallProvider: false,
      providerCallInitiated: false,
      httpTimeoutMs: 0,
      effectiveRemainingMs: 0,
      recoveryRoute: 'PRE_SEND_MARGIN_EXHAUSTED',
      canRecordNewOutcome: true,
      regrantAllowed: false,
      extendTtlAllowed: false,
    };
  }

  return {
    canCallProvider: true,
    providerCallInitiated: false,
    httpTimeoutMs: boundedTimeoutMs,
    effectiveRemainingMs,
    recoveryRoute: 'PROCEED_BOUNDED_HTTP',
    canRecordNewOutcome: true,
    regrantAllowed: false,
    extendTtlAllowed: false,
  };
}

export type ClaimCheckV2ConsumeClassification =
  | {
      readonly action: 'LEASE_CONTENTION';
      readonly code: 'LEASE_ALREADY_HELD' | 'LEASE_STILL_ACTIVE';
      readonly leaseExpiresAt: string;
      readonly cancelJob: false;
    }
  | {
      readonly action: 'LEASE_LOST';
      readonly code: 'STALE_WORKER_LEASE';
      readonly cancelJob: false;
    }
  | {
      readonly action: 'RETRYABLE_DEFERRED';
      readonly code: 'RETRY_BACKOFF_NOT_ELIGIBLE';
      readonly retryEligibleAt: string;
      readonly nextAttemptNumber: number;
      readonly cancelJob: false;
    }
  | {
      readonly action: 'SCHEDULE_NEXT_ATTEMPT';
      readonly code: 'TURN_DISPATCH_ALREADY_STARTED';
      readonly attemptNumber: number;
      readonly nextAttemptNumber: number;
      readonly retryEligibleAt: string;
      readonly cancelJob: false;
    }
  | {
      readonly action: 'STOP_AT_CAP_PASSIVE_RECONCILIATION';
      readonly code: 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED';
      readonly attemptNumber: typeof EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS;
      readonly reconciliationOnly: true;
      readonly cancelJob: false;
    }
  | { readonly action: 'CANCEL'; readonly reasonCode: string; readonly cancelJob: true }
  | { readonly action: 'INVALID_V2_ERROR_METADATA'; readonly errorCode: 'INVALID_V2_ERROR_METADATA'; readonly cancelJob: false }
  | { readonly action: 'RETRYABLE_ERROR'; readonly errorCode: string; readonly cancelJob: false };

/**
 * R2b: Phân loại HTTP response lỗi cho client `A-04 v2` tách hoàn toàn khỏi nhánh `A-02 v1`
 * (nơi `409` được coi là `CANCEL` — `claim-check-client.ts:198-221`), bảo toàn đầy đủ metadata lập lịch
 * và tuyệt đối không hủy nhầm job gửi OTP/Notice hay suy đoán `k=5` từ phản hồi thiếu/hỏng trường.
 */
export function classifyClaimCheckV2ErrorResponse(
  httpStatus: number,
  rawBody: unknown
): ClaimCheckV2ConsumeClassification {
  const denied = InternalClaimCheckConsumeDeniedSchema.safeParse(rawBody);
  if (denied.success) {
    if (httpStatus === 404 || httpStatus === 410) {
      return { action: 'CANCEL', reasonCode: denied.data.reasonCode, cancelJob: true };
    }
    return { action: 'RETRYABLE_ERROR', errorCode: denied.data.reasonCode, cancelJob: false };
  }

  const v2Err = InternalClaimCheckV2ErrorResponseSchema.safeParse(rawBody);
  if (v2Err.success) {
    const err = v2Err.data;
    switch (err.code) {
      case 'LEASE_ALREADY_HELD':
      case 'LEASE_STILL_ACTIVE':
        return {
          action: 'LEASE_CONTENTION',
          code: err.code,
          leaseExpiresAt: err.leaseExpiresAt,
          cancelJob: false,
        };
      case 'STALE_WORKER_LEASE':
        return { action: 'LEASE_LOST', code: err.code, cancelJob: false };
      case 'RETRY_BACKOFF_NOT_ELIGIBLE':
        return {
          action: 'RETRYABLE_DEFERRED',
          code: err.code,
          retryEligibleAt: err.retryEligibleAt,
          nextAttemptNumber: err.nextAttemptNumber,
          cancelJob: false,
        };
      case 'TURN_DISPATCH_ALREADY_STARTED': {
        if (err.nextAttemptNumber !== err.attemptNumber + 1 || err.nextAttemptNumber > EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS) {
          return { action: 'INVALID_V2_ERROR_METADATA', errorCode: 'INVALID_V2_ERROR_METADATA', cancelJob: false };
        }
        return {
          action: 'SCHEDULE_NEXT_ATTEMPT',
          code: err.code,
          attemptNumber: err.attemptNumber,
          nextAttemptNumber: err.nextAttemptNumber,
          retryEligibleAt: err.retryEligibleAt,
          cancelJob: false,
        };
      }
      case 'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED':
        return {
          action: 'STOP_AT_CAP_PASSIVE_RECONCILIATION',
          code: err.code,
          attemptNumber: err.attemptNumber,
          reconciliationOnly: true,
          cancelJob: false,
        };
      case 'CHALLENGE_EXPIRED_OR_REVOKED':
        return { action: 'CANCEL', reasonCode: err.code, cancelJob: true };
      default:
        return { action: 'RETRYABLE_ERROR', errorCode: err.code, cancelJob: false };
    }
  }

  if (httpStatus === 404 || httpStatus === 410) {
    return { action: 'CANCEL', reasonCode: `IDENTITY_HTTP_${httpStatus}`, cancelJob: true };
  }
  if (httpStatus === 409 || httpStatus === 400) {
    return { action: 'INVALID_V2_ERROR_METADATA', errorCode: 'INVALID_V2_ERROR_METADATA', cancelJob: false };
  }
  return { action: 'RETRYABLE_ERROR', errorCode: `IDENTITY_HTTP_${httpStatus}`, cancelJob: false };
}

/**
 * R2b: Bước chọn lịch tiếp theo tại Notification Worker từ đầu ra `classifyClaimCheckV2ErrorResponse`
 * — kiểm trực tiếp không gọi provider sớm, không tạo lượt > 5, không hủy nhầm job `A-04 v2`.
 */
export function planClaimCheckV2PostClassifyAction(
  classification: ClaimCheckV2ConsumeClassification
): {
  readonly callProviderNow: false;
  readonly nextStep:
    | 'WAIT_LEASE_EXPIRY'
    | 'WAIT_RETRY_BACKOFF'
    | 'WAIT_PASSIVE_WEBHOOK_AT_CAP'
    | 'STOP_STALE_WORKER'
    | 'CANCEL_JOB'
    | 'PARK_SAFE_METADATA_ERROR'
    | 'RETRY_TRANSIENT_ERROR';
  readonly scheduledAttemptNumber: number | null;
  readonly scheduledAt: string | null;
  readonly opensTurn6: false;
  readonly jobCancelled: boolean;
} {
  switch (classification.action) {
    case 'LEASE_CONTENTION':
      return {
        callProviderNow: false,
        nextStep: 'WAIT_LEASE_EXPIRY',
        scheduledAttemptNumber: null,
        scheduledAt: classification.leaseExpiresAt,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'RETRYABLE_DEFERRED':
      return {
        callProviderNow: false,
        nextStep: 'WAIT_RETRY_BACKOFF',
        scheduledAttemptNumber: classification.nextAttemptNumber,
        scheduledAt: classification.retryEligibleAt,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'SCHEDULE_NEXT_ATTEMPT':
      return {
        callProviderNow: false,
        nextStep: 'WAIT_RETRY_BACKOFF',
        scheduledAttemptNumber: classification.nextAttemptNumber,
        scheduledAt: classification.retryEligibleAt,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'STOP_AT_CAP_PASSIVE_RECONCILIATION':
      return {
        callProviderNow: false,
        nextStep: 'WAIT_PASSIVE_WEBHOOK_AT_CAP',
        scheduledAttemptNumber: null,
        scheduledAt: null,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'LEASE_LOST':
      return {
        callProviderNow: false,
        nextStep: 'STOP_STALE_WORKER',
        scheduledAttemptNumber: null,
        scheduledAt: null,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'CANCEL':
      return {
        callProviderNow: false,
        nextStep: 'CANCEL_JOB',
        scheduledAttemptNumber: null,
        scheduledAt: null,
        opensTurn6: false,
        jobCancelled: true,
      };
    case 'INVALID_V2_ERROR_METADATA':
      return {
        callProviderNow: false,
        nextStep: 'PARK_SAFE_METADATA_ERROR',
        scheduledAttemptNumber: null,
        scheduledAt: null,
        opensTurn6: false,
        jobCancelled: false,
      };
    case 'RETRYABLE_ERROR':
      return {
        callProviderNow: false,
        nextStep: 'RETRY_TRANSIENT_ERROR',
        scheduledAttemptNumber: null,
        scheduledAt: null,
        opensTurn6: false,
        jobCancelled: false,
      };
  }
}

export interface EmailChangeMutationContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly requestId: string | null;
  readonly commandSeq: number;
}

export interface EmailChangeClientState {
  readonly userId: string;
  readonly sessionId: string;
  readonly activeRequest: PendingEmailChangeView | null;
  readonly appliedMutationGen: number; // R4a: CHỈ tăng ở mutation cục bộ đã chấp nhận; Read được áp dụng KHÔNG tăng trường này!
  readonly latestServerRevision: number | null; // R4a/R4b: null = chưa nhận response nào; >= 0 = revision theo (userId, sessionId)
  readonly latestServerObservedAtMs: number | null; // R4a: mốc observedAt đơn điệu lấy từ SQL server để chặn hồi sinh bản hết hạn cùng revision
  readonly latestAppliedNowMs: number | null; // R4a: sàn thời gian đơn điệu khi áp dụng (chống đồng hồ cục bộ lùi)
  readonly latestInitiateSeq: number;
  readonly terminalRequestIds: readonly string[];
}

export interface InitiateEmailChangeAttemptContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly initiateSeq: number;
  readonly baseRequestId: string | null;
}

export interface EmailChangeRequestMutationContext {
  readonly kind: 'verify-otp' | 'cancel' | 'commit';
  readonly userId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly commandSeq: number;
}

export interface EmailChangeCurrentSyncContext {
  readonly kind: 'current' | 'profile'; // R4a: cùng 1 reducer cho GET /email-change/current & GET /api/profile
  readonly userId: string;
  readonly sessionId: string;
  readonly capturedMutationGen?: number;
  readonly referenceNowMs?: number; // R4a: dùng kiểm tra hết TTL khi áp dụng phản hồi
}

export type InitiateEmailChangeOutcomeInput =
  | { readonly kind: 'success'; readonly response: InitiateEmailChangeResponse }
  | { readonly kind: 'error'; readonly error: ProfileErrorResponse }
  | { readonly kind: 'timeout' };

export type EmailChangeRequestOutcomeInput =
  | { readonly kind: 'verify-otp-success'; readonly response: VerifyEmailChangeOtpResponse }
  | { readonly kind: 'cancel-success'; readonly response: CancelEmailChangeResponse }
  | { readonly kind: 'commit-success'; readonly response: CommitEmailChangeResponse }
  | { readonly kind: 'error'; readonly error: ProfileErrorResponse }
  | { readonly kind: 'timeout' };

export type EmailChangeOutcomeIgnoredReason =
  | 'CONTEXT_MISMATCH'
  | 'SUPERSEDED_INITIATE'
  | 'TERMINAL_REQUEST'
  | 'SUPERSEDED_OR_INACTIVE'
  | 'STALE_STATE_VERSION'
  | 'STALE_SERVER_REVISION'
  | 'EQUAL_REVISION_NOT_EXPIRED'
  | 'STALE_EXPIRED_SNAPSHOT'
  | 'CONFLICTING_SAME_REVISION';

export interface EmailChangeTransitionResult {
  readonly state: EmailChangeClientState;
  readonly applied: boolean;
  readonly activeRequestPreserved?: boolean;
  readonly ignoredReason?: EmailChangeOutcomeIgnoredReason;
}

const TERMINAL_EMAIL_CHANGE_STATUSES: ReadonlySet<EmailChangeRequestStatus> = new Set([
  'COMPLETED',
  'CANCELLED',
  'SUPERSEDED',
  'EXPIRED',
  'REVOKED',
]);

function appendTerminalRequestId(
  existing: readonly string[],
  requestId: string | null | undefined
): readonly string[] {
  if (!requestId || existing.includes(requestId)) {
    return existing;
  }
  return [...existing, requestId];
}

function advanceObservationClocks(
  state: EmailChangeClientState,
  serverObservedAtIso: string,
  applicationNowMs?: number
):
  | {
      readonly ok: true;
      readonly serverObsMs: number;
      readonly effectiveNowMs: number;
      readonly nextServerObservedAtMs: number;
      readonly nextAppliedNowMs: number;
    }
  | { readonly ok: false } {
  const serverObsMs = Date.parse(serverObservedAtIso);
  if (!Number.isFinite(serverObsMs)) {
    return { ok: false };
  }
  const prevServerObs = state.latestServerObservedAtMs ?? -Infinity;
  const prevAppliedNow = state.latestAppliedNowMs ?? -Infinity;
  const candidateLocalNow =
    applicationNowMs !== undefined && Number.isFinite(applicationNowMs) ? applicationNowMs : -Infinity;
  const nextServerObservedAtMs = Math.max(prevServerObs, serverObsMs);
  const nextAppliedNowMs = Math.max(prevAppliedNow, prevServerObs, serverObsMs, candidateLocalNow);
  return {
    ok: true,
    serverObsMs,
    effectiveNowMs: nextAppliedNowMs,
    nextServerObservedAtMs,
    nextAppliedNowMs,
  };
}

function isPendingEmailChangeExpired(pending: PendingEmailChangeView, effectiveNowMs: number): boolean {
  if (TERMINAL_EMAIL_CHANGE_STATUSES.has(pending.status)) {
    return true;
  }
  const expiresMs = Date.parse(pending.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return true;
  }
  return effectiveNowMs >= expiresMs;
}

function mergeMonotonicPendingRequest(
  current: PendingEmailChangeView | null,
  incoming: PendingEmailChangeView
):
  | { readonly accepted: true; readonly request: PendingEmailChangeView }
  | { readonly accepted: false; readonly reason: 'STALE_STATE_VERSION' | 'CONFLICTING_SAME_REVISION' } {
  if (!current || current.requestId !== incoming.requestId) {
    return { accepted: true, request: incoming };
  }
  if (incoming.stateVersion < current.stateVersion) {
    return { accepted: false, reason: 'STALE_STATE_VERSION' };
  }
  if (incoming.stateVersion === current.stateVersion) {
    const oldVerified = current.oldVerified || incoming.oldVerified;
    const newVerified = current.newVerified || incoming.newVerified;
    return {
      accepted: true,
      request: {
        ...incoming,
        oldVerified,
        newVerified,
        readyToCommit: current.readyToCommit || incoming.readyToCommit || (oldVerified && newVerified),
      },
    };
  }
  return { accepted: true, request: incoming };
}

/**
 * Tương thích đối chiếu ngữ cảnh gắn `requestId` đơn lẻ.
 * Đối với toàn bộ chuyển trạng thái `initiate X → Y`, `initiate` trùng `Y`, `OLD || NEW` lệch thứ tự,
 * đọc đồng thời `/profile` + `/current`, mất ACK & đa tab, client BẮT BUỘC dùng `applyInitiateEmailChangeOutcome`,
 * `applyEmailChangeRequestOutcome` và `applyEmailChangeCurrentSyncOutcome`.
 */
export function shouldApplyEmailChangeOutcome(
  sentContext: EmailChangeMutationContext,
  currentContext: EmailChangeMutationContext,
  responsePayloadUserId?: string,
  responsePayloadRequestId?: string
): boolean {
  if (sentContext.userId !== currentContext.userId) return false;
  if (sentContext.sessionId !== currentContext.sessionId) return false;
  if (sentContext.requestId !== currentContext.requestId) return false;
  if (sentContext.requestId === null && sentContext.commandSeq !== currentContext.commandSeq) {
    return false;
  }
  if (responsePayloadUserId !== undefined && responsePayloadUserId !== currentContext.userId) return false;
  if (
    responsePayloadRequestId !== undefined &&
    sentContext.requestId !== null &&
    responsePayloadRequestId !== sentContext.requestId
  ) {
    return false;
  }
  return true;
}

/**
 * R4a/R4b: Xử lý riêng kết quả `POST /api/profile/email-change/initiate`:
 * - Kiểm `(userId, sessionId)`, `initiateSeq === latestInitiateSeq`, TTL tại lúc áp dụng (`effectiveNowMs < expiresAt`) và mốc đơn điệu `observedAt`.
 * - Xếp hạng bằng `emailChangeRevision` gắn `(userId, sessionId)` và hợp nhất đơn điệu `stateVersion`
 *   (giữ `Y v3` khi replay `initiate Y v1`, chỉ ghi `X` bị thay thế vào `terminalRequestIds`).
 */
export function applyInitiateEmailChangeOutcome(
  state: EmailChangeClientState,
  sentContext: InitiateEmailChangeAttemptContext,
  outcome: InitiateEmailChangeOutcomeInput,
  nowMs?: number
): EmailChangeTransitionResult {
  if (sentContext.userId !== state.userId || sentContext.sessionId !== state.sessionId) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (sentContext.initiateSeq !== state.latestInitiateSeq) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'SUPERSEDED_INITIATE' };
  }
  if (outcome.kind === 'error' || outcome.kind === 'timeout') {
    return { state, applied: true, activeRequestPreserved: true };
  }
  const res = outcome.response;
  if (
    res.userId !== state.userId ||
    res.sessionId !== state.sessionId ||
    !res.request.belongsToCurrentSession
  ) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  const clocks = advanceObservationClocks(state, res.observedAt, nowMs);
  if (!clocks.ok) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (state.terminalRequestIds.includes(res.request.requestId)) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'TERMINAL_REQUEST' };
  }
  if (state.latestServerRevision !== null && res.emailChangeRevision < state.latestServerRevision) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'STALE_SERVER_REVISION' };
  }
  if (
    state.latestServerRevision !== null &&
    res.emailChangeRevision === state.latestServerRevision &&
    state.activeRequest &&
    state.activeRequest.requestId !== res.request.requestId
  ) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONFLICTING_SAME_REVISION' };
  }
  const nextRevision =
    state.latestServerRevision === null
      ? res.emailChangeRevision
      : Math.max(state.latestServerRevision, res.emailChangeRevision);

  if (isPendingEmailChangeExpired(res.request, clocks.effectiveNowMs)) {
    const clearStaleActive =
      state.latestServerRevision === null ||
      res.emailChangeRevision > state.latestServerRevision ||
      state.activeRequest?.requestId === res.request.requestId;
    return {
      state: {
        ...state,
        activeRequest: clearStaleActive ? null : state.activeRequest,
        latestServerRevision: nextRevision,
        latestServerObservedAtMs: clocks.nextServerObservedAtMs,
        latestAppliedNowMs: clocks.nextAppliedNowMs,
      },
      applied: false,
      activeRequestPreserved: !clearStaleActive && state.activeRequest !== null,
      ignoredReason: 'STALE_EXPIRED_SNAPSHOT',
    };
  }

  const merged = mergeMonotonicPendingRequest(state.activeRequest, res.request);
  if (!merged.accepted) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: merged.reason };
  }
  const replacedPreviousId =
    state.activeRequest && state.activeRequest.requestId !== merged.request.requestId
      ? state.activeRequest.requestId
      : null;
  let nextTerminals = appendTerminalRequestId(state.terminalRequestIds, replacedPreviousId);
  if (sentContext.baseRequestId && sentContext.baseRequestId !== merged.request.requestId) {
    nextTerminals = appendTerminalRequestId(nextTerminals, sentContext.baseRequestId);
  }
  return {
    state: {
      ...state,
      activeRequest: merged.request,
      appliedMutationGen: state.appliedMutationGen + 1,
      latestServerRevision: nextRevision,
      latestServerObservedAtMs: clocks.nextServerObservedAtMs,
      latestAppliedNowMs: clocks.nextAppliedNowMs,
      terminalRequestIds: nextTerminals,
    },
    applied: true,
    activeRequestPreserved: false,
  };
}

/** R4a/R4b & N6: Xử lý kết quả mutation gắn `requestId` (`verify-otp`, `cancel`, `commit`) */
export function applyEmailChangeRequestOutcome(
  state: EmailChangeClientState,
  sentContext: EmailChangeRequestMutationContext,
  outcome: EmailChangeRequestOutcomeInput,
  nowMs?: number
): EmailChangeTransitionResult {
  if (sentContext.userId !== state.userId || sentContext.sessionId !== state.sessionId) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (state.terminalRequestIds.includes(sentContext.requestId)) {
    return { state, applied: false, ignoredReason: 'TERMINAL_REQUEST' };
  }
  if (!state.activeRequest || state.activeRequest.requestId !== sentContext.requestId) {
    return { state, applied: false, ignoredReason: 'SUPERSEDED_OR_INACTIVE' };
  }
  if (outcome.kind === 'error' || outcome.kind === 'timeout') {
    return { state, applied: true, activeRequestPreserved: true };
  }
  if (outcome.kind === 'verify-otp-success') {
    const res = outcome.response;
    if (
      res.userId !== state.userId ||
      res.sessionId !== state.sessionId ||
      res.requestId !== sentContext.requestId ||
      res.request.requestId !== sentContext.requestId
    ) {
      return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
    }
    const clocks = advanceObservationClocks(state, res.observedAt, nowMs);
    if (!clocks.ok) {
      return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
    }
    if (state.latestServerRevision !== null && res.emailChangeRevision < state.latestServerRevision) {
      return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'STALE_SERVER_REVISION' };
    }
    const nextRevision =
      state.latestServerRevision === null
        ? res.emailChangeRevision
        : Math.max(state.latestServerRevision, res.emailChangeRevision);

    if (TERMINAL_EMAIL_CHANGE_STATUSES.has(res.request.status)) {
      return {
        state: {
          ...state,
          activeRequest: null,
          appliedMutationGen: state.appliedMutationGen + 1,
          latestServerRevision: nextRevision,
          latestServerObservedAtMs: clocks.nextServerObservedAtMs,
          latestAppliedNowMs: clocks.nextAppliedNowMs,
          terminalRequestIds: appendTerminalRequestId(state.terminalRequestIds, res.request.requestId),
        },
        applied: true,
      };
    }

    if (isPendingEmailChangeExpired(res.request, clocks.effectiveNowMs)) {
      return {
        state: {
          ...state,
          activeRequest: null,
          latestServerRevision: nextRevision,
          latestServerObservedAtMs: clocks.nextServerObservedAtMs,
          latestAppliedNowMs: clocks.nextAppliedNowMs,
        },
        applied: false,
        activeRequestPreserved: false,
        ignoredReason: 'STALE_EXPIRED_SNAPSHOT',
      };
    }

    const merged = mergeMonotonicPendingRequest(state.activeRequest, res.request);
    if (!merged.accepted) {
      return { state, applied: false, activeRequestPreserved: true, ignoredReason: merged.reason };
    }
    return {
      state: {
        ...state,
        activeRequest: merged.request,
        appliedMutationGen: state.appliedMutationGen + 1,
        latestServerRevision: nextRevision,
        latestServerObservedAtMs: clocks.nextServerObservedAtMs,
        latestAppliedNowMs: clocks.nextAppliedNowMs,
      },
      applied: true,
    };
  }
  const res = outcome.response;
  if (
    res.userId !== state.userId ||
    res.sessionId !== state.sessionId ||
    res.requestId !== sentContext.requestId
  ) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  const clocks = advanceObservationClocks(state, res.observedAt, nowMs);
  if (!clocks.ok) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (state.latestServerRevision !== null && res.emailChangeRevision < state.latestServerRevision) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'STALE_SERVER_REVISION' };
  }
  const nextRevision =
    state.latestServerRevision === null
      ? res.emailChangeRevision
      : Math.max(state.latestServerRevision, res.emailChangeRevision);
  return {
    state: {
      ...state,
      activeRequest: null,
      appliedMutationGen: state.appliedMutationGen + 1,
      latestServerRevision: nextRevision,
      latestServerObservedAtMs: clocks.nextServerObservedAtMs,
      latestAppliedNowMs: clocks.nextAppliedNowMs,
      terminalRequestIds: appendTerminalRequestId(state.terminalRequestIds, sentContext.requestId),
    },
    applied: true,
  };
}

/**
 * R4a/R4b: Một reducer đọc duy nhất cho CẢ `GET /api/profile/email-change/current` lẫn `GET /api/profile.pendingEmailChange`:
 * 1. Kiểm `userId` và `sessionId` trước mọi thứ.
 * 2. Dùng `observedAt` (`clock_timestamp()` lấy trong CÙNG câu SQL với projection & revision) kết hợp thời gian lúc áp dụng phản hồi (`nowMs`),
 *    giữ đơn điệu không lùi theo phản hồi trễ hay đồng hồ cục bộ lùi.
 * 3. Chặn mở panel với mọi bản pending đã hết TTL (`effectiveNowMs >= Date.parse(expiresAt)`) ở MỌI revision (kể cả revision mới hơn!).
 * 4. Với `incoming === null` đồng revision: cập nhật `latestServerObservedAtMs` mà KHÔNG biến ID chưa xác nhận thành `terminalRequestIds`;
 *    về sau bản `Y` cũ cùng revision sẽ bị chặn bởi `latestServerObservedAtMs >= Y.expiresAt` (`STALE_EXPIRED_SNAPSHOT`).
 * 5. Không tăng `appliedMutationGen` khi áp dụng Read; thứ tự gửi/nhận không loại revision mới hơn.
 */
export function applyEmailChangeCurrentSyncOutcome(
  state: EmailChangeClientState,
  sentContext: EmailChangeCurrentSyncContext,
  response: GetCurrentEmailChangeResponse,
  nowMs?: number
): EmailChangeTransitionResult {
  if (sentContext.userId !== state.userId || sentContext.sessionId !== state.sessionId) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (response.userId !== state.userId || response.sessionId !== state.sessionId) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }
  if (response.pendingRequest !== null && !response.pendingRequest.belongsToCurrentSession) {
    return { state, applied: false, ignoredReason: 'CONTEXT_MISMATCH' };
  }

  const incomingRev = response.emailChangeRevision;
  const currentRev = state.latestServerRevision;
  if (currentRev !== null && incomingRev < currentRev) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'STALE_SERVER_REVISION' };
  }

  const explicitNowMs = nowMs ?? sentContext.referenceNowMs;
  const clocks = advanceObservationClocks(state, response.observedAt, explicitNowMs);
  if (!clocks.ok) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONTEXT_MISMATCH' };
  }

  const incoming = response.pendingRequest;
  const equalRevision = currentRev !== null && incomingRev === currentRev;

  if (equalRevision) {
    if (incoming === null) {
      if (state.activeRequest === null) {
        return {
          state: {
            ...state,
            latestServerObservedAtMs: clocks.nextServerObservedAtMs,
            latestAppliedNowMs: clocks.nextAppliedNowMs,
          },
          applied: true,
        };
      }
      if (!isPendingEmailChangeExpired(state.activeRequest, clocks.effectiveNowMs)) {
        return {
          state,
          applied: false,
          activeRequestPreserved: true,
          ignoredReason: 'EQUAL_REVISION_NOT_EXPIRED',
        };
      }
      return {
        state: {
          ...state,
          activeRequest: null,
          latestServerObservedAtMs: clocks.nextServerObservedAtMs,
          latestAppliedNowMs: clocks.nextAppliedNowMs,
        },
        applied: true,
      };
    }

    if (state.terminalRequestIds.includes(incoming.requestId)) {
      return {
        state: {
          ...state,
          latestServerObservedAtMs: clocks.nextServerObservedAtMs,
          latestAppliedNowMs: clocks.nextAppliedNowMs,
        },
        applied: false,
        activeRequestPreserved: true,
        ignoredReason: 'TERMINAL_REQUEST',
      };
    }
    if (isPendingEmailChangeExpired(incoming, clocks.effectiveNowMs)) {
      const clearSameExpiredActive = state.activeRequest?.requestId === incoming.requestId;
      return {
        state: {
          ...state,
          activeRequest: clearSameExpiredActive ? null : state.activeRequest,
          latestServerObservedAtMs: clocks.nextServerObservedAtMs,
          latestAppliedNowMs: clocks.nextAppliedNowMs,
        },
        applied: false,
        activeRequestPreserved: !clearSameExpiredActive && state.activeRequest !== null,
        ignoredReason: 'STALE_EXPIRED_SNAPSHOT',
      };
    }
    if (state.activeRequest && state.activeRequest.requestId !== incoming.requestId) {
      return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'CONFLICTING_SAME_REVISION' };
    }
    const merged = mergeMonotonicPendingRequest(state.activeRequest, incoming);
    if (!merged.accepted) {
      return { state, applied: false, activeRequestPreserved: true, ignoredReason: merged.reason };
    }
    return {
      state: {
        ...state,
        activeRequest: merged.request,
        latestServerObservedAtMs: clocks.nextServerObservedAtMs,
        latestAppliedNowMs: clocks.nextAppliedNowMs,
      },
      applied: true,
    };
  }

  // Nhánh strictly newer server revision (`currentRev === null || incomingRev > currentRev`):
  if (incoming === null) {
    return {
      state: {
        ...state,
        activeRequest: null,
        latestServerRevision: incomingRev,
        latestServerObservedAtMs: clocks.nextServerObservedAtMs,
        latestAppliedNowMs: clocks.nextAppliedNowMs,
      },
      applied: true,
    };
  }
  if (state.terminalRequestIds.includes(incoming.requestId)) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: 'TERMINAL_REQUEST' };
  }
  if (isPendingEmailChangeExpired(incoming, clocks.effectiveNowMs)) {
    const isServerTerminal = TERMINAL_EMAIL_CHANGE_STATUSES.has(incoming.status);
    return {
      state: {
        ...state,
        activeRequest: null,
        latestServerRevision: incomingRev,
        latestServerObservedAtMs: clocks.nextServerObservedAtMs,
        latestAppliedNowMs: clocks.nextAppliedNowMs,
        terminalRequestIds: isServerTerminal
          ? appendTerminalRequestId(state.terminalRequestIds, incoming.requestId)
          : state.terminalRequestIds,
      },
      applied: false,
      activeRequestPreserved: false,
      ignoredReason: 'STALE_EXPIRED_SNAPSHOT',
    };
  }
  const merged = mergeMonotonicPendingRequest(state.activeRequest, incoming);
  if (!merged.accepted) {
    return { state, applied: false, activeRequestPreserved: true, ignoredReason: merged.reason };
  }
  const nextTerminals =
    state.activeRequest && state.activeRequest.requestId !== merged.request.requestId
      ? appendTerminalRequestId(state.terminalRequestIds, state.activeRequest.requestId)
      : state.terminalRequestIds;
  return {
    state: {
      ...state,
      activeRequest: merged.request,
      latestServerRevision: incomingRev,
      latestServerObservedAtMs: clocks.nextServerObservedAtMs,
      latestAppliedNowMs: clocks.nextAppliedNowMs,
      terminalRequestIds: nextTerminals,
    },
    applied: true,
  };
}

/**
 * R4a/R4b: Chuẩn hóa payload `GET /api/profile` thành cùng đầu vào của `applyEmailChangeCurrentSyncOutcome`
 * (chỉ 1 trường `emailChangeRevision` và `observedAt` lấy trong 1 câu SQL projection của `(userId, session.id)`).
 */
export function toEmailChangeSyncFromProfile(profile: CustomerProfileView): GetCurrentEmailChangeResponse {
  return {
    userId: profile.userId,
    sessionId: profile.session.id,
    emailChangeRevision: profile.emailChangeRevision,
    observedAt: profile.observedAt,
    pendingRequest: profile.pendingEmailChange,
  };
}

export type RevocationDeliveryOrigin = 'WAL' | 'SNAPSHOT' | 'UNVERIFIED';

export interface RevocationActivationContext {
  readonly activationEpoch: number; // tăng đơn điệu sau mỗi lần bù /since + POST /ack, reseed, hoặc chuyển nguồn
  readonly anchorMs: number; // mốc UTC epoch ms xác lập sau bù + ACK bền
  readonly expectedTopic?: string;
}

export interface RevocationHeartbeatSample {
  readonly activationEpoch: number;
  readonly anchorMs: number;
  readonly sourceEmittedAtMs: number;
  readonly deliveryOrigin: 'WAL';
}

export interface RevocationHeartbeatState {
  readonly activeSample: RevocationHeartbeatSample | null;
}

function decodeKafkaHeaderExactUtf8(
  headers: Readonly<Record<string, unknown>> | undefined,
  targetName: string
): { readonly found: true; readonly value: string } | { readonly found: false; readonly reason: 'MISSING' | 'INVALID' } {
  if (!headers) {
    return { found: false, reason: 'MISSING' };
  }
  const needle = targetName.toLowerCase();
  const matchedEntries = Object.entries(headers).filter(([k]) => k.toLowerCase() === needle);
  if (matchedEntries.length === 0) {
    return { found: false, reason: 'MISSING' };
  }
  if (matchedEntries.length > 1) {
    return { found: false, reason: 'INVALID' };
  }
  const rawVal = matchedEntries[0]?.[1];
  const scalar = Array.isArray(rawVal) ? (rawVal.length === 1 ? rawVal[0] : undefined) : rawVal;
  if (scalar === undefined || scalar === null) {
    return { found: false, reason: Array.isArray(rawVal) && rawVal.length > 1 ? 'INVALID' : 'MISSING' };
  }
  if (typeof scalar === 'string') {
    const trimmed = scalar.trim();
    return trimmed.length > 0 ? { found: true, value: trimmed } : { found: false, reason: 'INVALID' };
  }
  if (scalar instanceof Uint8Array) {
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(scalar).trim();
      return decoded.length > 0 ? { found: true, value: decoded } : { found: false, reason: 'INVALID' };
    } catch {
      return { found: false, reason: 'INVALID' };
    }
  }
  return { found: false, reason: 'INVALID' };
}

/**
 * R5: Giải mã nguồn gốc CDC từ Debezium (`HeaderFrom$Value` sao chép `op` vào Kafka header `x-cdc-op` trước `EventRouter`):
 * - CHỈ trả `deliveryOrigin: 'WAL'` khi đúng `expectedTopic` (mặc định `outbox.event.revocation`) VÀ `x-cdc-op === 'c'`.
 * - `x-cdc-op === 'r'` -> `SNAPSHOT` (dòng snapshot không phải WAL); thiếu/lỗi header hay `op` khác -> `UNVERIFIED`.
 */
export function decodeRevocationKafkaProvenance(input: {
  readonly topic: string;
  readonly expectedTopic?: string;
  readonly headers?: Readonly<Record<string, unknown>>;
}):
  | { readonly deliveryOrigin: 'WAL'; readonly cdcOp: 'c' }
  | { readonly deliveryOrigin: 'SNAPSHOT'; readonly cdcOp: 'r'; readonly reason: 'SNAPSHOT_READ_NOT_WAL' }
  | {
      readonly deliveryOrigin: 'UNVERIFIED';
      readonly cdcOp: null;
      readonly reason: 'TOPIC_MISMATCH' | 'MISSING_PROVENANCE_HEADER' | 'INVALID_PROVENANCE_HEADER';
    } {
  const expectedTopic = input.expectedTopic ?? REVOCATION_KAFKA_TOPIC;
  if (input.topic !== expectedTopic) {
    return { deliveryOrigin: 'UNVERIFIED', cdcOp: null, reason: 'TOPIC_MISMATCH' };
  }
  const header = decodeKafkaHeaderExactUtf8(input.headers, REVOCATION_CDC_OP_HEADER);
  if (!header.found) {
    return {
      deliveryOrigin: 'UNVERIFIED',
      cdcOp: null,
      reason: header.reason === 'MISSING' ? 'MISSING_PROVENANCE_HEADER' : 'INVALID_PROVENANCE_HEADER',
    };
  }
  if (header.value === 'c') {
    return { deliveryOrigin: 'WAL', cdcOp: 'c' };
  }
  if (header.value === 'r') {
    return { deliveryOrigin: 'SNAPSHOT', cdcOp: 'r', reason: 'SNAPSHOT_READ_NOT_WAL' };
  }
  return { deliveryOrigin: 'UNVERIFIED', cdcOp: null, reason: 'INVALID_PROVENANCE_HEADER' };
}

/**
 * R5: Giải mã thông điệp CDC Debezium từ Kafka topic `outbox.event.revocation`
 * (hỗ trợ cả JSON trực tiếp lẫn `{ schema, payload }`), gồm cả `REVOCATION_STREAM_HEARTBEAT`.
 * TUYỆT ĐỐI không gắn nhãn `WAL` theo mặc định khi thiếu `provenance` hoặc header `x-cdc-op`.
 */
export function parseRevocationKafkaMessage(
  rawValue: string,
  provenance?: {
    readonly topic: string;
    readonly expectedTopic?: string;
    readonly headers?: Readonly<Record<string, unknown>>;
  }
):
  | {
      readonly ok: true;
      readonly event: IdentityRevocationKafkaEvent;
      readonly deliveryOrigin: RevocationDeliveryOrigin;
    }
  | { readonly ok: false; readonly reason: 'INVALID_JSON' | 'INVALID_CONTRACT_SCHEMA' } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawValue) as unknown;
  } catch {
    return { ok: false, reason: 'INVALID_JSON' };
  }
  const candidate =
    parsedJson !== null &&
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson) &&
    'payload' in parsedJson &&
    'schema' in parsedJson &&
    Object.keys(parsedJson).length === 2
      ? (parsedJson as { payload: unknown }).payload
      : parsedJson;

  const validated = IdentityRevocationKafkaEventSchema.safeParse(candidate);
  if (!validated.success) {
    return { ok: false, reason: 'INVALID_CONTRACT_SCHEMA' };
  }
  const deliveryOrigin: RevocationDeliveryOrigin = provenance
    ? decodeRevocationKafkaProvenance(provenance).deliveryOrigin
    : 'UNVERIFIED';
  return { ok: true, event: validated.data, deliveryOrigin };
}

function isValidActivationContext(activation: RevocationActivationContext | undefined | null): activation is RevocationActivationContext {
  return (
    activation !== null &&
    activation !== undefined &&
    Number.isInteger(activation.activationEpoch) &&
    activation.activationEpoch >= 1 &&
    Number.isFinite(activation.anchorMs) &&
    activation.anchorMs > 0
  );
}

function normalizeActiveSampleForActivation(
  sample: RevocationHeartbeatSample | null,
  activation: RevocationActivationContext
): RevocationHeartbeatSample | null {
  if (
    !sample ||
    sample.deliveryOrigin !== 'WAL' ||
    sample.activationEpoch !== activation.activationEpoch ||
    sample.anchorMs !== activation.anchorMs ||
    !Number.isFinite(sample.sourceEmittedAtMs) ||
    sample.sourceEmittedAtMs < activation.anchorMs
  ) {
    return null;
  }
  return sample;
}

function isStoredHeartbeatSampleFresh(
  sample: RevocationHeartbeatSample | null,
  activation: RevocationActivationContext | undefined | null,
  nowMs: number
): boolean {
  if (!isValidActivationContext(activation) || !Number.isFinite(nowMs)) {
    return false;
  }
  const validSample = normalizeActiveSampleForActivation(sample, activation);
  if (!validSample) {
    return false;
  }
  const ageMs = nowMs - validSample.sourceEmittedAtMs;
  return ageMs >= -300_000 && ageMs <= CORE_REVOCATION_HEARTBEAT_STALE_SECONDS * 1000;
}

/** R5: Xóa / quay vòng thế hệ heartbeat lưu mỗi khi reseed, chuyển nguồn hoặc đổi anchor sau bù & ACK */
export function rotateRevocationActivationEpoch(
  _previousState: RevocationHeartbeatState,
  _nextActivation: RevocationActivationContext
): RevocationHeartbeatState {
  return { activeSample: null };
}

/** R5: Đánh giá định kỳ độ tươi heartbeat (cùng invariant với nhánh merge, bảo đảm mẫu cũ/khác anchor/ngoài 15s -> DEGRADED_SYNCING) */
export function evaluateRevocationHeartbeatHealth(
  currentState: RevocationHeartbeatState,
  activation: RevocationActivationContext | undefined | null,
  nowMs: number
): { readonly state: RevocationHeartbeatState; readonly heartbeatFresh: boolean } {
  if (!isValidActivationContext(activation)) {
    return { state: { activeSample: null }, heartbeatFresh: false };
  }
  const normalizedSample = normalizeActiveSampleForActivation(currentState.activeSample, activation);
  const nextState: RevocationHeartbeatState = { activeSample: normalizedSample };
  return {
    state: nextState,
    heartbeatFresh: isStoredHeartbeatSampleFresh(normalizedSample, activation, nowMs),
  };
}

/**
 * R5: Hợp nhất đơn điệu mốc `sourceEmittedAt` của `REVOCATION_STREAM_HEARTBEAT`:
 * - KHÔNG mặc định `WAL`; CHỈ chấp nhận khi `deliveryOrigin === 'WAL'` đã xác minh từ Debezium header `x-cdc-op === 'c'` & đúng topic.
 * - Bắt buộc `activation` hợp lệ (`activationEpoch >= 1`, `anchorMs > 0` sau bù `/since` & `POST /ack`).
 * - Mọi chuyển đổi anchor/epoch tự vô hiệu mẫu của lần kích hoạt cũ; bản mới không hợp lệ / lệch đồng hồ > 300s không làm hỏng mẫu hợp lệ đang giữ.
 */
export function mergeMonotonicSourceHeartbeat(
  currentState: RevocationHeartbeatState,
  incoming: RevocationStreamHeartbeatEvent,
  nowMs: number,
  options?: {
    readonly activation?: RevocationActivationContext | null;
    readonly deliveryOrigin?: RevocationDeliveryOrigin;
  }
): {
  readonly accepted: boolean;
  readonly state: RevocationHeartbeatState;
  readonly latestEmittedAtMs: number | null;
  readonly heartbeatFresh: boolean;
  readonly ignoredReason?:
    | 'INVALID_ACTIVATION_ANCHOR'
    | 'INVALID_CLOCK'
    | 'UNVERIFIED_DELIVERY_ORIGIN'
    | 'SNAPSHOT_READ_NOT_WAL'
    | 'INVALID_TIMESTAMP'
    | 'BEFORE_ACTIVATION_ANCHOR'
    | 'STALE_TIMESTAMP';
} {
  const activation = options?.activation;
  if (!isValidActivationContext(activation)) {
    return {
      accepted: false,
      state: { activeSample: null },
      latestEmittedAtMs: null,
      heartbeatFresh: false,
      ignoredReason: 'INVALID_ACTIVATION_ANCHOR',
    };
  }

  const heldSample = normalizeActiveSampleForActivation(currentState.activeSample, activation);
  const preservedState: RevocationHeartbeatState = { activeSample: heldSample };

  if (!Number.isFinite(nowMs)) {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample?.sourceEmittedAtMs ?? null,
      heartbeatFresh: false,
      ignoredReason: 'INVALID_CLOCK',
    };
  }

  const heldFresh = isStoredHeartbeatSampleFresh(heldSample, activation, nowMs);
  const origin = options?.deliveryOrigin ?? 'UNVERIFIED';

  if (origin === 'SNAPSHOT') {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample?.sourceEmittedAtMs ?? null,
      heartbeatFresh: heldFresh,
      ignoredReason: 'SNAPSHOT_READ_NOT_WAL',
    };
  }
  if (origin !== 'WAL') {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample?.sourceEmittedAtMs ?? null,
      heartbeatFresh: heldFresh,
      ignoredReason: 'UNVERIFIED_DELIVERY_ORIGIN',
    };
  }

  const incomingMs = Date.parse(incoming.data.sourceEmittedAt);
  if (!Number.isFinite(incomingMs) || incomingMs - nowMs > 300_000) {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample?.sourceEmittedAtMs ?? null,
      heartbeatFresh: heldFresh,
      ignoredReason: 'INVALID_TIMESTAMP',
    };
  }
  if (incomingMs < activation.anchorMs) {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample?.sourceEmittedAtMs ?? null,
      heartbeatFresh: heldFresh,
      ignoredReason: 'BEFORE_ACTIVATION_ANCHOR',
    };
  }
  if (heldSample !== null && incomingMs <= heldSample.sourceEmittedAtMs) {
    return {
      accepted: false,
      state: preservedState,
      latestEmittedAtMs: heldSample.sourceEmittedAtMs,
      heartbeatFresh: heldFresh,
      ignoredReason: 'STALE_TIMESTAMP',
    };
  }

  const nextSample: RevocationHeartbeatSample = {
    activationEpoch: activation.activationEpoch,
    anchorMs: activation.anchorMs,
    sourceEmittedAtMs: incomingMs,
    deliveryOrigin: 'WAL',
  };
  return {
    accepted: true,
    state: { activeSample: nextSample },
    latestEmittedAtMs: incomingMs,
    heartbeatFresh: isStoredHeartbeatSampleFresh(nextSample, activation, nowMs),
  };
}

export function normalizeEmailChangeInitiatePayload(raw: InitiateEmailChangeRequest) {
  return {
    currentPassword: raw.currentPassword,
    newEmail: normalizeEmail(raw.newEmail),
  };
}

export function exportProfilePasswordJsonSchemas() {
  const opts = { target: 'draft-07', io: 'input' } as const;
  return {
    SignInMfaChallengeResponse: z.toJSONSchema(SignInMfaChallengeResponseSchema, opts),
    IdentitySignInResponse: z.toJSONSchema(IdentitySignInResponseSchema, opts),
    ApiSignInResponse: z.toJSONSchema(ApiSignInResponseSchema, opts),
    VerifyMfaRequest: z.toJSONSchema(VerifyMfaRequestSchema, opts),
    PendingEmailChangeView: z.toJSONSchema(PendingEmailChangeViewSchema, opts),
    CustomerProfileView: z.toJSONSchema(CustomerProfileViewSchema, opts),
    UpdateCustomerProfileRequest: z.toJSONSchema(UpdateCustomerProfileRequestSchema, opts),
    UpdateCustomerProfileResponse: z.toJSONSchema(UpdateCustomerProfileResponseSchema, opts),
    ProfileConflictErrorResponse: z.toJSONSchema(ProfileConflictErrorResponseSchema, opts),
    ProfileErrorResponse: z.toJSONSchema(ProfileErrorResponseSchema, opts),
    ProfileErrorCode: z.toJSONSchema(ProfileErrorCodeSchema, opts),
    ChangeCustomerPasswordRequest: z.toJSONSchema(ChangeCustomerPasswordRequestSchema, opts),
    ChangeCustomerPasswordResponse: z.toJSONSchema(ChangeCustomerPasswordResponseSchema, opts),
    GetCurrentEmailChangeResponse: z.toJSONSchema(GetCurrentEmailChangeResponseSchema, opts),
    InitiateEmailChangeRequest: z.toJSONSchema(InitiateEmailChangeRequestSchema, opts),
    InitiateEmailChangeResponse: z.toJSONSchema(InitiateEmailChangeResponseSchema, opts),
    VerifyEmailChangeOtpRequest: z.toJSONSchema(VerifyEmailChangeOtpRequestSchema, opts),
    VerifyEmailChangeOtpResponse: z.toJSONSchema(VerifyEmailChangeOtpResponseSchema, opts),
    CancelEmailChangeRequest: z.toJSONSchema(CancelEmailChangeRequestSchema, opts),
    CancelEmailChangeResponse: z.toJSONSchema(CancelEmailChangeResponseSchema, opts),
    CommitEmailChangeRequest: z.toJSONSchema(CommitEmailChangeRequestSchema, opts),
    CommitEmailChangeResponse: z.toJSONSchema(CommitEmailChangeResponseSchema, opts),
    OutboxNotificationClaimCheckEvent: z.toJSONSchema(OutboxNotificationClaimCheckEventSchema, opts),
    InternalClaimCheckConsumeRequest: z.toJSONSchema(InternalClaimCheckConsumeRequestSchema, opts),
    InternalClaimCheckConsumeResponse: z.toJSONSchema(InternalClaimCheckConsumeResponseSchema, opts),
    InternalClaimCheckAuthorizeSendRequest: z.toJSONSchema(InternalClaimCheckAuthorizeSendRequestSchema, opts),
    InternalClaimCheckAuthorizeSendResponse: z.toJSONSchema(InternalClaimCheckAuthorizeSendResponseSchema, opts),
    InternalClaimCheckReleaseRequest: z.toJSONSchema(InternalClaimCheckReleaseRequestSchema, opts),
    InternalClaimCheckReleaseResponse: z.toJSONSchema(InternalClaimCheckReleaseResponseSchema, opts),
    InternalClaimCheckTurnOutcomeRequest: z.toJSONSchema(InternalClaimCheckTurnOutcomeRequestSchema, opts),
    InternalClaimCheckTurnOutcomeResponse: z.toJSONSchema(InternalClaimCheckTurnOutcomeResponseSchema, opts),
    InternalClaimCheckV2ErrorResponse: z.toJSONSchema(InternalClaimCheckV2ErrorResponseSchema, opts),
    InternalClaimCheckTurnOutcomeError: z.toJSONSchema(InternalClaimCheckTurnOutcomeErrorSchema, opts),
    IdentityRevocationStreamEvent: z.toJSONSchema(IdentityRevocationStreamEventSchema, opts),
    RevocationStreamHeartbeatEvent: z.toJSONSchema(RevocationStreamHeartbeatEventSchema, opts),
    IdentityRevocationKafkaEvent: z.toJSONSchema(IdentityRevocationKafkaEventSchema, opts),
    InternalRevocationWatermarkResponse: z.toJSONSchema(InternalRevocationWatermarkResponseSchema, opts),
    InternalRevocationBatchResponse: z.toJSONSchema(InternalRevocationBatchResponseSchema, opts),
    RevocationHistoryPrunedError: z.toJSONSchema(RevocationHistoryPrunedErrorSchema, opts),
    InternalRevocationAckRequest: z.toJSONSchema(InternalRevocationAckRequestSchema, opts),
    InternalRevocationAckResponse: z.toJSONSchema(InternalRevocationAckResponseSchema, opts),
    InternalRevocationAckError: z.toJSONSchema(InternalRevocationAckErrorSchema, opts),
  };
}
