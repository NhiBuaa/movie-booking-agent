import {
  ApiAuthErrorResponseSchema,
  ApiAuthSnapshotResponseSchema,
  ApiLogoutResponseSchema,
  ApiNullableAuthSnapshotResponseSchema,
  ApiSignInResponseSchema,
  AuthErrorCode,
  VerifyMfaRequestSchema,
  AuthenticatedSendVerificationResponseSchema,
  CustomerRegistrationErrorCode,
  PublicVerificationRequestResponseSchema,
  RegisterClientErrorResponseSchema,
  RegisterResponseSchema,
  RegisterSystemErrorResponseSchema,
  UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
  VerificationErrorResponseSchema,
  VerifyEmailOtpSuccessResponseSchema,
  type AuthSnapshot,
  type AuthenticatedSendVerificationRequest,
  type AuthenticatedSendVerificationResponse,
  type CustomerRegisterRequest,
  type IdentitySignInResponse,
  type LoginEmailRequest,
  type LoginIdentifierRequest,
  type LogoutCurrentResult,
  type PublicVerificationRequestResponse,
  type RegisterResponse,
  type VerificationErrorCode,
  type VerifyEmailOtpRequest,
  type VerifyEmailOtpSuccessResponse,
  type VerifyMfaRequest,
} from '@platform/contracts';

export class RegistrationClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fieldErrors?: Record<string, string>;
  readonly retryAfterSeconds?: number;

  constructor(
    code: string,
    message: string,
    status: number,
    fieldErrors?: Record<string, string>,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'RegistrationClientError';
    this.code = code;
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class AuthClientError extends Error {
  code: AuthErrorCode;
  status: number;
  retryAfterSeconds?: number;

  constructor(code: AuthErrorCode, message: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AuthClientError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface AuthClientRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

async function parseAuthError(res: Response, fallbackCode: AuthErrorCode): Promise<AuthClientError> {
  const retryHeader = res.headers.get('retry-after');
  const retryAfterSeconds = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
  const parsedRetry =
    retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? retryAfterSeconds
      : undefined;

  try {
    const raw = (await res.json()) as unknown;
    const parsed = ApiAuthErrorResponseSchema.safeParse(raw);
    if (parsed.success) {
      return new AuthClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        res.status,
        parsedRetry
      );
    }
  } catch {
    // non-JSON error body
  }

  return new AuthClientError(
    fallbackCode,
    'Dịch vụ xác thực tạm thời không phản hồi.',
    res.status || 503,
    parsedRetry
  );
}

async function postSignInStep(
  endpointPath: '/api/auth/sign-in/identifier' | '/api/auth/sign-in/email',
  input: LoginIdentifierRequest | LoginEmailRequest,
  options: AuthClientRequestOptions = {}
): Promise<IdentitySignInResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(endpointPath, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: options.signal,
    });
  } catch {
    throw new AuthClientError(
      AuthErrorCode.AUTH_UNAVAILABLE,
      'Không thể kết nối tới dịch vụ xác thực.',
      503
    );
  }

  if (!res.ok) {
    throw await parseAuthError(res, AuthErrorCode.AUTH_UNAVAILABLE);
  }

  let rawJson: unknown;
  try {
    rawJson = await res.json();
  } catch {
    throw new AuthClientError(
      AuthErrorCode.AUTH_UNAVAILABLE,
      'Phản hồi đăng nhập không hợp lệ.',
      503
    );
  }

  const parsed = ApiSignInResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new AuthClientError(
      AuthErrorCode.AUTH_UNAVAILABLE,
      'Dữ liệu phiên đăng nhập không hợp lệ.',
      503
    );
  }
  return parsed.data.data;
}

async function postSignInSnapshotOnly(
  endpointPath: '/api/auth/sign-in/identifier' | '/api/auth/sign-in/email',
  input: LoginIdentifierRequest | LoginEmailRequest,
  options: AuthClientRequestOptions = {}
): Promise<AuthSnapshot> {
  const stepResult = await postSignInStep(endpointPath, input, options);
  if ('status' in stepResult && stepResult.status === 'MFA_REQUIRED') {
    throw new AuthClientError(
      AuthErrorCode.INVALID_CREDENTIALS,
      'Tài khoản yêu cầu hoàn tất xác thực hai lớp (MFA).',
      401
    );
  }
  return stepResult as AuthSnapshot;
}

