import {
  CustomerRegisterRequestSchema,
  CustomerRegistrationErrorCode,
  PUBLIC_RECOVERY_ERROR_MESSAGES,
  RegisterResponseSchema,
  resolveRegistrationBffErrorResponse,
} from '@platform/contracts';
import {
  AUTH_BODY_CAP_BYTES,
  buildSecurityHeaders,
  checkWebCsrf,
  DEFAULT_IDENTITY_TIMEOUT_MS,
  resolveIdentityBaseUrl,
  resolveTrustedOrigins,
} from './identity-client.ts';
import {
  resolveIdentityTransportFetch,
  type IdentityClientTlsCredentials,
} from './identity-mtls-fetch.ts';
import { resolveAuthBffClientForwarding } from './recovery-bff-guard.ts';

export interface RegisterBffOptions {
  identityBaseUrl?: string;
  trustedWebOrigins?: string[];
  internalServiceKey?: string;
  fetchImpl?: typeof fetch;
  tls?: IdentityClientTlsCredentials;
  timeoutMs?: number;
  logger?: (structuredLine: string) => void;
}

function buildErrorResponse(
  status: number,
  code: string,
  message: string,
  options: { fieldErrors?: Record<string, string>; retryAfter?: string } = {}
): Response {
  const payload: {
    success: false;
    code: string;
    message: string;
    fieldErrors?: Record<string, string>;
  } = {
    success: false,
    code,
    message,
  };
  if (options.fieldErrors && Object.keys(options.fieldErrors).length > 0) {
    payload.fieldErrors = options.fieldErrors;
  }

  const headers = buildSecurityHeaders(
    options.retryAfter ? { 'Retry-After': options.retryAfter } : undefined
  );
  return new Response(JSON.stringify(payload), { status, headers });
}

function emitSafeBffErrorLog(
  logger: (line: string) => void,
  fields: {
    step: string;
    durationMs: number;
    clientStatus: number;
    upstreamStatus?: number;
    code: string;
    upstreamCode?: string;
  }
) {
  logger(
    JSON.stringify({
      ts: new Date().toISOString(),
      component: 'register-bff',
      ...fields,
    })
  );
}

/**
 * Web BFF route handler for POST /api/auth/register (A-01 Customer Registration).
 * Enforces CSRF/origin boundaries, 16 KiB body cap, wire Zod validation,
 * internal service key + single-value IP forwarding, error classification (ADR/contract),
 * and strict zero Set-Cookie forwarding on both new and duplicate registrations.
 */
