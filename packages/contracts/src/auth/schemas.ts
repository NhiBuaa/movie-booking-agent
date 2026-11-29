import { z } from 'zod';

/**
 * Canonical A-03 Identity and BFF Auth boundary schemas (Zod 4 -> JSON Schema -> Pydantic v2).
 * Uses `as const` objects to remain compatible with `erasableSyntaxOnly: true` under Node 24.
 */

export const AccountStatus = {
  ACTIVE: 'ACTIVE',
  PENDING_CLOSURE: 'PENDING_CLOSURE',
  LOCKED: 'LOCKED',
  DELETED: 'DELETED',
} as const;
export type AccountStatus = (typeof AccountStatus)[keyof typeof AccountStatus];

export const AccountStatusSchema = z.enum([
  AccountStatus.ACTIVE,
  AccountStatus.PENDING_CLOSURE,
  AccountStatus.LOCKED,
  AccountStatus.DELETED,
]);

export const SessionMode = {
  STANDARD: 'STANDARD',
  REMEMBERED: 'REMEMBERED',
} as const;
export type SessionMode = (typeof SessionMode)[keyof typeof SessionMode];

export const SessionModeSchema = z.enum([
  SessionMode.STANDARD,
  SessionMode.REMEMBERED,
]);

export const LogoutState = {
  ENDED: 'ENDED',
  NO_VALID_LOCAL_CREDENTIAL: 'NO_VALID_LOCAL_CREDENTIAL',
} as const;
export type LogoutState = (typeof LogoutState)[keyof typeof LogoutState];

export const LogoutStateSchema = z.enum([
  LogoutState.ENDED,
  LogoutState.NO_VALID_LOCAL_CREDENTIAL,
]);

export const AuthErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  EMAIL_VERIFICATION_REQUIRED: 'EMAIL_VERIFICATION_REQUIRED',
  ACCOUNT_ACTION_RESTRICTED: 'ACCOUNT_ACTION_RESTRICTED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  AUTH_RATE_LIMITED: 'AUTH_RATE_LIMITED',
  AUTH_BUSY: 'AUTH_BUSY',
  AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
  LOGOUT_UNCONFIRMED: 'LOGOUT_UNCONFIRMED',
} as const;
export type AuthErrorCode = (typeof AuthErrorCode)[keyof typeof AuthErrorCode];

export const AuthErrorCodeSchema = z.enum([
  AuthErrorCode.BAD_REQUEST,
  AuthErrorCode.INVALID_CREDENTIALS,
  AuthErrorCode.UNAUTHENTICATED,
  AuthErrorCode.FORBIDDEN,
  AuthErrorCode.EMAIL_VERIFICATION_REQUIRED,
  AuthErrorCode.ACCOUNT_ACTION_RESTRICTED,
  AuthErrorCode.PAYLOAD_TOO_LARGE,
  AuthErrorCode.AUTH_RATE_LIMITED,
  AuthErrorCode.AUTH_BUSY,
  AuthErrorCode.AUTH_UNAVAILABLE,
  AuthErrorCode.LOGOUT_UNCONFIRMED,
]);

/**
 * Pure boundary schema kept free of transforms so JSON Schema export matches input and output identically.
 */
export const LoginEmailRequestSchema = z.strictObject({
  email: z.email().max(320),
  password: z.string().min(1).max(16_384),
  rememberMe: z.boolean(),
});
export type LoginEmailRequest = z.infer<typeof LoginEmailRequestSchema>;

/**
 * Canonicalizes customer email per A-03 data model: trims outer whitespace and lowercases email only,
 * leaving password characters and whitespace completely untouched.
 */
export function normalizeEmail(rawEmail: string): string {
  return rawEmail.trim().toLowerCase();
}

export function parseLoginEmailRequestInput(input: unknown) {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const candidate = input as Record<string, unknown>;
    if (typeof candidate.email === 'string') {
      return LoginEmailRequestSchema.safeParse({
        ...candidate,
        email: normalizeEmail(candidate.email),
      });
    }
  }
  return LoginEmailRequestSchema.safeParse(input);
}