export const authClient = {
  async signInIdentifierStep(
    input: LoginIdentifierRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<IdentitySignInResponse> {
    return postSignInStep('/api/auth/sign-in/identifier', input, options);
  },

  async signInEmailStep(
    input: LoginEmailRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<IdentitySignInResponse> {
    return postSignInStep('/api/auth/sign-in/email', input, options);
  },

  async signInIdentifier(
    input: LoginIdentifierRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<AuthSnapshot> {
    return postSignInSnapshotOnly('/api/auth/sign-in/identifier', input, options);
  },

  async signInEmail(
    input: LoginEmailRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<AuthSnapshot> {
    return postSignInSnapshotOnly('/api/auth/sign-in/email', input, options);
  },

  async verifyMfa(
    input: VerifyMfaRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<AuthSnapshot> {
    const validated = VerifyMfaRequestSchema.parse(input);
    const fetchImpl = options.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl('/api/auth/verify-mfa', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validated),
        signal: options.signal,
      });
    } catch {
      throw new AuthClientError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Mất kết nối hoặc hết thời gian chờ khi xác thực hai lớp.',
        503
      );
    }

    if (!res.ok) {
      throw await parseAuthError(res, AuthErrorCode.AUTH_UNAVAILABLE);
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      throw new AuthClientError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Phản hồi xác thực hai lớp không hợp lệ.',
        503
      );
    }

    const parsed = ApiAuthSnapshotResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new AuthClientError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Dữ liệu phiên sau MFA không khớp hợp đồng.',
        503
      );
    }
    return parsed.data.data;
  },

  async getSession(options: AuthClientRequestOptions = {}): Promise<AuthSnapshot | null> {
    const fetchImpl = options.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl('/api/auth/get-session', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: options.signal,
      });
    } catch {
      throw new AuthClientError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Không thể kiểm tra trạng thái đăng nhập.',
        503
      );
    }

    if (!res.ok) {
      throw await parseAuthError(res, AuthErrorCode.AUTH_UNAVAILABLE);
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Phản hồi phiên không hợp lệ.', 503);
    }

    const parsed = ApiNullableAuthSnapshotResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Định dạng phiên không hợp lệ.', 503);
    }
    return parsed.data.data;
  },

  async touchSession(options: AuthClientRequestOptions = {}): Promise<AuthSnapshot> {
    const fetchImpl = options.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl('/api/auth/session/touch', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: options.signal,
      });
    } catch {
      throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Không thể gia hạn hoạt động phiên.', 503);
    }

    if (!res.ok) {
      throw await parseAuthError(res, AuthErrorCode.AUTH_UNAVAILABLE);
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Phản hồi gia hạn không hợp lệ.', 503);
    }

    const parsed = ApiAuthSnapshotResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Dữ liệu gia hạn phiên không hợp lệ.', 503);
    }
    return parsed.data.data;
  },

  async logoutCurrent(options: AuthClientRequestOptions = {}): Promise<LogoutCurrentResult> {
    const fetchImpl = options.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl('/api/auth/logout-current', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: options.signal,
      });
    } catch {
      throw new AuthClientError(
        AuthErrorCode.LOGOUT_UNCONFIRMED,
        'Chưa xác nhận đăng xuất với máy chủ. Vui lòng thử lại.',
        503
      );
    }

    if (!res.ok) {
      throw await parseAuthError(res, AuthErrorCode.LOGOUT_UNCONFIRMED);
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      throw new AuthClientError(
        AuthErrorCode.LOGOUT_UNCONFIRMED,
        'Không đọc được xác nhận đăng xuất từ máy chủ.',
        503
      );
    }

    const parsed = ApiLogoutResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new AuthClientError(
        AuthErrorCode.LOGOUT_UNCONFIRMED,
        'Xác nhận đăng xuất không hợp lệ.',
        503
      );
    }
    return parsed.data.data;
  },

  async registerCustomer(
    input: CustomerRegisterRequest,
    options: AuthClientRequestOptions = {}
  ): Promise<RegisterResponse> {
    const fetchImpl = options.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl('/api/auth/register', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: options.signal,
      });
    } catch {
      throw new RegistrationClientError(
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Không thể kết nối tới máy chủ để đăng ký. Vui lòng kiểm tra mạng và thử lại.',
        503
      );
    }

    const retryHeader = res.headers.get('retry-after');
    const retryAfterSeconds = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
    const parsedRetry =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds
        : undefined;

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      throw new RegistrationClientError(
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Phản hồi từ dịch vụ đăng ký không hợp lệ.',
        res.status || 503,
        undefined,
        parsedRetry
      );
    }

    if (!res.ok) {
      const clientParsed = RegisterClientErrorResponseSchema.safeParse(rawJson);
      if (clientParsed.success) {
        throw new RegistrationClientError(
          clientParsed.data.code,
          clientParsed.data.message,
          res.status,
          clientParsed.data.fieldErrors,
          parsedRetry
        );
      }

      const systemParsed = RegisterSystemErrorResponseSchema.safeParse(rawJson);
      if (systemParsed.success) {
        throw new RegistrationClientError(
          systemParsed.data.code,
          systemParsed.data.message,
          res.status,
          undefined,
          parsedRetry
        );
      }

      throw new RegistrationClientError(
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Dịch vụ đăng ký tạm thời không phản hồi.',
        res.status || 503,
        undefined,
        parsedRetry
      );
    }

    const parsed = RegisterResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new RegistrationClientError(
        CustomerRegistrationErrorCode.INTERNAL_ERROR,
        'Dữ liệu xác nhận đăng ký không hợp lệ.',
        500
      );
    }

    return parsed.data;
  },

  async requestVerificationEmail(
    input: { email: string },
    signal?: AbortSignal
  ): Promise<VerificationClientResult<PublicVerificationRequestResponse>> {
    return postVerificationJson(
      '/api/auth/verification/request',
      input,
      PublicVerificationRequestResponseSchema,
      { signal }
    );
  },

  async sendAuthenticatedVerification(
    input: AuthenticatedSendVerificationRequest,
    signal?: AbortSignal
  ): Promise<
    VerificationClientResult<AuthenticatedSendVerificationResponse>
  > {
    return postVerificationJson(
      '/api/auth/verification/send',
      input,
      AuthenticatedSendVerificationResponseSchema,
      { signal }
    );
  },

  async verifyEmailOtp(
    input: VerifyEmailOtpRequest,
    options: { signal?: AbortSignal; credentials?: RequestCredentials } = {}
  ): Promise<VerificationClientResult<VerifyEmailOtpSuccessResponse>> {
    return postVerificationJson(
      '/api/auth/verification/verify',
      input,
      VerifyEmailOtpSuccessResponseSchema,
      options
    );
  },
};

