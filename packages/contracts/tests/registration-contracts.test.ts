import { describe, expect, it } from 'vitest';
import {
  CANONICAL_EMAIL_REGEX,
  countUnicodeCodePointsNFC,
  CustomerRegisteredEventPayloadSchema,
  CustomerRegisterRequestSchema,
  CustomerRegistrationDomainError,
  CustomerRegistrationErrorCode,
  exportRegistrationJsonSchemas,
  InternalForwardingErrorResponseSchema,
  normalizeAndValidateCustomerRegisterData,
  RegisterClientErrorResponseSchema,
  RegisterResponseSchema,
  resolveRegistrationBffErrorResponse,
  UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
  validateCustomerPasswordClient,
  validateCustomerPasswordServer,
} from '../src/auth/registration.ts';

describe('@platform/contracts — A-01 (007) Customer Registration contracts', () => {
  it('accepts raw outer email whitespace and NFD > 128 code units in pure structural Wire Schema', () => {
    const spacedEmail = CustomerRegisterRequestSchema.safeParse({
      fullName: '  Nguyễn Văn Test ',
      email: '  Test.User@Example.COM  ',
      password: 'mat khau hop le tren 15 ky tu',
      phone: '',
    });
    expect(spacedEmail.success).toBe(true);

    const nfdLong = CustomerRegisterRequestSchema.safeParse({
      fullName: 'Minh Anh',
      email: 'user@example.com',
      password: 'e\u0301'.repeat(128),
    });
    expect(nfdLong.success).toBe(true);
    if (nfdLong.success) {
      expect(countUnicodeCodePointsNFC(nfdLong.data.password)).toBe(128);
    }

    expect(
      CustomerRegisterRequestSchema.safeParse({
        fullName: 'Minh Anh',
        email: 'user@example.com',
        password: 'a'.repeat(1025),
      }).success
    ).toBe(false);
  });

  it('normalizes fullName, email, canonical +84 phone while preserving password outer spaces', () => {
    const normalized = normalizeAndValidateCustomerRegisterData({
      fullName: '  Nguyễn Văn A  ',
      email: '  Alice.Bob+Tag@Sub.Example.COM  ',
      password: '  chuyen tau cuoi he 2026  ',
      phone: '0912345678',
    });

    expect(normalized).toEqual({
      fullName: 'Nguyễn Văn A',
      email: 'alice.bob+tag@sub.example.com',
      password: '  chuyen tau cuoi he 2026  ',
      phone: '+84912345678',
    });

    expect(() =>
      normalizeAndValidateCustomerRegisterData({
        fullName: '   ',
        email: 'test@example.com',
        password: 'mat khau hop le tren 15 ky tu',
      })
    ).toThrow(CustomerRegistrationDomainError);

    for (const invalidEmail of ['.alice@example.com', 'alice..bob@example.com', 'alice.@example.com', 'a!b@example.com', 'a@example.c']) {
      expect(CANONICAL_EMAIL_REGEX.test(invalidEmail)).toBe(false);
      expect(() =>
        normalizeAndValidateCustomerRegisterData({
          fullName: 'Nguyễn Văn Test',
          email: invalidEmail,
          password: 'mat khau hop le tren 15 ky tu',
        })
      ).toThrow(/INVALID_EMAIL_FORMAT|định dạng/);
    }
  });

  it('enforces PWD-001..PWD-004 boundaries and fail-secure missing blocklist checker', () => {
    const blockedSet = new Set(['123456789123456789']);
    const isBlocked = (lower: string) => blockedSet.has(lower);

    expect(validateCustomerPasswordServer('Pass#Word12345', isBlocked)).toMatchObject({
      valid: false,
      lengthNFC: 14,
      code: CustomerRegistrationErrorCode.PWD_LENGTH_INVALID,
    });
    expect(validateCustomerPasswordServer('ChuyenTau#2026V', isBlocked)).toMatchObject({
      valid: true,
      lengthNFC: 15,
    });
    expect(validateCustomerPasswordServer('e\u0301'.repeat(128), isBlocked)).toMatchObject({
      valid: true,
      lengthNFC: 128,
    });
    expect(validateCustomerPasswordServer('e\u0301'.repeat(129), isBlocked)).toMatchObject({
      valid: false,
      lengthNFC: 129,
      code: CustomerRegistrationErrorCode.PWD_LENGTH_INVALID,
    });
    expect(validateCustomerPasswordServer('123456789123456789', isBlocked)).toMatchObject({
      valid: false,
      code: CustomerRegistrationErrorCode.PASSWORD_IN_BLOCKLIST,
    });

    // Fail-secure if blocklist predicate is missing
    expect(
      validateCustomerPasswordServer(
        'valid passphrase over fifteen',
        undefined as unknown as (lower: string) => boolean
      )
    ).toMatchObject({
      valid: false,
      code: 'BLOCKLIST_SERVICE_UNAVAILABLE',
    });

    expect(validateCustomerPasswordClient('12345678901234').valid).toBe(false);
    expect(validateCustomerPasswordClient('123456789012345').valid).toBe(true);
  });

  it('dispatches all 7 BFF error response cases safely without leaking internal 401 or raw errors', () => {
    expect(
      resolveRegistrationBffErrorResponse(401, {
        success: false,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
        message: 'secret mismatch',
      })
    ).toEqual({
      clientStatus: 500,
      clientPayload: {
        success: false,
        code: 'INTERNAL_ERROR',
        message: 'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau ít phút.',
      },
      internalLoggedAsError: true,
    });

    expect(
      resolveRegistrationBffErrorResponse(400, {
        success: false,
        code: 'MALFORMED_FORWARDED_IP',
        message: 'bad header',
      }).clientStatus
    ).toBe(500);

    const pwd400 = resolveRegistrationBffErrorResponse(400, {
      success: false,
      code: 'PASSWORD_IN_BLOCKLIST',
      message: 'Mật khẩu quá phổ biến.',
      fieldErrors: { password: 'Mật khẩu quá phổ biến.' },
    });
    expect(pwd400.clientStatus).toBe(400);
    expect(pwd400.internalLoggedAsError).toBe(false);

    const rate429 = resolveRegistrationBffErrorResponse(
      429,
      {
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Quá số lần thử đăng ký.',
      },
      { retryAfter: '900' }
    );
    expect(rate429.clientStatus).toBe(429);
    expect(rate429.retryAfterHeader).toBe('900');

    expect(resolveRegistrationBffErrorResponse(503, '<html>Down</html>').clientStatus).toBe(500);
    expect(
      resolveRegistrationBffErrorResponse(503, {
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'Dịch vụ tạm thời gián đoạn.',
      }).clientStatus
    ).toBe(503);
  });

  it('validates unified success, outbox event payload, and JSON Schema Draft-07 export', () => {
    expect(
      RegisterResponseSchema.safeParse({
        success: true,
        message: UNIFIED_REGISTRATION_SUCCESS_MESSAGE,
      }).success
    ).toBe(true);

    expect(
      RegisterClientErrorResponseSchema.safeParse({
        success: false,
        code: 'PWD_LENGTH_INVALID',
        message: 'Too short',
      }).success
    ).toBe(true);

    expect(
      InternalForwardingErrorResponseSchema.safeParse({
        success: false,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
        message: 'Invalid secret',
      }).success
    ).toBe(true);

    expect(
      CustomerRegisteredEventPayloadSchema.safeParse({
        eventId: '01955000-0000-7000-8000-000000000001',
        eventType: 'CUSTOMER_REGISTERED',
        eventVersion: 'v1',
        timestamp: '2026-11-30T10:00:00.000Z',
        data: {
          userId: '01955000-0000-7000-8000-000000000002',
          email: 'customer@example.com',
          fullName: 'Nguyễn Văn A',
          phone: '+84912345678',
          emailVerified: false,
          role: 'CUSTOMER',
        },
      }).success
    ).toBe(true);

    const schemas = exportRegistrationJsonSchemas();
    expect(schemas.CustomerRegisterRequest).toHaveProperty('$schema', 'http://json-schema.org/draft-07/schema#');
    expect(schemas.CustomerRegisterRequest).toHaveProperty('type', 'object');
  });
});
