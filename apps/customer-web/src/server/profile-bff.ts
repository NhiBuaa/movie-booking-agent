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
  ProfileErrorCodeSchema,
  ProfileErrorResponseSchema,
  UpdateCustomerProfileRequestSchema,
  UpdateCustomerProfileResponseSchema,
  VerifyEmailChangeOtpRequestSchema,
  VerifyEmailChangeOtpResponseSchema,
  type ProfileConflictErrorResponse,
  type ProfileErrorResponse,
} from '@platform/contracts';
import type { z } from 'zod';
import { loadCustomerWebEnvConfig } from '../config/env.ts';
import {
  resolveIdentityTransportFetch,
  type IdentityClientTlsCredentials,
} from './identity-mtls-fetch.ts';
import { resolveAuthBffClientForwarding } from './recovery-bff-guard.ts';
import {
  buildBffSecurityHeaders,
  checkWebCsrf,
  readBoundedUtf8Body,
  resolveTrustedOriginsForRequest,
} from './identity-client.ts';

export type ProfileBffEndpointKey =
  | 'profile_get'
  | 'profile_patch'
  | 'profile_password'
  | 'email_change_current'
  | 'email_change_initiate'
  | 'email_change_verify_otp'
  | 'email_change_cancel'
  | 'email_change_commit';

interface EndpointSpec {
  readonly method: 'GET' | 'POST' | 'PATCH';
  readonly identityPath: string;
  readonly requestSchema?: z.ZodTypeAny;
  readonly responseSchema: z.ZodTypeAny;
}

const PROFILE_ENDPOINT_SPECS: Readonly<Record<ProfileBffEndpointKey, EndpointSpec>> = {
  profile_get: {
    method: 'GET',
    identityPath: '/api/v1/identity/profile',
    responseSchema: CustomerProfileViewSchema,
  },
  profile_patch: {
    method: 'PATCH',
    identityPath: '/api/v1/identity/profile',
    requestSchema: UpdateCustomerProfileRequestSchema,
    responseSchema: UpdateCustomerProfileResponseSchema,
  },
  profile_password: {
    method: 'POST',
    identityPath: '/api/v1/identity/profile/password',
    requestSchema: ChangeCustomerPasswordRequestSchema,
    responseSchema: ChangeCustomerPasswordResponseSchema,
  },
  email_change_current: {
    method: 'GET',
    identityPath: '/api/v1/identity/profile/email-change/current',
    responseSchema: GetCurrentEmailChangeResponseSchema,
  },
  email_change_initiate: {
    method: 'POST',
    identityPath: '/api/v1/identity/profile/email-change/initiate',
    requestSchema: InitiateEmailChangeRequestSchema,
    responseSchema: InitiateEmailChangeResponseSchema,
  },
  email_change_verify_otp: {
    method: 'POST',
    identityPath: '/api/v1/identity/profile/email-change/verify-otp',
    requestSchema: VerifyEmailChangeOtpRequestSchema,
    responseSchema: VerifyEmailChangeOtpResponseSchema,
  },
  email_change_cancel: {
    method: 'POST',
    identityPath: '/api/v1/identity/profile/email-change/cancel',
    requestSchema: CancelEmailChangeRequestSchema,
    responseSchema: CancelEmailChangeResponseSchema,
  },
  email_change_commit: {
    method: 'POST',
    identityPath: '/api/v1/identity/profile/email-change/commit',
    requestSchema: CommitEmailChangeRequestSchema,
    responseSchema: CommitEmailChangeResponseSchema,
  },
};

const EMAIL_CHANGE_BFF_ENDPOINTS = new Set<ProfileBffEndpointKey>([
  'email_change_current',
  'email_change_initiate',
  'email_change_verify_otp',
  'email_change_cancel',
  'email_change_commit',
]);

