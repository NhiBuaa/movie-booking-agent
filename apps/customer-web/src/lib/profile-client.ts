import {
  CancelEmailChangeRequestSchema,
  CancelEmailChangeResponseSchema,
  ChangeCustomerPasswordRequestSchema,
  ChangeCustomerPasswordResponseSchema,
  CommitEmailChangeRequestSchema,
  CommitEmailChangeResponseSchema,
  CustomerProfileViewSchema,
  GetCurrentEmailChangeResponseSchema,
  InitiateEmailChangeRequestSchema,
  InitiateEmailChangeResponseSchema,
  ProfileConflictErrorResponseSchema,
  ProfileErrorCode,
  ProfileErrorResponseSchema,
  UpdateCustomerProfileRequestSchema,
  UpdateCustomerProfileResponseSchema,
  VerifyEmailChangeOtpRequestSchema,
  VerifyEmailChangeOtpResponseSchema,
  parseAndValidateCustomerDob,
  type CancelEmailChangeRequest,
  type CancelEmailChangeResponse,
  type ChangeCustomerPasswordRequest,
  type ChangeCustomerPasswordResponse,
  type CommitEmailChangeRequest,
  type CommitEmailChangeResponse,
  type CustomerProfileView,
  type GetCurrentEmailChangeResponse,
  type InitiateEmailChangeRequest,
  type InitiateEmailChangeResponse,
  type UpdateCustomerProfileRequest,
  type UpdateCustomerProfileResponse,
  type VerifyEmailChangeOtpRequest,
  type VerifyEmailChangeOtpResponse,
} from '@platform/contracts';

export class ProfileClientError extends Error {
  code: string;
  status: number;
  field?: string;
  retryAfterSeconds?: number;
  latestProfile?: CustomerProfileView;
  remainingAttempts?: number;

  constructor(options: {
    code: string;
    message: string;
    status: number;
    field?: string;
    retryAfterSeconds?: number;
    latestProfile?: CustomerProfileView;
    remainingAttempts?: number;
  }) {
    super(options.message);
    this.name = 'ProfileClientError';
    this.code = options.code;
    this.status = options.status;
    this.field = options.field;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.latestProfile = options.latestProfile;
    this.remainingAttempts = options.remainingAttempts;
  }
}

export interface ProfileClientRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export function formatIsoDateToVnDmy(isoDate: string | null): string {
  if (!isoDate) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function parseUiDateInputToIso(
  rawInput: string,
  now: Date = new Date()
): { ok: true; isoDate: string | null } | { ok: false; code: 'PROFILE_DOB_INVALID' | 'PROFILE_DOB_IN_FUTURE'; message: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: true, isoDate: null };
  }

  let candidateIso: string | null = null;
  const dmyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{1,4})$/.exec(trimmed);
  if (dmyMatch) {
    const day = dmyMatch[1]!.padStart(2, '0');
    const month = dmyMatch[2]!.padStart(2, '0');
    const year = dmyMatch[3]!.padStart(4, '0');
    candidateIso = `${year}-${month}-${day}`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    candidateIso = trimmed;
  }

  if (!candidateIso) {
    return {
      ok: false,
      code: 'PROFILE_DOB_INVALID',
      message: 'Vui lòng nhập ngày sinh theo định dạng DD/MM/YYYY (ví dụ 14/05/1998).',
    };
  }

  const check = parseAndValidateCustomerDob(candidateIso, now);
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      message:
        check.code === 'PROFILE_DOB_IN_FUTURE'
          ? 'Ngày sinh không được lớn hơn ngày hiện tại theo múi giờ Việt Nam.'
          : 'Ngày sinh không hợp lệ theo lịch dương.',
    };
  }

  return { ok: true, isoDate: check.isoDate };
}

export function formatIsoTimestampToVn(isoTimestamp: string | null): string {
  if (!isoTimestamp) return '';
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return isoTimestamp;
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(parsed);
}

