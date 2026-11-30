import { z } from 'zod';
import { normalizePhoneNumber, VIETNAMESE_PHONE_REGEX } from './schemas.ts';

/**
 * Shared A-01 (007) Customer Registration contracts, wire schemas, domain normalization,
 * password policy validators, BFF dispatching logic, and cross-language JSON Schema export.
 * Written with `as const` objects & explicit class fields for Node 24 `erasableSyntaxOnly` compatibility.
 */

export const CustomerRegistrationErrorCode = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  FULL_NAME_REQUIRED: 'FULL_NAME_REQUIRED',
  INVALID_EMAIL_FORMAT: 'INVALID_EMAIL_FORMAT',
  PWD_LENGTH_INVALID: 'PWD_LENGTH_INVALID',
  PASSWORD_IN_BLOCKLIST: 'PASSWORD_IN_BLOCKLIST',
  PASSWORD_CONFIRM_MISMATCH: 'PASSWORD_CONFIRM_MISMATCH',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  UNAUTHORIZED_INTERNAL_CALL: 'UNAUTHORIZED_INTERNAL_CALL',
  MALFORMED_FORWARDED_IP: 'MALFORMED_FORWARDED_IP',
} as const;
export type CustomerRegistrationErrorCode =
  (typeof CustomerRegistrationErrorCode)[keyof typeof CustomerRegistrationErrorCode];

export const RegistrationRoleCode = {
  CUSTOMER: 'CUSTOMER',
} as const;
export type RegistrationRoleCode = (typeof RegistrationRoleCode)[keyof typeof RegistrationRoleCode];

export const OutboxEventStatus = {
  PENDING: 'PENDING',
  PUBLISHED: 'PUBLISHED',
  FAILED: 'FAILED',
} as const;
export type OutboxEventStatus = (typeof OutboxEventStatus)[keyof typeof OutboxEventStatus];

/**
 * Canonical email format aligned with Better Auth and Zod default email validator after trim + lowercase.
 * Rejects leading/trailing/consecutive dots, rare characters like `!`, and 1-char TLDs like `.c`.
 */
export const CANONICAL_EMAIL_REGEX =
  /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/i;

export const UNIFIED_REGISTRATION_SUCCESS_MESSAGE =
  'Yêu cầu đăng ký đã được tiếp nhận. Nếu địa chỉ email hợp lệ và chưa có tài khoản, hướng dẫn xác minh tài khoản sẽ được gửi đến hộp thư của bạn. Nếu bạn đã có tài khoản từ trước, vui lòng đăng nhập hoặc sử dụng chức năng khôi phục mật khẩu.';

/**
 * Pure structural Wire Schema for `POST /api/v1/identity/register` and `POST /api/auth/register`.
 * Deliberately omits `.trim()`, `.toLowerCase()`, and `.email()` on the wire per PL5 & ADR-0014
 * so raw inputs with outer whitespace pass transport validation and are normalized at Application Layer.
 */
export const CustomerRegisterRequestSchema = z.object({
  fullName: z
    .string({ error: 'Vui lòng nhập họ và tên đầy đủ.' })
    .min(1, { error: 'Họ và tên không được để trống.' })
    .max(100, { error: 'Họ và tên không được vượt quá 100 ký tự.' }),

  email: z
    .string({ error: 'Vui lòng nhập địa chỉ email.' })
    .min(1, { error: 'Địa chỉ email không được để trống.' })
    .max(254, { error: 'Địa chỉ email thô không được vượt quá 254 ký tự.' }),

  password: z
    .string({ error: 'Vui lòng nhập mật khẩu.' })
    .min(1, { error: 'Mật khẩu không được để trống.' })
    .max(1024, {
      error: 'Độ dài chuỗi mật khẩu thô vượt quá giới hạn an toàn truyền tải (tối đa 1024 ký tự).',
    }),

  phone: z
    .string()
    .regex(VIETNAMESE_PHONE_REGEX, { error: 'Số điện thoại không đúng định dạng số di động Việt Nam.' })
    .optional()
    .or(z.literal('')),
});

export type CustomerRegisterRequest = z.infer<typeof CustomerRegisterRequestSchema>;

export interface NormalizedCustomerRegisterData {
  fullName: string;
  email: string;
  password: string;
  phone?: string;
}

export class CustomerRegistrationDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CustomerRegistrationDomainError';
    this.code = code;
  }
}

