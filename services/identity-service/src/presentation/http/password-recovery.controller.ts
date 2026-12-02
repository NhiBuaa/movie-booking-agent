import crypto from 'node:crypto';
import type { IdentityRouteContext } from '../../server.ts';
import type { IdentityRecoveryConfig } from '../../recovery-config.ts';
import type { RequestPasswordRecoveryUseCase } from '../../application/request-password-recovery.usecase.ts';
import { authenticateRecoveryGatewayRequest } from './internal-auth.guard.ts';

function jsonResp(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function readRequestId(ctx: IdentityRouteContext): string {
  const hdr = ctx.request.headers.get('x-request-id')?.trim();
  return hdr && /^[A-Za-z0-9_-]{8,64}$/.test(hdr) ? hdr : crypto.randomUUID();
}

async function parseJsonBuffer(ctx: IdentityRouteContext): Promise<unknown | null> {
  try {
    return JSON.parse(ctx.bodyBuffer.toString('utf8'));
  } catch {
    return null;
  }
}

export interface PasswordRecoveryControllerDeps {
  recoveryConfig: IdentityRecoveryConfig;
  requestUseCase: RequestPasswordRecoveryUseCase;
  verifyOtpUseCase?: {
    execute(params: {
      rawBody: unknown;
      clientIp: string;
      requestId: string;
      actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
    }): Promise<{
      ok: boolean;
      status: number;
      body: unknown;
      retryAfterSeconds?: number;
    }>;
  };
  confirmUseCase?: {
    execute(params: {
      rawBody: unknown;
      clientIp: string;
      requestId: string;
      actorSource: 'CUSTOMER_WEB' | 'CUSTOMER_MOBILE';
      cookieHeader: string | null;
      authorizationHeader: string | null;
    }): Promise<{
      ok: boolean;
      status: number;
      body: unknown;
      retryAfterSeconds?: number;
    }>;
  };
}

export function createPasswordRecoveryControllers(deps: PasswordRecoveryControllerDeps) {
  const handleIntake =
    (kind: 'REQUEST' | 'RESEND') =>
    async (ctx: IdentityRouteContext): Promise<Response> => {
      const startedAt = performance.now();
      const guard = authenticateRecoveryGatewayRequest(ctx.rawReq, deps.recoveryConfig);
      if (!guard.ok) {
        ctx.logStep(`pwd_${kind.toLowerCase()}_auth`, performance.now() - startedAt, guard.code, 'rejected');
        return jsonResp({ success: false, code: guard.code, message: guard.message }, guard.httpStatus);
      }

      const rawBody = await parseJsonBuffer(ctx);
      if (rawBody === null) {
        return jsonResp(
          {
            success: false,
            code: 'INVALID_EMAIL_FORMAT',
            message: 'Dữ liệu yêu cầu không đúng định dạng JSON.',
          },
          400
        );
      }

      const requestId = readRequestId(ctx);
      const res = await deps.requestUseCase.execute({
        kind,
        rawBody,
        clientIp: guard.originalClientIp,
        requestId,
        actorSource: guard.actorSource,
      });

      if (res.ok) {
        ctx.logStep(`pwd_${kind.toLowerCase()}`, performance.now() - startedAt, 'ACCEPTED', 'ok');
        return jsonResp(res.body, 200);
      }

      ctx.logStep(`pwd_${kind.toLowerCase()}`, performance.now() - startedAt, res.code, res.status >= 500 ? 'error' : 'rejected');
      return jsonResp(
        { success: false, code: res.code, message: res.message },
        res.status,
        res.retryAfterSeconds !== undefined ? { 'Retry-After': String(res.retryAfterSeconds) } : undefined
      );
    };

  const verifyOtp = async (ctx: IdentityRouteContext): Promise<Response> => {
    const startedAt = performance.now();
    const guard = authenticateRecoveryGatewayRequest(ctx.rawReq, deps.recoveryConfig);
    if (!guard.ok) {
      ctx.logStep('pwd_verify_auth', performance.now() - startedAt, guard.code, 'rejected');
      return jsonResp({ success: false, code: guard.code, message: guard.message }, guard.httpStatus);
    }
    if (!deps.verifyOtpUseCase) {
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Hệ thống đang bận.' },
        503
      );
    }

    const rawBody = await parseJsonBuffer(ctx);
    if (rawBody === null) {
      return jsonResp(
        {
          success: false,
          code: 'INVALID_OTP_FORMAT',
          message: 'Dữ liệu xác thực không đúng định dạng JSON.',
        },
        400
      );
    }

    const result = await deps.verifyOtpUseCase.execute({
      rawBody,
      clientIp: guard.originalClientIp,
      requestId: readRequestId(ctx),
      actorSource: guard.actorSource,
    });
    ctx.logStep(
      'pwd_verify_otp',
      performance.now() - startedAt,
      result.ok ? 'OTP_VERIFIED' : ((result.body as { code?: string })?.code ?? 'REJECTED'),
      result.ok ? 'ok' : result.status >= 500 ? 'error' : 'rejected'
    );
    return jsonResp(
      result.body,
      result.status,
      result.retryAfterSeconds !== undefined ? { 'Retry-After': String(result.retryAfterSeconds) } : undefined
    );
  };

  const confirm = async (ctx: IdentityRouteContext): Promise<Response> => {
    const startedAt = performance.now();
    const guard = authenticateRecoveryGatewayRequest(ctx.rawReq, deps.recoveryConfig);
    if (!guard.ok) {
      ctx.logStep('pwd_confirm_auth', performance.now() - startedAt, guard.code, 'rejected');
      return jsonResp({ success: false, code: guard.code, message: guard.message }, guard.httpStatus);
    }
    if (!deps.confirmUseCase) {
      return jsonResp(
        { success: false, code: 'SERVICE_UNAVAILABLE', message: 'Hệ thống đang bận.' },
        503
      );
    }

    const rawBody = await parseJsonBuffer(ctx);
    if (rawBody === null) {
      return jsonResp(
        {
          success: false,
          code: 'INVALID_OR_EXPIRED_RESET_GRANT',
          message: 'Dữ liệu xác nhận mật khẩu không đúng định dạng JSON.',
        },
        400
      );
    }

    const result = await deps.confirmUseCase.execute({
      rawBody,
      clientIp: guard.originalClientIp,
      requestId: readRequestId(ctx),
      actorSource: guard.actorSource,
      cookieHeader: ctx.request.headers.get('cookie'),
      authorizationHeader: ctx.request.headers.get('authorization'),
    });
    ctx.logStep(
      'pwd_confirm',
      performance.now() - startedAt,
      result.ok ? 'PASSWORD_RESET_COMPLETED' : ((result.body as { code?: string })?.code ?? 'REJECTED'),
      result.ok ? 'ok' : result.status >= 500 ? 'error' : 'rejected'
    );
    return jsonResp(
      result.body,
      result.status,
      result.retryAfterSeconds !== undefined ? { 'Retry-After': String(result.retryAfterSeconds) } : undefined
    );
  };

  return {
    request: handleIntake('REQUEST'),
    resend: handleIntake('RESEND'),
    verifyOtp,
    confirm,
  };
}
