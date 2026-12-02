const SENSITIVE_KEY_PATTERN =
  /password|otp|resetgrant|granttoken|secret|cookie|authorization|email|phone|token|ipaddress|clientip|x-original-client-ip|x-internal-service-key/i;

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_PATTERN = /(Bearer\s+\S+|better-auth\.session_token=[^;\s]+)/gi;
const GRANT_OR_OTP_JSON_PATTERN =
  /("(?:otp|otpCode|resetGrantToken|newPassword|confirmPassword)"\s*:\s*")([^"]+)(")/gi;

export function sanitizeWebTelemetryText(raw: string): string {
  return raw
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(BEARER_PATTERN, '[REDACTED_CREDENTIAL]')
    .replace(GRANT_OR_OTP_JSON_PATTERN, '$1[REDACTED]$3');
}

export function sanitizeWebTelemetryPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[REDACTED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeWebTelemetryText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeWebTelemetryText(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeWebTelemetryPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeWebTelemetryPayload(val, depth + 1);
      }
    }
    return out;
  }
  return '[REDACTED]';
}

export function emitSafeBffDiagnostic(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta?: Record<string, unknown>
): void {
  const safeRecord = {
    ts: new Date().toISOString(),
    component: 'customer-web-bff',
    level,
    event: sanitizeWebTelemetryText(event),
    ...(meta ? (sanitizeWebTelemetryPayload(meta) as Record<string, unknown>) : {}),
  };
  const serialized = JSON.stringify(safeRecord);
  if (level === 'error') console.error(serialized);
  else if (level === 'warn') console.warn(serialized);
  else console.info(serialized);
}