export function normalizeAndValidateCustomerRegisterData(
  raw: CustomerRegisterRequest
): NormalizedCustomerRegisterData {
  const trimmedName = raw.fullName.trim();
  if (trimmedName.length < 1) {
    throw new CustomerRegistrationDomainError(
      CustomerRegistrationErrorCode.FULL_NAME_REQUIRED,
      'Họ và tên không được chỉ chứa khoảng trắng.'
    );
  }

  const normalizedEmail = raw.email.trim().toLowerCase();
  if (!CANONICAL_EMAIL_REGEX.test(normalizedEmail) || normalizedEmail.length > 254) {
    throw new CustomerRegistrationDomainError(
      CustomerRegistrationErrorCode.INVALID_EMAIL_FORMAT,
      'Địa chỉ email không đúng định dạng chuẩn sau khi chuẩn hóa.'
    );
  }

  let normalizedPhone: string | undefined;
  if (raw.phone && raw.phone.trim() !== '') {
    const canonicalPhone = normalizePhoneNumber(raw.phone);
    if (!canonicalPhone) {
      throw new CustomerRegistrationDomainError(
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Số điện thoại không đúng định dạng số di động Việt Nam.'
      );
    }
    normalizedPhone = canonicalPhone;
  }

  return {
    fullName: trimmedName,
    email: normalizedEmail,
    password: raw.password,
    phone: normalizedPhone,
  };
}

export const RegisterResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
});
export type RegisterResponse = z.infer<typeof RegisterResponseSchema>;

