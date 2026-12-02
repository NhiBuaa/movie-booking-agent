import { Resend } from 'resend';
import { resendErrorNames } from '../error-codes.ts';
import { isResendWebhookEventType, type ResendWebhookEventType } from '../webhook-status.ts';

const PROVIDER_MESSAGE_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const PROVIDER_EVENT_ID = /^msg_[A-Za-z0-9_-]{1,128}$/;
const PROVIDER_EVENT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const DISPATCH_INTENT_TAG = 'cinora_dispatch_intent';

export interface SendVerificationEmailInput {
  toEmail: string;
  otp: string;
  expiresAt: string;
  idempotencyKey: string;
  dispatchIntentId?: string;
  signal?: AbortSignal;
}

export type SendVerificationEmailResult =
  | {
      ok: true;
      providerMessageId: string;
    }
  | {
      ok: false;
      retryable: boolean;
      outcomeUnknown?: boolean;
      statusCode?: number;
      errorCode: string;
    };

export interface VerifiedResendWebhookEvent {
  eventId: string;
  type: ResendWebhookEventType;
  createdAt: string;
  emailId: string;
  dispatchIntentId?: string;
}

export interface EmailProvider {
  isConfigured(): boolean;
  sendVerificationOtp(input: SendVerificationEmailInput): Promise<SendVerificationEmailResult>;
  verifyWebhook(input: {
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
  }): VerifiedResendWebhookEvent | null;
}

export function renderVerificationEmailContent(otp: string, expiresAtIso: string): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = 'Mã xác minh email tài khoản Cinora Cinema (hiệu lực 15 phút)';
  const safeOtp = otp.replace(/[^\d]/g, '');

  const text = [
    'Cinora Cinema - Xác minh địa chỉ email tài khoản hội viên',
    '',
    `Mã OTP 6 chữ số của bạn là: ${safeOtp}`,
    'Mã có hiệu lực trong 15 phút kể từ khi phát hành (hết hạn lúc ' + expiresAtIso + ').',
    '',
    'Hãy nhập mã OTP này trên trang Xác minh email của Cinora. Hệ thống không dùng liên kết xác minh qua URL.',
    'Tuyệt đối không chia sẻ mã OTP này với bất kỳ ai (kể cả nhân viên tổng đài).',
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="vi">
<body style="margin:0;padding:24px;background-color:#000000;color:#ffffff;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;margin:0 auto;background-color:#181818;border:1px solid #303030;">
    <tr>
      <td style="padding:24px 28px;border-bottom:2px solid #DA291C;">
        <div style="font-size:12px;letter-spacing:2px;color:#DA291C;font-weight:700;">CINORA CINEMA</div>
        <h1 style="margin:8px 0 0;font-size:20px;line-height:1.3;color:#ffffff;">Xác minh địa chỉ email</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;">
        <p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#d4d4d4;">
          Sử dụng mã OTP 6 chữ số dùng một lần dưới đây để xác minh địa chỉ email tài khoản của bạn. Mã có hiệu lực trong <strong>15 phút</strong>.
        </p>
        <div style="margin:20px 0;padding:18px;background-color:#000000;border:1px solid #303030;text-align:center;">
          <span style="font-family:monospace;font-size:32px;letter-spacing:10px;font-weight:700;color:#ffffff;">${safeOtp}</span>
        </div>
        <p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:#a3a3a3;">
          Nhập trực tiếp 6 chữ số trên tại màn hình Xác minh email (hết hạn lúc ${expiresAtIso}).
        </p>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#a3a3a3;">
          Vì an toàn tài khoản, tuyệt đối không chia sẻ mã này cho bất kỳ ai. Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();

  return { subject, html, text };
}

function readHeaderString(
  headers: Record<string, string | string[] | undefined>,
  keys: string[]
): string | null {
  for (const candidateKey of keys) {
    const lower = candidateKey.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== lower || v === undefined) continue;
      const val = Array.isArray(v) ? v[0] : v;
      if (val && val.trim().length > 0) return val.trim();
    }
  }
  return null;
}

export interface CreateResendEmailProviderOptions {
  apiKey: string;
  fromEmail: string;
  webhookSecret: string;
  baseUrl?: string;
}