export interface ProfileBffOptions {
  identityBaseUrl?: string;
  trustedWebOrigins?: string[];
  internalServiceKey?: string;
  tls?: IdentityClientTlsCredentials;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function profileErrorResponse(
  code: ProfileErrorCode,
  message: string,
  status: number,
  options: { field?: string; retryAfterSeconds?: number; extraHeaders?: Record<string, string> } = {}
): Response {
  const payload: ProfileErrorResponse = ProfileErrorResponseSchema.parse({
    success: false,
    error: {
      code,
      message,
      ...(options.field ? { field: options.field } : {}),
      ...(options.retryAfterSeconds !== undefined ? { retryAfterSeconds: options.retryAfterSeconds } : {}),
    },
    timestamp: new Date().toISOString(),
  });
  return new Response(JSON.stringify(payload), {
    status,
    headers: buildBffSecurityHeaders(options.extraHeaders),
  });
}

function mapUpstreamProfileError(status: number, rawPayload: unknown, retryAfterHeader: string | null): Response {
  const obj =
    rawPayload !== null && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : null;

  if (status === 409) {
    const directConflict = ProfileConflictErrorResponseSchema.safeParse(rawPayload);
    if (directConflict.success) {
      return new Response(JSON.stringify(directConflict.data), {
        status: 409,
        headers: buildBffSecurityHeaders(),
      });
    }
    const candidateProfile = obj?.latestProfile ?? (obj?.error as Record<string, unknown> | undefined)?.latestProfile;
    if (candidateProfile) {
      const synthesized: ProfileConflictErrorResponse | null = (() => {
        const msg =
          typeof obj?.message === 'string'
            ? obj.message
            : typeof (obj?.error as Record<string, unknown> | undefined)?.message === 'string'
              ? String((obj?.error as Record<string, unknown>).message)
              : 'Hồ sơ đã được cập nhật từ phiên khác. Vui lòng xem lại dữ liệu mới nhất.';
        const parsed = ProfileConflictErrorResponseSchema.safeParse({
          success: false,
          error: {
            code: ProfileErrorCode.PROFILE_CONFLICT,
            message: msg,
            latestProfile: candidateProfile,
          },
          timestamp: new Date().toISOString(),
        });
        return parsed.success ? parsed.data : null;
      })();
      if (synthesized) {
        return new Response(JSON.stringify(synthesized), {
          status: 409,
          headers: buildBffSecurityHeaders(),
        });
      }
    }
  }

  const errObj =
    obj?.error !== null && typeof obj?.error === 'object' && !Array.isArray(obj?.error)
      ? (obj.error as Record<string, unknown>)
      : obj;

  const rawCode = errObj?.code ?? obj?.code;
  const parsedCode = ProfileErrorCodeSchema.safeParse(rawCode);
  const fallbackCode =
    status >= 500
      ? ProfileErrorCode.SERVICE_UNAVAILABLE
      : status === 401
        ? ProfileErrorCode.UNAUTHENTICATED
        : status === 403
          ? ProfileErrorCode.FORBIDDEN
          : ProfileErrorCode.BAD_REQUEST;

  const code = parsedCode.success ? parsedCode.data : fallbackCode;
  const message =
    typeof errObj?.message === 'string' && errObj.message.length > 0
      ? errObj.message
      : 'Yêu cầu hồ sơ không thành công.';
  const field = typeof errObj?.field === 'string' && errObj.field.length > 0 ? errObj.field : undefined;

  const parsedRetryHeader = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
  const retryFromBody = typeof errObj?.retryAfterSeconds === 'number' ? errObj.retryAfterSeconds : NaN;
  const retryAfterSeconds = Number.isInteger(retryFromBody) && retryFromBody > 0
    ? retryFromBody
    : Number.isInteger(parsedRetryHeader) && parsedRetryHeader > 0
      ? parsedRetryHeader
      : undefined;

  const extraHeaders = retryAfterHeader ? { 'Retry-After': retryAfterHeader } : undefined;
  return profileErrorResponse(code, message, status, {
    field,
    retryAfterSeconds,
    extraHeaders,
  });
}

export function createProfileBffHandler(options: ProfileBffOptions = {}) {
  return async function handleProfileBff(request: Request, endpointKey: ProfileBffEndpointKey): Promise<Response> {
    const spec = PROFILE_ENDPOINT_SPECS[endpointKey];
    if (request.method.toUpperCase() !== spec.method) {
      return profileErrorResponse(ProfileErrorCode.BAD_REQUEST, 'Method not allowed on this profile endpoint.', 405);
    }

    const reqUrl = new URL(request.url);
    if (Array.from(reqUrl.searchParams.keys()).length > 0) {
      return profileErrorResponse(ProfileErrorCode.BAD_REQUEST, 'Query parameters are not permitted.', 400);
    }

    const forwarding = resolveAuthBffClientForwarding(request, {
      internalServiceKey: options.internalServiceKey,
      identityBaseUrl: options.identityBaseUrl,
    });
    if (!forwarding.ok) {
      return profileErrorResponse(
        ProfileErrorCode.SERVICE_UNAVAILABLE,
        'Dịch vụ xác thực biên hoặc định danh hiện chưa khả dụng.',
        503
      );
    }

    const envCfg = loadCustomerWebEnvConfig(process.env, {
      identityBaseUrl: options.identityBaseUrl,
      trustedWebOrigins: options.trustedWebOrigins,
      timeoutMs: options.timeoutMs,
    });

    if (!envCfg.identityBaseUrl) {
      return profileErrorResponse(ProfileErrorCode.SERVICE_UNAVAILABLE, 'Identity service endpoint is not configured.', 503);
    }

    let verifiedOrigin = '';
    let forwardBody: string | undefined;

    if (spec.method === 'POST' || spec.method === 'PATCH') {
      const trustedOrigins = resolveTrustedOriginsForRequest(request, envCfg.trustedWebOrigins);
      const csrf = checkWebCsrf(request, trustedOrigins, { requireJsonContentType: true });
      if (!csrf.ok) {
        return profileErrorResponse(ProfileErrorCode.FORBIDDEN, 'Origin or content type rejected.', 403);
      }
      verifiedOrigin = csrf.verifiedOrigin;

      const readRes = await readBoundedUtf8Body(request, envCfg.a04MaxMutationBodyBytes);
      if (!readRes.ok) {
        return readRes.tooLarge
          ? profileErrorResponse(
              ProfileErrorCode.PAYLOAD_TOO_LARGE,
              `Request body exceeds ${envCfg.a04MaxMutationBodyBytes} bytes limit.`,
              413
            )
          : profileErrorResponse(ProfileErrorCode.BAD_REQUEST, 'Unable to read request body.', 400);
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(readRes.text);
      } catch {
        return profileErrorResponse(ProfileErrorCode.BAD_REQUEST, 'Malformed JSON request body.', 400);
      }

      if (spec.requestSchema) {
        const validated = spec.requestSchema.safeParse(parsedJson);
        if (!validated.success) {
          const firstPath = validated.error.issues[0]?.path[0];
          if (endpointKey === 'profile_patch' && firstPath === 'name') {
            return profileErrorResponse(ProfileErrorCode.PROFILE_NAME_INVALID, 'Họ và tên không hợp lệ.', 400, {
              field: 'name',
            });
          }
          if (endpointKey === 'profile_patch' && firstPath === 'phoneNumber') {
            return profileErrorResponse(
              ProfileErrorCode.PROFILE_PHONE_INVALID,
              'Số điện thoại không đúng định dạng Việt Nam.',
              400,
              { field: 'phoneNumber' }
            );
          }
          return profileErrorResponse(
            ProfileErrorCode.BAD_REQUEST,
            'Dữ liệu gửi lên không đúng cấu trúc yêu cầu.',
            400,
            typeof firstPath === 'string' ? { field: firstPath } : undefined
          );
        }
        forwardBody = JSON.stringify(validated.data);
      }
    }

    if (EMAIL_CHANGE_BFF_ENDPOINTS.has(endpointKey) && !envCfg.emailChangeV2Enabled) {
      return profileErrorResponse(
        ProfileErrorCode.SERVICE_UNAVAILABLE,
        'Tính năng đổi địa chỉ email hiện tạm khóa do dịch vụ gửi thông báo xác thực chưa hoàn tất nâng cấp.',
        503
      );
    }

    const forwardHeaders = new Headers();
    const cookie = request.headers.get('cookie');
    if (cookie) {
      forwardHeaders.set('cookie', cookie);
    }
    const userAgent = request.headers.get('user-agent');
    if (userAgent) {
      forwardHeaders.set('user-agent', userAgent);
    }
    if (forwarding.internalServiceKey && forwarding.internalServiceKey.length > 0) {
      forwardHeaders.set('x-internal-service-key', forwarding.internalServiceKey);
      forwardHeaders.set('x-service-principal', 'web-bff');
      if (forwarding.clientIp) {
        forwardHeaders.set('x-original-client-ip', forwarding.clientIp);
      }
    } else if (forwarding.mode === 'direct_non_edge' && forwarding.clientIp) {
      forwardHeaders.set('x-forwarded-for', forwarding.clientIp);
    } else {
      const xff = request.headers.get('x-forwarded-for');
      if (xff) {
        forwardHeaders.set('x-forwarded-for', xff);
      }
    }
    if (spec.method === 'POST' || spec.method === 'PATCH') {
      forwardHeaders.set('origin', verifiedOrigin);
      forwardHeaders.set('content-type', 'application/json');
    }

    let transportFetch: typeof fetch;
    try {
      transportFetch = resolveIdentityTransportFetch({
        identityBaseUrl: envCfg.identityBaseUrl,
        fetchImpl: options.fetchImpl,
        tls: options.tls,
      });
    } catch {
      return profileErrorResponse(
        ProfileErrorCode.SERVICE_UNAVAILABLE,
        'Cấu hình kết nối mTLS tới dịch vụ định danh không hợp lệ.',
        503
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), envCfg.identityTimeoutMs);

    let upstreamRes: Response;
    try {
      upstreamRes = await transportFetch(`${envCfg.identityBaseUrl}${spec.identityPath}`, {
        method: spec.method,
        headers: forwardHeaders,
        body: forwardBody,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
      });
    } catch {
      return profileErrorResponse(ProfileErrorCode.SERVICE_UNAVAILABLE, 'Không thể kết nối dịch vụ định danh.', 503);
    } finally {
      clearTimeout(timer);
    }

    let rawJson: unknown = null;
    try {
      rawJson = await upstreamRes.json();
    } catch {
      rawJson = null;
    }

    if (!upstreamRes.ok) {
      return mapUpstreamProfileError(upstreamRes.status, rawJson, upstreamRes.headers.get('retry-after'));
    }

    const validatedResponse = spec.responseSchema.safeParse(rawJson);
    if (!validatedResponse.success) {
      return profileErrorResponse(
        ProfileErrorCode.SERVICE_UNAVAILABLE,
        'Phản hồi từ dịch vụ định danh không hợp lệ.',
        503
      );
    }

    const headers = buildBffSecurityHeaders();
    if (typeof upstreamRes.headers.getSetCookie === 'function') {
      for (const setCookie of upstreamRes.headers.getSetCookie()) {
        headers.append('Set-Cookie', setCookie);
      }
    }

    return new Response(JSON.stringify(validatedResponse.data), {
      status: 200,
      headers,
    });
  };
}

const defaultProfileBffHandler = createProfileBffHandler();

export function handleProfileBffRequest(request: Request, endpointKey: ProfileBffEndpointKey): Promise<Response> {
  return defaultProfileBffHandler(request, endpointKey);
}
