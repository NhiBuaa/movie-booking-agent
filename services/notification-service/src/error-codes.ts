export const resendErrorNames = new Set([
  'invalid_idempotency_key',
  'validation_error',
  'missing_api_key',
  'restricted_api_key',
  'invalid_api_key',
  'not_found',
  'method_not_allowed',
  'invalid_idempotent_request',
  'concurrent_idempotent_requests',
  'invalid_attachment',
  'invalid_from_address',
  'invalid_access',
  'invalid_parameter',
  'invalid_region',
  'missing_required_field',
  'monthly_quota_exceeded',
  'daily_quota_exceeded',
  'rate_limit_exceeded',
  'security_error',
  'application_error',
  'internal_server_error',
]);

export const claimCheckDenialCodes = new Set([
  'CLAIM_NOT_FOUND',
  'USER_LOCKED',
  'USER_PENDING_CLOSURE',
  'USER_DELETED',
  'ALREADY_VERIFIED',
  'EMAIL_VERSION_MISMATCH',
  'PAYLOAD_VERSION_MISMATCH',
  'CHALLENGE_CONSUMED',
  'CHALLENGE_VERIFIED',
  'CHALLENGE_REVOKED',
  'CHALLENGE_SUPERSEDED',
  'CHALLENGE_EXPIRED',
]);

const notificationErrorCodes = new Set([
  ...claimCheckDenialCodes,
  ...[...resendErrorNames].map((name) => 'RESEND_' + name.toUpperCase()),
  'CLAIM_CHECK_ABORTED',
  'CLAIM_CHECK_MALFORMED_RESPONSE',
  'CLAIM_CHECK_NETWORK_ERROR',
  'CLAIM_CHECK_TIMEOUT',
  'CLAIM_CHECK_UNRECOGNIZED_DENIAL',
  'LEASE_BUDGET_EXCEEDED_BEFORE_CLAIM_CHECK',
  'LEASE_EXPIRED_MAX_ATTEMPTS',
  'LEASE_EXPIRED_STALE',
  'LEASE_OR_TTL_BUDGET_EXPIRED_BEFORE_SEND',
  'MAX_ATTEMPTS_EXHAUSTED',
  'RESEND_ABORTED_OR_TIMEOUT',
  'RESEND_EMAIL_BOUNCED',
  'RESEND_EMAIL_COMPLAINED',
  'RESEND_MISSING_MESSAGE_ID',
  'RESEND_NOT_CONFIGURED',
  'RESEND_TRANSPORT_ERROR',
  'RESEND_UNKNOWN_ERROR',
]);

export function safeNotificationErrorCode(code: string) {
  if (notificationErrorCodes.has(code)) return code;
  if (/^(?:IDENTITY_HTTP|IDENTITY_REDIRECT|CLAIM_CHECK_UNEXPECTED)_[1-5][0-9]{2}$/.test(code)) return code;
  return 'NOTIFICATION_UNCLASSIFIED_ERROR';
}