export const RegisterClientErrorResponseSchema = z.object({
  success: z.literal(false),
  code: z.enum([
    CustomerRegistrationErrorCode.VALIDATION_ERROR,
    CustomerRegistrationErrorCode.FULL_NAME_REQUIRED,
    CustomerRegistrationErrorCode.INVALID_EMAIL_FORMAT,
    CustomerRegistrationErrorCode.PWD_LENGTH_INVALID,
    CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST,
    CustomerRegistrationErrorCode.PASSWORD_CONFIRM_MISMATCH,
    CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED,
  ]),
  message: z.string(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
});
export type RegisterClientErrorResponse = z.infer<typeof RegisterClientErrorResponseSchema>;

export const RegisterSystemErrorResponseSchema = z.object({
  success: z.literal(false),
  code: z.enum([
    CustomerRegistrationErrorCode.INTERNAL_ERROR,
    CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
  ]),
  message: z.string(),
});
export type RegisterSystemErrorResponse = z.infer<typeof RegisterSystemErrorResponseSchema>;

export const InternalForwardingErrorResponseSchema = z.object({
  success: z.literal(false),
  code: z.enum([
    CustomerRegistrationErrorCode.UNAUTHORIZED_INTERNAL_CALL,
    CustomerRegistrationErrorCode.MALFORMED_FORWARDED_IP,
  ]),
  message: z.string(),
});
export type InternalForwardingErrorResponse = z.infer<typeof InternalForwardingErrorResponseSchema>;

export const CustomerRegistrationErrorResponseSchema = z.union([
  RegisterClientErrorResponseSchema,
  RegisterSystemErrorResponseSchema,
  InternalForwardingErrorResponseSchema,
]);
export type CustomerRegistrationErrorResponse = z.infer<typeof CustomerRegistrationErrorResponseSchema>;

export const CustomerRegisteredEventPayloadSchema = z.object({
  eventId: z.uuid(),
  eventType: z.literal('CUSTOMER_REGISTERED'),
  eventVersion: z.literal('v1'),
  timestamp: z.iso.datetime(),
  data: z.object({
    userId: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    phone: z.string().optional(),
    emailVerified: z.literal(false),
    role: z.literal(RegistrationRoleCode.CUSTOMER),
  }),
});
export type CustomerRegisteredEventPayload = z.infer<typeof CustomerRegisteredEventPayloadSchema>;

export function countUnicodeCodePointsNFC(input: string): number {
  return Array.from(input.normalize('NFC')).length;
}

export interface RegistrationPasswordValidationResult {
  valid: boolean;
  lengthNFC: number;
  code?: 'PWD_LENGTH_INVALID' | 'PASSWORD_IN_BLOCKLIST' | 'BLOCKLIST_SERVICE_UNAVAILABLE';
  message?: string;
}

export function validateCustomerPasswordServer(
  password: string,
  isBlocked: (normalizedLower: string) => boolean
): RegistrationPasswordValidationResult {
  if (typeof isBlocked !== 'function') {
    return {
      valid: false,
      lengthNFC: 0,
      code: 'BLOCKLIST_SERVICE_UNAVAILABLE',
      message: 'Dịch vụ kiểm tra an toàn mật khẩu tạm thời không khả dụng. Vui lòng thử lại sau.',
    };
  }

  const normalized = password.normalize('NFC');
  const len = Array.from(normalized).length;

  if (len < 15 || len > 128) {
    return {
      valid: false,
      lengthNFC: len,
      code: CustomerRegistrationErrorCode.PWD_LENGTH_INVALID,
      message: 'Mật khẩu phải có độ dài từ 15 đến 128 ký tự (sau khi chuẩn hóa Unicode NFC).',
    };
  }

  if (isBlocked(normalized.toLowerCase())) {
    return {
      valid: false,
      lengthNFC: len,
      code: CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST,
      message: 'Mật khẩu này quá phổ biến hoặc đã từng bị lộ. Vui lòng chọn mật khẩu khác an toàn hơn.',
    };
  }

  return {
    valid: true,
    lengthNFC: len,
  };
}

export interface ClientPasswordValidationResult {
  valid: boolean;
  lengthNFC: number;
  message?: string;
}

export function validateCustomerPasswordClient(password: string): ClientPasswordValidationResult {
  const normalized = password.normalize('NFC');
  const len = Array.from(normalized).length;

  if (len < 15 || len > 128) {
    return {
      valid: false,
      lengthNFC: len,
      message: 'Mật khẩu phải có độ dài từ 15 đến 128 ký tự.',
    };
  }

  return {
    valid: true,
    lengthNFC: len,
  };
}

export interface RegistrationBffErrorDispatchResult {
  clientStatus: number;
  clientPayload: {
    success: false;
    code: string;
    message: string;
    fieldErrors?: Record<string, string>;
  };
  retryAfterHeader?: string;
  internalLoggedAsError: boolean;
}

/**
 * Classifies Identity Service HTTP error responses at the Web BFF boundary using BOTH HTTP status
 * AND payload schema/code so internal forwarding errors (HTTP 401/400) never leak to browsers.
 */
export function resolveRegistrationBffErrorResponse(
  identityStatus: number,
  identityBody: unknown,
  headers?: { retryAfter?: string }
): RegistrationBffErrorDispatchResult {
  const forwardingParse = InternalForwardingErrorResponseSchema.safeParse(identityBody);
  if (forwardingParse.success) {
    if (
      (identityStatus === 401 && forwardingParse.data.code === CustomerRegistrationErrorCode.UNAUTHORIZED_INTERNAL_CALL) ||
      (identityStatus === 400 && forwardingParse.data.code === CustomerRegistrationErrorCode.MALFORMED_FORWARDED_IP)
    ) {
      return {
        clientStatus: 500,
        clientPayload: {
          success: false,
          code: CustomerRegistrationErrorCode.INTERNAL_ERROR,
          message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau ít phút.',
        },
        internalLoggedAsError: true,
      };
    }
  }

  const clientErrParse = RegisterClientErrorResponseSchema.safeParse(identityBody);
  if (clientErrParse.success) {
    if (identityStatus === 400 && clientErrParse.data.code !== CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED) {
      return {
        clientStatus: 400,
        clientPayload: clientErrParse.data,
        internalLoggedAsError: false,
      };
    }
    if (identityStatus === 429 && clientErrParse.data.code === CustomerRegistrationErrorCode.RATE_LIMIT_EXCEEDED) {
      return {
        clientStatus: 429,
        clientPayload: clientErrParse.data,
        retryAfterHeader: headers?.retryAfter,
        internalLoggedAsError: false,
      };
    }
  }

  const systemErrParse = RegisterSystemErrorResponseSchema.safeParse(identityBody);
  if (systemErrParse.success && (identityStatus === 500 || identityStatus === 503)) {
    return {
      clientStatus: identityStatus,
      clientPayload: systemErrParse.data,
      internalLoggedAsError: true,
    };
  }

  return {
    clientStatus: 500,
    clientPayload: {
      success: false,
      code: CustomerRegistrationErrorCode.INTERNAL_ERROR,
      message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau ít phút.',
    },
    internalLoggedAsError: true,
  };
}

export function exportRegistrationJsonSchemas() {
  return {
    CustomerRegisterRequest: z.toJSONSchema(CustomerRegisterRequestSchema, {
      target: 'draft-07',
      io: 'input',
    }),
    RegisterResponse: z.toJSONSchema(RegisterResponseSchema, {
      target: 'draft-07',
    }),
    RegisterClientErrorResponse: z.toJSONSchema(RegisterClientErrorResponseSchema, {
      target: 'draft-07',
    }),
    RegisterSystemErrorResponse: z.toJSONSchema(RegisterSystemErrorResponseSchema, {
      target: 'draft-07',
    }),
    InternalForwardingErrorResponse: z.toJSONSchema(InternalForwardingErrorResponseSchema, {
      target: 'draft-07',
    }),
    CustomerRegisteredEventPayload: z.toJSONSchema(CustomerRegisteredEventPayloadSchema, {
      target: 'draft-07',
    }),
  };
}
