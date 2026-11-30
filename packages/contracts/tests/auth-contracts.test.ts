import { describe, expect, it } from 'vitest';
import {
  AccountStatus,
  ApiAuthErrorResponseSchema,
  ApiAuthSnapshotResponseSchema,
  ApiLogoutResponseSchema,
  ApiNullableAuthSnapshotResponseSchema,
  AuthErrorCode,
  AuthErrorCodeSchema,
  AuthSnapshotSchema,
  exportAuthJsonSchemas,
  getPhoneLookupVariants,
  IdentityGetSessionResponseSchema,
  LoginEmailRequestSchema,
  LoginIdentifierRequestSchema,
  LogoutCurrentResultSchema,
  LogoutState,
  normalizeEmail,
  normalizePhoneNumber,
  parseLoginEmailRequestInput,
  parseLoginIdentifier,
  parseLoginIdentifierRequestInput,
  SessionMode,
} from '../src/auth/schemas.ts';

describe('@platform/contracts — A-03 Auth boundary schemas (T007)', () => {
  it('validates LoginEmailRequest with required email/password/rememberMe and rejects unknown or server-owned fields', () => {
    const valid = LoginEmailRequestSchema.safeParse({
      email: 'customer@example.com',
      password: 'correct horse battery staple',
      rememberMe: false,
    });
    expect(valid.success).toBe(true);

    expect(
      LoginEmailRequestSchema.safeParse({
        email: 'customer@example.com',
        password: 'correct horse battery staple',
      }).success
    ).toBe(false);

    expect(
      LoginEmailRequestSchema.safeParse({
        email: 'customer@example.com',
        password: '',
        rememberMe: false,
      }).success
    ).toBe(false);

    for (const forbiddenField of ['userId', 'role', 'status', 'deadline', 'expiresAt', 'mode', 'phone', 'otp']) {
      const bad = LoginEmailRequestSchema.safeParse({
        email: 'customer@example.com',
        password: 'correct horse battery staple',
        rememberMe: true,
        [forbiddenField]: 'injected',
      });
      expect(bad.success).toBe(false);
    }
  });

  it('normalizes external whitespace and lowercases email without trimming or altering password', () => {
    expect(normalizeEmail('  NhIBuAa@Cinora.VN \n')).toBe('nhibuaa@cinora.vn');

    const parsed = parseLoginEmailRequestInput({
      email: '  Customer.One@Cinora.VN ',
      password: '  keep leading and trailing spaces!  ',
      rememberMe: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.email).toBe('customer.one@cinora.vn');
      expect(parsed.data.password).toBe('  keep leading and trailing spaces!  ');
      expect(parsed.data.rememberMe).toBe(true);
    }
  });

  it('normalizes and validates email or Vietnamese phone identifiers strictly for LoginIdentifierRequest', () => {
    expect(normalizePhoneNumber('0901234567')).toBe('+84901234567');
    expect(normalizePhoneNumber(' +84 901 234 567 ')).toBe('+84901234567');
    expect(normalizePhoneNumber('0123456789')).toBeNull();
    expect(getPhoneLookupVariants('+84901234567')).toEqual(['+84901234567', '0901234567']);

    expect(parseLoginIdentifier('0901 234 567')).toEqual({
      kind: 'phone',
      canonical: '+84901234567',
      lookupVariants: ['+84901234567', '0901234567'],
      rateLimitKey: 'phone:+84901234567',
    });

    const parsedPhone = parseLoginIdentifierRequestInput({
      identifier: ' 0901 234 567 ',
      password: '  keep spaces  ',
      rememberMe: false,
    });
    expect(parsedPhone.success).toBe(true);
    if (parsedPhone.success) {
      expect(parsedPhone.data.identifier).toBe('+84901234567');
      expect(parsedPhone.data.password).toBe('  keep spaces  ');
    }

    const parsedEmail = parseLoginIdentifierRequestInput({
      identifier: '  USER@CINORA.VN ',
      password: 'secret-value-here',
      rememberMe: true,
    });
    expect(parsedEmail.success).toBe(true);
    if (parsedEmail.success) {
      expect(parsedEmail.data.identifier).toBe('user@cinora.vn');
    }

    expect(
      parseLoginIdentifierRequestInput({
        identifier: 'not-an-email-or-phone',
        password: 'secret',
        rememberMe: false,
      }).success
    ).toBe(false);

    expect(
      LoginIdentifierRequestSchema.safeParse({
        identifier: '+84901234567',
        password: 'secret',
        rememberMe: false,
        role: 'ADMIN',
      }).success
    ).toBe(false);
  });

  it('validates public AuthSnapshot with ISO UTC timestamps and rejects leaked secrets, roles, or non-UTC offsets', () => {
    const snapshot = {
      user: {
        id: '01954f6c-7e8a-7000-8000-000000000001',
        email: 'customer@cinora.vn',
        name: 'Khách hàng thử nghiệm',
        emailVerified: true,
        accountStatus: AccountStatus.ACTIVE,
      },
      session: {
        id: '01954f6c-7e8a-7000-8000-000000000002',
        mode: SessionMode.STANDARD,
        expiresAt: '2026-11-29T07:30:00.000Z',
        absoluteExpiresAt: '2026-11-29T19:00:00.000Z',
      },
    };

    expect(AuthSnapshotSchema.safeParse(snapshot).success).toBe(true);

    expect(
      AuthSnapshotSchema.safeParse({
        ...snapshot,
        session: {
          ...snapshot.session,
          expiresAt: '2026-11-29T14:30:00+07:00',
        },
      }).success
    ).toBe(false);

    expect(
      AuthSnapshotSchema.safeParse({
        ...snapshot,
        user: { ...snapshot.user, role: 'CUSTOMER' },
      }).success
    ).toBe(false);

    expect(
      AuthSnapshotSchema.safeParse({
        ...snapshot,
        user: { ...snapshot.user, passwordHash: '$argon2id$...' },
      }).success
    ).toBe(false);

    expect(
      AuthSnapshotSchema.safeParse({
        ...snapshot,
        session: { ...snapshot.session, token: 'secret-cookie-value' },
      }).success
    ).toBe(false);

    expect(
      AuthSnapshotSchema.safeParse({
        ...snapshot,
        accessToken: 'jwt-should-not-exist',
      }).success
    ).toBe(false);
  });

  it('distinguishes raw Identity get-session response from Web BFF ApiResponse envelope', () => {
    const snapshot = {
      user: {
        id: '8a6c0f76-9e77-4f6a-a7a1-000000000001',
        email: 'unverified@cinora.vn',
        name: 'Unverified User',
        emailVerified: false,
        accountStatus: AccountStatus.PENDING_CLOSURE,
      },
      session: {
        id: '8a6c0f76-9e77-4f6a-a7a1-000000000002',
        mode: SessionMode.REMEMBERED,
        expiresAt: '2026-12-06T07:00:00.000Z',
        absoluteExpiresAt: '2026-12-29T07:00:00.000Z',
      },
    };

    const rawAuthenticated = IdentityGetSessionResponseSchema.safeParse(snapshot);
    const rawNull = IdentityGetSessionResponseSchema.safeParse(null);
    expect(rawAuthenticated.success).toBe(true);
    expect(rawNull.success).toBe(true);

    const bffWrapped = {
      success: true as const,
      data: snapshot,
      timestamp: '2026-11-29T07:00:00.000Z',
    };

    expect(ApiAuthSnapshotResponseSchema.safeParse(bffWrapped).success).toBe(true);
    expect(ApiNullableAuthSnapshotResponseSchema.safeParse({ success: true, data: null, timestamp: '2026-11-29T07:00:00.000Z' }).success).toBe(true);

    expect(ApiAuthSnapshotResponseSchema.safeParse(snapshot).success).toBe(false);
    expect(IdentityGetSessionResponseSchema.safeParse(bffWrapped).success).toBe(false);
  });

  it('validates LogoutCurrentResult states and BFF error union codes without exposing target inputs', () => {
    expect(LogoutCurrentResultSchema.safeParse({ state: LogoutState.ENDED }).success).toBe(true);
    expect(LogoutCurrentResultSchema.safeParse({ state: LogoutState.NO_VALID_LOCAL_CREDENTIAL }).success).toBe(true);
    expect(LogoutCurrentResultSchema.safeParse({ state: 'LOGOUT_UNCONFIRMED' }).success).toBe(false);
    expect(LogoutCurrentResultSchema.safeParse({ state: 'ENDED', sessionId: 'forged' }).success).toBe(false);

    expect(
      ApiLogoutResponseSchema.safeParse({
        success: true,
        data: { state: LogoutState.ENDED },
        timestamp: '2026-11-29T07:00:00.000Z',
      }).success
    ).toBe(true);

    for (const code of Object.values(AuthErrorCode)) {
      expect(AuthErrorCodeSchema.safeParse(code).success).toBe(true);
      expect(
        ApiAuthErrorResponseSchema.safeParse({
          success: false,
          error: {
            code,
            message: 'Public error message',
          },
          timestamp: '2026-11-29T07:00:00.000Z',
        }).success
      ).toBe(true);
    }

    expect(AuthErrorCodeSchema.safeParse('ACCOUNT_LOCKED_ENUMERATION_LEAK').success).toBe(false);
  });

  it('exports strict JSON Schemas via Zod 4 z.toJSONSchema() without degraded empty schemas (ADR-0014)', () => {
    const exported = exportAuthJsonSchemas();
    expect(Object.keys(exported).sort()).toEqual([
      'ApiAuthErrorResponse',
      'ApiAuthSnapshotResponse',
      'ApiLogoutResponse',
      'ApiNullableAuthSnapshotResponse',
      'AuthErrorCode',
      'AuthSnapshot',
      'IdentityGetSessionResponse',
      'LoginEmailRequest',
      'LoginIdentifierRequest',
      'LogoutCurrentResult',
    ]);

    for (const [name, schema] of Object.entries(exported)) {
      expect(schema, `${name} JSON Schema must be an object`).toBeTypeOf('object');
      expect(Object.keys(schema).length, `${name} must not collapse to {}`).toBeGreaterThan(0);
    }

    const loginJsonSchema = exported.LoginEmailRequest as Record<string, unknown>;
    expect(loginJsonSchema.type).toBe('object');
    expect(loginJsonSchema.additionalProperties).toBe(false);
    expect(loginJsonSchema.required).toEqual(['email', 'password', 'rememberMe']);

    const identifierJsonSchema = exported.LoginIdentifierRequest as Record<string, unknown>;
    expect(identifierJsonSchema.type).toBe('object');
    expect(identifierJsonSchema.additionalProperties).toBe(false);
    expect(identifierJsonSchema.required).toEqual(['identifier', 'password', 'rememberMe']);
  });
});
