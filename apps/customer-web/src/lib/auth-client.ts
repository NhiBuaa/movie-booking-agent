import {
  ApiAuthErrorResponseSchema,
  ApiAuthSnapshotResponseSchema,
  ApiLogoutResponseSchema,
  ApiNullableAuthSnapshotResponseSchema,
  ApiSignInResponseSchema,
  AuthErrorCode,
  VerifyMfaRequestSchema,
  type AuthSnapshot,
  type IdentitySignInResponse,
  type LoginEmailRequest,
  type LoginIdentifierRequest,
  type LogoutCurrentResult,
  type VerifyMfaRequest,
} from '@platform/contracts';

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
};