export const AuthUserSnapshotSchema = z.strictObject({
  id: z.string().min(1),
  email: z.email(),
  name: z.string().min(1),
  emailVerified: z.boolean(),
  accountStatus: AccountStatusSchema,
});
export type AuthUserSnapshot = z.infer<typeof AuthUserSnapshotSchema>;

export const AuthSessionSnapshotSchema = z.strictObject({
  id: z.string().min(1),
  mode: SessionModeSchema,
  expiresAt: z.iso.datetime(),
  absoluteExpiresAt: z.iso.datetime(),
});
export type AuthSessionSnapshot = z.infer<typeof AuthSessionSnapshotSchema>;

export const AuthSnapshotSchema = z.strictObject({
  user: AuthUserSnapshotSchema,
  session: AuthSessionSnapshotSchema,
});
export type AuthSnapshot = z.infer<typeof AuthSnapshotSchema>;

/**
 * Raw Identity `GET /api/auth/get-session` projection returns either `AuthSnapshot` or `null`,
 * distinct from the Web BFF `ApiResponse<T>` envelope.
 */
export const IdentityGetSessionResponseSchema = AuthSnapshotSchema.nullable();
export type IdentityGetSessionResponse = z.infer<typeof IdentityGetSessionResponseSchema>;

export const LogoutCurrentResultSchema = z.strictObject({
  state: LogoutStateSchema,
});
export type LogoutCurrentResult = z.infer<typeof LogoutCurrentResultSchema>;

export const AuthErrorDetailSchema = z.strictObject({
  code: AuthErrorCodeSchema,
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AuthErrorDetail = z.infer<typeof AuthErrorDetailSchema>;

export const ApiAuthSnapshotResponseSchema = z.strictObject({
  success: z.literal(true),
  data: AuthSnapshotSchema,
  message: z.string().optional(),
  timestamp: z.iso.datetime(),
});
export type ApiAuthSnapshotResponse = z.infer<typeof ApiAuthSnapshotResponseSchema>;

export const ApiNullableAuthSnapshotResponseSchema = z.strictObject({
  success: z.literal(true),
  data: AuthSnapshotSchema.nullable(),
  message: z.string().optional(),
  timestamp: z.iso.datetime(),
});
export type ApiNullableAuthSnapshotResponse = z.infer<typeof ApiNullableAuthSnapshotResponseSchema>;

export const ApiLogoutResponseSchema = z.strictObject({
  success: z.literal(true),
  data: LogoutCurrentResultSchema,
  message: z.string().optional(),
  timestamp: z.iso.datetime(),
});
export type ApiLogoutResponse = z.infer<typeof ApiLogoutResponseSchema>;

export const ApiAuthErrorResponseSchema = z.strictObject({
  success: z.literal(false),
  error: AuthErrorDetailSchema,
  timestamp: z.iso.datetime(),
});
export type ApiAuthErrorResponse = z.infer<typeof ApiAuthErrorResponseSchema>;

export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  emailVerified: boolean;
  accountStatus: AccountStatus;
}

export function exportAuthJsonSchemas() {
  return {
    LoginEmailRequest: z.toJSONSchema(LoginEmailRequestSchema),
    AuthSnapshot: z.toJSONSchema(AuthSnapshotSchema),
    IdentityGetSessionResponse: z.toJSONSchema(IdentityGetSessionResponseSchema),
    LogoutCurrentResult: z.toJSONSchema(LogoutCurrentResultSchema),
    AuthErrorCode: z.toJSONSchema(AuthErrorCodeSchema),
    ApiAuthSnapshotResponse: z.toJSONSchema(ApiAuthSnapshotResponseSchema),
    ApiNullableAuthSnapshotResponse: z.toJSONSchema(ApiNullableAuthSnapshotResponseSchema),
    ApiLogoutResponse: z.toJSONSchema(ApiLogoutResponseSchema),
    ApiAuthErrorResponse: z.toJSONSchema(ApiAuthErrorResponseSchema),
  };
}