export function createRegisterBffHandler(options: RegisterBffOptions = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS;
  const logger = options.logger ?? ((line: string) => console.error(line));

  return async function handleRegisterBff(request: Request): Promise<Response> {
    const startedAt = Date.now();

    const forwarding = resolveAuthBffClientForwarding(request, {
      internalServiceKey: options.internalServiceKey,
      identityBaseUrl: options.identityBaseUrl,
    });
    if (!forwarding.ok) {
      emitSafeBffErrorLog(logger, {
        step: 'edge_proof_rejected',
        durationMs: Date.now() - startedAt,
        clientStatus: 503,
        code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
      });
      return buildErrorResponse(
        503,
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        PUBLIC_RECOVERY_ERROR_MESSAGES.SERVICE_UNAVAILABLE
      );
    }

    if (request.method.toUpperCase() !== 'POST') {
      return buildErrorResponse(
        405,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Phương thức HTTP không được hỗ trợ.'
      );
    }

    const requestUrl = new URL(request.url);
    if (Array.from(requestUrl.searchParams.keys()).length > 0) {
      return buildErrorResponse(
        400,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Không chấp nhận tham số truy vấn trên điểm cuối đăng ký.'
      );
    }

    const trustedOrigins = resolveTrustedOrigins(request, options.trustedWebOrigins);
    const csrf = checkWebCsrf(request, trustedOrigins);
    if (!csrf.ok) {
      return buildErrorResponse(
        403,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Yêu cầu không hợp lệ do nguồn truy cập hoặc kiểu dữ liệu không được phép.'
      );
    }

    const identityBaseUrl = resolveIdentityBaseUrl(options.identityBaseUrl);
    if (!identityBaseUrl) {
      emitSafeBffErrorLog(logger, {
        step: 'config_missing',
        durationMs: Date.now() - startedAt,
        clientStatus: 503,
        code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
      });
      return buildErrorResponse(
        503,
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Dịch vụ đăng ký hiện tạm thời không khả dụng. Vui lòng thử lại sau ít phút.'
      );
    }

    const declaredLength = Number.parseInt(request.headers.get('content-length') ?? '0', 10);
    if (Number.isFinite(declaredLength) && declaredLength > AUTH_BODY_CAP_BYTES) {
      return buildErrorResponse(
        413,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Dữ liệu gửi lên vượt quá giới hạn an toàn (16 KiB).'
      );
    }

    const rawBytes = new Uint8Array(await request.arrayBuffer());
    if (rawBytes.byteLength > AUTH_BODY_CAP_BYTES) {
      return buildErrorResponse(
        413,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Dữ liệu gửi lên vượt quá giới hạn an toàn (16 KiB).'
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return buildErrorResponse(
        400,
        CustomerRegistrationErrorCode.VALIDATION_ERROR,
        'Dữ liệu JSON không hợp lệ.'
      );
    }

    const validated = CustomerRegisterRequestSchema.safeParse(parsedJson);
    if (!validated.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of validated.error.issues) {
        const key = typeof issue.path[0] === 'string' ? issue.path[0] : '_form';
        if (!(key in fieldErrors)) {
          fieldErrors[key] = issue.message;
        }
      }
      const firstIssue = validated.error.issues[0]?.message ?? 'Thông tin đăng ký chưa hợp lệ.';
      return buildErrorResponse(400, CustomerRegistrationErrorCode.VALIDATION_ERROR, firstIssue, {
        fieldErrors,
      });
    }

    const forwardPayload = {
      fullName: validated.data.fullName,
      email: validated.data.email,
      password: validated.data.password,
      ...(validated.data.phone !== undefined ? { phone: validated.data.phone } : {}),
    };

    const forwardHeaders = new Headers();
    forwardHeaders.set('content-type', 'application/json');
    forwardHeaders.set('origin', csrf.verifiedOrigin);

    const userAgent = request.headers.get('user-agent');
    if (userAgent) {
      forwardHeaders.set('user-agent', userAgent);
    }

    if (forwarding.internalServiceKey && forwarding.internalServiceKey.length > 0) {
      forwardHeaders.set('x-internal-service-key', forwarding.internalServiceKey);
      forwardHeaders.set('x-service-principal', 'web-bff');
    }

    if (forwarding.clientIp) {
      forwardHeaders.set('x-original-client-ip', forwarding.clientIp);
    }

    if (process.env.NODE_ENV === 'test') {
      const testIp = request.headers.get('x-test-client-ip');
      if (testIp) {
        forwardHeaders.set('x-test-client-ip', testIp);
      }
    }

    let transportFetch: typeof fetch;
    try {
      transportFetch = resolveIdentityTransportFetch({
        identityBaseUrl,
        fetchImpl: options.fetchImpl,
        tls: options.tls,
      });
    } catch {
      emitSafeBffErrorLog(logger, {
        step: 'mtls_transport_invalid',
        durationMs: Date.now() - startedAt,
        clientStatus: 503,
        code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
      });
      return buildErrorResponse(
        503,
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Dịch vụ đăng ký hiện tạm thời không khả dụng. Vui lòng thử lại sau ít phút.'
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let upstreamRes: Response;
    try {
      upstreamRes = await transportFetch(`${identityBaseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: forwardHeaders,
        body: JSON.stringify(forwardPayload),
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'manual',
      });
    } catch {
      emitSafeBffErrorLog(logger, {
        step: 'upstream_unreachable',
        durationMs: Date.now() - startedAt,
        clientStatus: 503,
        code: CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
      });
      return buildErrorResponse(
        503,
        CustomerRegistrationErrorCode.SERVICE_UNAVAILABLE,
        'Dịch vụ đăng ký hiện tạm thời không khả dụng. Vui lòng thử lại sau ít phút.'
      );
    } finally {
      clearTimeout(timer);
    }

    let upstreamJson: unknown = null;
    try {
      upstreamJson = await upstreamRes.json();
    } catch {
      upstreamJson = null;
    }

    if (!upstreamRes.ok) {
      const dispatch = resolveRegistrationBffErrorResponse(upstreamRes.status, upstreamJson, {
        retryAfter: upstreamRes.headers.get('retry-after') ?? undefined,
      });

      if (dispatch.internalLoggedAsError) {
        const rawCode =
          upstreamJson !== null &&
          typeof upstreamJson === 'object' &&
          'code' in upstreamJson &&
          typeof (upstreamJson as { code?: unknown }).code === 'string'
            ? (upstreamJson as { code: string }).code
            : 'MALFORMED_OR_UNKNOWN';

        emitSafeBffErrorLog(logger, {
          step: 'upstream_rejected',
          durationMs: Date.now() - startedAt,
          clientStatus: dispatch.clientStatus,
          upstreamStatus: upstreamRes.status,
          code: dispatch.clientPayload.code,
          upstreamCode: rawCode,
        });
      }

      return buildErrorResponse(
        dispatch.clientStatus,
        dispatch.clientPayload.code,
        dispatch.clientPayload.message,
        {
          fieldErrors: dispatch.clientPayload.fieldErrors,
          retryAfter: dispatch.retryAfterHeader,
        }
      );
    }

    const parsedSuccess = RegisterResponseSchema.safeParse(upstreamJson);
    if (!parsedSuccess.success) {
      emitSafeBffErrorLog(logger, {
        step: 'upstream_malformed_success',
        durationMs: Date.now() - startedAt,
        clientStatus: 500,
        upstreamStatus: upstreamRes.status,
        code: CustomerRegistrationErrorCode.INTERNAL_ERROR,
      });
      return buildErrorResponse(
        500,
        CustomerRegistrationErrorCode.INTERNAL_ERROR,
        'Hệ thống đang bận hoặc gặp sự cố xử lý, vui lòng thử lại sau ít phút.'
      );
    }

    // Security boundary (FR-011 / Method A): never forward any Set-Cookie header on registration
    return new Response(JSON.stringify(parsedSuccess.data), {
      status: 200,
      headers: buildSecurityHeaders(),
    });
  };
}

const defaultRegisterBffHandler = createRegisterBffHandler();

export function handleRegisterBffRequest(request: Request): Promise<Response> {
  return defaultRegisterBffHandler(request);
}
