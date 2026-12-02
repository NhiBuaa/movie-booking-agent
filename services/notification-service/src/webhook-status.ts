const statusByEvent = {
  'email.sent': 'SENT',
  'email.delivered': 'DELIVERED',
  'email.bounced': 'BOUNCED',
  'email.complained': 'BOUNCED',
} as const;

export type ResendWebhookEventType = keyof typeof statusByEvent;

export function isResendWebhookEventType(value: unknown): value is ResendWebhookEventType {
  return typeof value === 'string' && Object.hasOwn(statusByEvent, value);
}

export function mapWebhookDispatchStatus(event: ResendWebhookEventType) {
  return statusByEvent[event];
}

export function webhookBounceErrorCode(event: ResendWebhookEventType) {
  if (event === 'email.bounced') return 'RESEND_EMAIL_BOUNCED';
  if (event === 'email.complained') return 'RESEND_EMAIL_COMPLAINED';
  return undefined;
}

export function nextWebhookDispatchStatus(current: string, event: ResendWebhookEventType) {
  const target = mapWebhookDispatchStatus(event);
  // During sending and retry delays, the worker reconciles receipts in order once it gets the ACK.
  if (current === 'PENDING') return target;
  if (current === 'SENT' && target !== 'SENT') return target;
  return undefined;
}
