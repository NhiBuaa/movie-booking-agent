import type { NotificationEnvConfig } from '../../config/env.ts';
import {
  verifySvixWebhookSignature,
  type WebhookReconciliationUseCase,
} from '../../application/webhook-reconciliation.usecase.ts';

export async function handleResendWebhookHttpRequest(params: {
  headers: Headers | Record<string, string | undefined>;
  rawBody: string;
  config: NotificationEnvConfig;
  reconcileUseCase: WebhookReconciliationUseCase;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const getHdr = (name: string): string | null => {
    if (params.headers instanceof Headers) {
      return params.headers.get(name);
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(params.headers)) {
      if (k.toLowerCase() === lower) return v ?? null;
    }
    return null;
  };

  const svixId = getHdr('svix-id');
  const svixTimestamp = getHdr('svix-timestamp');
  const svixSignature = getHdr('svix-signature');

  const sigOk = verifySvixWebhookSignature({
    svixId,
    svixTimestamp,
    svixSignature,
    rawBody: params.rawBody,
    webhookSecret: params.config.resendWebhookSecret,
  });

  if (!sigOk || !svixId) {
    return { status: 401, body: { success: false, code: 'INVALID_WEBHOOK_SIGNATURE' } };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(params.rawBody);
  } catch {
    return { status: 400, body: { success: false, code: 'MALFORMED_WEBHOOK_JSON' } };
  }

  try {
    const result = await params.reconcileUseCase.reconcile({
      svixId,
      rawPayload: parsedJson,
    });
    return { status: 200, body: { success: true, ...result } };
  } catch (err) {
    if (err instanceof Error && err.message === 'INVALID_WEBHOOK_PAYLOAD') {
      return { status: 400, body: { success: false, code: 'INVALID_WEBHOOK_PAYLOAD' } };
    }
    return { status: 503, body: { success: false, code: 'WEBHOOK_RECONCILIATION_UNAVAILABLE' } };
  }
}