export function createResendEmailProvider(options: CreateResendEmailProviderOptions): EmailProvider {
  const { apiKey, fromEmail, webhookSecret, baseUrl } = options;
  // The SDK's debug mode logs the original API response, including fields outside our control.
  if (process.env.RESEND_DEBUG === 'true') {
    throw new Error('RESEND_DEBUG must be disabled for notification email delivery.');
  }
  const resend = new Resend(apiKey || 're_unconfigured_placeholder', { baseUrl: baseUrl ?? 'https://api.resend.com' });

  return {
    isConfigured() {
      return apiKey.length > 0 && fromEmail.length > 0;
    },

    async sendVerificationOtp(input): Promise<SendVerificationEmailResult> {
      if (!apiKey || !fromEmail) {
        return {
          ok: false,
          retryable: true,
          statusCode: 503,
          errorCode: 'RESEND_NOT_CONFIGURED',
        };
      }

      if (input.signal?.aborted) {
        return {
          ok: false,
          retryable: true,
          errorCode: 'RESEND_ABORTED_OR_TIMEOUT',
        };
      }

      const { subject, html, text } = renderVerificationEmailContent(input.otp, input.expiresAt);

      try {
        const requestOptions = {
          idempotencyKey: input.idempotencyKey,
          redirect: 'error' as const,
          ...(input.signal ? { signal: input.signal } : {}),
        };
        // Resend SDK v6 forwards fetch options and returns an error object after aborting.
        const { data, error } = await resend.emails.send(
          {
            from: fromEmail,
            to: [input.toEmail],
            subject,
            html,
            text,
            ...(input.dispatchIntentId
              ? { tags: [{ name: DISPATCH_INTENT_TAG, value: input.dispatchIntentId }] }
              : {}),
          },
          requestOptions as Parameters<typeof resend.emails.send>[1]
        );

        if (input.signal?.aborted) {
          return {
            ok: false,
            retryable: true,
            outcomeUnknown: true,
            errorCode: 'RESEND_ABORTED_OR_TIMEOUT',
          };
        }

        if (error) {
          const status = error.statusCode;
          const statusCode = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
            ? status
            : undefined;
          const knownName = typeof error.name === 'string' && resendErrorNames.has(error.name)
            ? error.name
            : undefined;
          const isIdempotencyConflict = knownName === 'invalid_idempotent_request' || knownName === 'invalid_idempotency_key';
          const rateLimited = statusCode === 429 || knownName === 'rate_limit_exceeded';
          const outcomeUnknown = !isIdempotencyConflict && !rateLimited && (
            statusCode === undefined ||
            statusCode >= 500 ||
            statusCode === 409 ||
            knownName === 'application_error' ||
            knownName === 'internal_server_error' ||
            knownName === 'concurrent_idempotent_requests'
          );

          return {
            ok: false,
            retryable: !isIdempotencyConflict && (rateLimited || outcomeUnknown),
            outcomeUnknown,
            ...(statusCode !== undefined ? { statusCode } : {}),
            errorCode: knownName ? `RESEND_${knownName.toUpperCase()}` : 'RESEND_UNKNOWN_ERROR',
          };
        }

        if (typeof data?.id !== 'string' || !PROVIDER_MESSAGE_ID.test(data.id)) {
          return {
            ok: false,
            retryable: true,
            outcomeUnknown: true,
            errorCode: 'RESEND_MISSING_MESSAGE_ID',
          };
        }

        return {
          ok: true,
          providerMessageId: data.id.toLowerCase(),
        };
      } catch {
        if (input.signal?.aborted) {
          return {
            ok: false,
            retryable: true,
            outcomeUnknown: true,
            errorCode: 'RESEND_ABORTED_OR_TIMEOUT',
          };
        }
        return {
          ok: false,
          retryable: true,
          outcomeUnknown: true,
          errorCode: 'RESEND_TRANSPORT_ERROR',
        };
      }
    },

    verifyWebhook(input): VerifiedResendWebhookEvent | null {
      if (!webhookSecret) {
        throw new Error('RESEND_WEBHOOK_SECRET is not configured.');
      }
      const id = readHeaderString(input.headers, ['svix-id', 'webhook-id']);
      const timestamp = readHeaderString(input.headers, ['svix-timestamp', 'webhook-timestamp']);
      const signature = readHeaderString(input.headers, ['svix-signature', 'webhook-signature']);

      if (!id || !timestamp || !signature) {
        throw new Error('Missing webhook signature headers.');
      }

      const verified = resend.webhooks.verify({
        payload: input.rawBody,
        headers: { id, timestamp, signature },
        webhookSecret,
      }) as {
        type?: unknown;
        created_at?: unknown;
        data?: { email_id?: unknown; tags?: Record<string, unknown> | { name: string; value: unknown }[] };
      };

      if (
        !isResendWebhookEventType(verified?.type) ||
        !PROVIDER_EVENT_ID.test(id) ||
        typeof verified.data?.email_id !== 'string' ||
        !PROVIDER_MESSAGE_ID.test(verified.data.email_id) ||
        typeof verified.created_at !== 'string' ||
        !PROVIDER_EVENT_TIMESTAMP.test(verified.created_at) ||
        !Number.isFinite(Date.parse(verified.created_at))
      ) {
        return null;
      }

      const tags = verified.data.tags;
      const dispatchIntentId = Array.isArray(tags)
        ? tags.find((tag) => tag?.name === DISPATCH_INTENT_TAG)?.value
        : tags?.[DISPATCH_INTENT_TAG];
      return {
        eventId: id,
        type: verified.type,
        createdAt: verified.created_at,
        emailId: verified.data.email_id.toLowerCase(),
        ...(typeof dispatchIntentId === 'string' && PROVIDER_MESSAGE_ID.test(dispatchIntentId)
          ? { dispatchIntentId: dispatchIntentId.toLowerCase() }
          : {}),
      };
    },
  };
}