function extractRetryHeader(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

async function parseProfileError(res: Response): Promise<ProfileClientError> {
  const retryFromHeader = extractRetryHeader(res);
  try {
    const raw = (await res.json()) as unknown;

    const conflict = ProfileConflictErrorResponseSchema.safeParse(raw);
    if (conflict.success) {
      return new ProfileClientError({
        code: conflict.data.error.code,
        message: conflict.data.error.message,
        status: res.status || 409,
        latestProfile: conflict.data.error.latestProfile,
      });
    }

    const structured = ProfileErrorResponseSchema.safeParse(raw);
    if (structured.success) {
      return new ProfileClientError({
        code: structured.data.error.code,
        message: structured.data.error.message,
        status: res.status,
        field: structured.data.error.field,
        retryAfterSeconds: structured.data.error.retryAfterSeconds ?? retryFromHeader,
      });
    }

    if (raw && typeof raw === 'object') {
      const rec = raw as {
        code?: unknown;
        message?: unknown;
        field?: unknown;
        retryAfterSeconds?: unknown;
        remainingAttempts?: unknown;
        error?: { code?: unknown; message?: unknown };
      };
      const code =
        typeof rec.code === 'string'
          ? rec.code
          : typeof rec.error?.code === 'string'
            ? rec.error.code
            : res.status === 401
              ? ProfileErrorCode.UNAUTHENTICATED
              : ProfileErrorCode.SERVICE_UNAVAILABLE;
      const message =
        typeof rec.message === 'string'
          ? rec.message
          : typeof rec.error?.message === 'string'
            ? rec.error.message
            : 'Không thể xử lý yêu cầu hồ sơ lúc này.';
      return new ProfileClientError({
        code,
        message,
        status: res.status,
        field: typeof rec.field === 'string' ? rec.field : undefined,
        retryAfterSeconds: typeof rec.retryAfterSeconds === 'number' ? rec.retryAfterSeconds : retryFromHeader,
        remainingAttempts: typeof rec.remainingAttempts === 'number' ? rec.remainingAttempts : undefined,
      });
    }
  } catch {
    // non-JSON response body
  }

  return new ProfileClientError({
    code: res.status === 401 ? ProfileErrorCode.UNAUTHENTICATED : ProfileErrorCode.SERVICE_UNAVAILABLE,
    message:
      res.status === 401
        ? 'Phiên đăng nhập đã hết hiệu lực. Vui lòng đăng nhập lại.'
        : 'Dịch vụ hồ sơ tạm thời không phản hồi. Vui lòng thử lại sau.',
    status: res.status || 503,
    retryAfterSeconds: retryFromHeader,
  });
}

async function requestProfileJson<T>(
  path: string,
  init: {
    method: 'GET' | 'PATCH' | 'POST';
    body?: unknown;
    options?: ProfileClientRequestOptions;
    fallbackTimeoutCode?: string;
  },
  schema: { parse: (val: unknown) => T }
): Promise<T> {
  const fetchImpl = init.options?.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(path, {
      method: init.method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.options?.signal,
    });
  } catch {
    throw new ProfileClientError({
      code: init.fallbackTimeoutCode ?? ProfileErrorCode.SERVICE_UNAVAILABLE,
      message: 'Mất kết nối hoặc hết thời gian chờ dịch vụ Identity.',
      status: 503,
    });
  }

  if (!res.ok) {
    throw await parseProfileError(res);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ProfileClientError({
      code: ProfileErrorCode.SERVICE_UNAVAILABLE,
      message: 'Phản hồi từ máy chủ hồ sơ không đúng định dạng.',
      status: 503,
    });
  }

  try {
    return schema.parse(json);
  } catch {
    throw new ProfileClientError({
      code: ProfileErrorCode.SERVICE_UNAVAILABLE,
      message: 'Dữ liệu hồ sơ trả về không khớp hợp đồng.',
      status: 503,
    });
  }
}

export const profileClient = {
  async getProfile(options?: ProfileClientRequestOptions): Promise<CustomerProfileView> {
    return requestProfileJson('/api/profile', { method: 'GET', options }, CustomerProfileViewSchema);
  },

  async updateProfile(
    input: UpdateCustomerProfileRequest,
    options?: ProfileClientRequestOptions
  ): Promise<UpdateCustomerProfileResponse> {
    const validated = UpdateCustomerProfileRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile',
      { method: 'PATCH', body: validated, options },
      UpdateCustomerProfileResponseSchema
    );
  },

  async changePassword(
    input: ChangeCustomerPasswordRequest,
    options?: ProfileClientRequestOptions
  ): Promise<ChangeCustomerPasswordResponse> {
    const validated = ChangeCustomerPasswordRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile/password',
      { method: 'POST', body: validated, options },
      ChangeCustomerPasswordResponseSchema
    );
  },

  async getCurrentEmailChange(options?: ProfileClientRequestOptions): Promise<GetCurrentEmailChangeResponse> {
    return requestProfileJson(
      '/api/profile/email-change/current',
      { method: 'GET', options },
      GetCurrentEmailChangeResponseSchema
    );
  },

  async initiateEmailChange(
    input: InitiateEmailChangeRequest,
    options?: ProfileClientRequestOptions
  ): Promise<InitiateEmailChangeResponse> {
    const validated = InitiateEmailChangeRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile/email-change/initiate',
      { method: 'POST', body: validated, options },
      InitiateEmailChangeResponseSchema
    );
  },

  async verifyEmailChangeOtp(
    input: VerifyEmailChangeOtpRequest,
    options?: ProfileClientRequestOptions
  ): Promise<VerifyEmailChangeOtpResponse> {
    const validated = VerifyEmailChangeOtpRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile/email-change/verify-otp',
      { method: 'POST', body: validated, options },
      VerifyEmailChangeOtpResponseSchema
    );
  },

  async cancelEmailChange(
    input: CancelEmailChangeRequest,
    options?: ProfileClientRequestOptions
  ): Promise<CancelEmailChangeResponse> {
    const validated = CancelEmailChangeRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile/email-change/cancel',
      { method: 'POST', body: validated, options },
      CancelEmailChangeResponseSchema
    );
  },

  async commitEmailChange(
    input: CommitEmailChangeRequest,
    options?: ProfileClientRequestOptions
  ): Promise<CommitEmailChangeResponse> {
    const validated = CommitEmailChangeRequestSchema.parse(input);
    return requestProfileJson(
      '/api/profile/email-change/commit',
      { method: 'POST', body: validated, options },
      CommitEmailChangeResponseSchema
    );
  },
};