export type VerificationClientResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: VerificationErrorCode; message: string; retryAfterSeconds?: number };

async function postVerificationJson<T>(
  endpoint: string,
  payload: unknown,
  successSchema: { safeParse: (d: unknown) => { success: true; data: T } | { success: false } },
  { signal, credentials = 'include' }: { signal?: AbortSignal; credentials?: RequestCredentials } = {}
): Promise<VerificationClientResult<T>> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      credentials,
      cache: 'no-store',
      body: JSON.stringify(payload),
      signal,
    });
  } catch {
    return {
      ok: false,
      code: 'SERVICE_DEGRADED',
      message:
        'Không thể kết nối tới máy chủ để kiểm tra trạng thái xác minh. Vui lòng kiểm tra kết nối mạng và thử lại.',
    };
  }

  let rawJson: unknown = null;
  try {
    rawJson = await res.json();
  } catch {
    return {
      ok: false,
      code: 'SERVICE_DEGRADED',
      message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
    };
  }

  if (!res.ok) {
    const errParsed = VerificationErrorResponseSchema.safeParse(rawJson);
    const headerRetry = res.headers.get('retry-after');
    const parsedHeaderRetry = headerRetry ? Number.parseInt(headerRetry, 10) : undefined;
    if (errParsed.success) {
      return {
        ok: false,
        code: errParsed.data.error.code,
        message: errParsed.data.error.message,
        retryAfterSeconds:
          errParsed.data.error.retryAfterSeconds ??
          (Number.isFinite(parsedHeaderRetry) ? parsedHeaderRetry : undefined),
      };
    }
    return {
      ok: false,
      code: 'SERVICE_DEGRADED',
      message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
    };
  }

  const parsed = successSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'SERVICE_DEGRADED',
      message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
    };
  }
  return { ok: true, data: parsed.data };
}
