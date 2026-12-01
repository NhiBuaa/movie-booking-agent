import type { ClaimCheckSenderIdentity } from '@platform/contracts';
import type { RenderedOtpEmail } from './otp-email-template.ts';

export {
  renderPasswordResetOtpEmail,
  type PasswordResetOtpEmailInput,
  type RenderedOtpEmail,
} from './otp-email-template.ts';

export type ResendSendOutcome =
  | { kind: 'OK'; providerMessageId: string; idempotentReplayed: boolean }
  | { kind: 'CONCURRENT_CONFLICT'; retryable: true }
  | { kind: 'INVALID_IDEMPOTENT_REQUEST'; retryable: false }
  | { kind: 'RATE_LIMITED' }
  | { kind: 'TRANSIENT_ERROR'; statusCode: number; errorCode: string }
  | { kind: 'AMBIGUOUS_TIMEOUT'; errorCode: string };

export interface ResendMailerTransport {
  sendEmail(params: {
    idempotencyKey: string;
    intentRefTag: string;
    senderIdentity: ClaimCheckSenderIdentity;
    to: string;
    rendered: RenderedOtpEmail;
    timeoutMs?: number;
  }): Promise<ResendSendOutcome>;
}

export function createHttpResendMailer(options: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): ResendMailerTransport {
  const baseUrl = (options.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxConfiguredTimeoutMs = options.timeoutMs ?? 8000;

  return {
    async sendEmail(params) {
      const effectiveTimeoutMs = Math.max(
        1,
        Math.min(maxConfiguredTimeoutMs, params.timeoutMs ?? maxConfiguredTimeoutMs)
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      try {
        const response = await fetchImpl(`${baseUrl}/emails`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            'idempotency-key': params.idempotencyKey,
          },
          body: JSON.stringify({
            from: params.senderIdentity.from,
            ...(params.senderIdentity.replyTo ? { reply_to: params.senderIdentity.replyTo } : {}),
            to: [params.to],
            subject: params.rendered.subject,
            html: params.rendered.html,
            text: params.rendered.text,
            tags: [{ name: 'intent_ref', value: params.intentRefTag }],
          }),
        });

        if (response.status === 200 || response.status === 201) {
          const json = (await response.json().catch(() => ({}))) as { id?: string; data?: { id?: string } };
          const msgId = json.id ?? json.data?.id ?? '';
          if (!msgId) {
            return { kind: 'AMBIGUOUS_TIMEOUT', errorCode: 'RESEND_EMPTY_200_ID' };
          }
          return {
            kind: 'OK',
            providerMessageId: msgId,
            idempotentReplayed: response.headers.get('idempotent-replayed') === 'true',
          };
        }

        if (response.status === 409) {
          const json = (await response.json().catch(() => ({}))) as { name?: string };
          if (json.name === 'invalid_idempotent_request') {
            return { kind: 'INVALID_IDEMPOTENT_REQUEST', retryable: false };
          }
          return { kind: 'CONCURRENT_CONFLICT', retryable: true };
        }

        if (response.status === 429) {
          return { kind: 'RATE_LIMITED' };
        }

        const errJson = (await response.json().catch(() => ({}))) as { name?: string };
        const safeErrName =
          typeof errJson.name === 'string'
            ? errJson.name.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase().slice(0, 40)
            : '';

        return {
          kind: 'TRANSIENT_ERROR',
          statusCode: response.status,
          errorCode: safeErrName ? `RESEND_HTTP_${response.status}_${safeErrName}` : `RESEND_HTTP_${response.status}`,
        };
      } catch (err) {
        return {
          kind: 'AMBIGUOUS_TIMEOUT',
          errorCode: err instanceof Error && err.name === 'AbortError' ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK_ERROR',
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
