const FORBIDDEN_SECRET_KEY_PATTERNS = [
  /password/i,
  /otp/i,
  /grant/i,
  /token/i,
  /secret/i,
  /cookie/i,
  /authorization/i,
  /email/i,
  /phone/i,
  /ipaddress/i,
  /clientip/i,
  /useragent/i,
];

const EMAIL_VALUE_REGEX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_OR_COOKIE_REGEX = /(Bearer\s+\S+|better-auth\.session_token=[^;\s]+)/gi;
const RAW_OTP_FIELD_REGEX = /("(?:otp|otpCode|rawOtp|resetGrantToken)"\s*:\s*")([^"]+)(")/gi;

export function sanitizeTelemetryString(input: string): string {
  return input
    .replace(EMAIL_VALUE_REGEX, '[REDACTED_EMAIL]')
    .replace(BEARER_OR_COOKIE_REGEX, '[REDACTED_CREDENTIAL]')
    .replace(RAW_OTP_FIELD_REGEX, '$1[REDACTED]$3');
}

export function redactTelemetryObject(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[REDACTED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeTelemetryString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeTelemetryString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTelemetryObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_PATTERNS.some((rx) => rx.test(key))) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactTelemetryObject(val, depth + 1);
      }
    }
    return out;
  }
  return '[REDACTED]';
}

export interface RedactedStructuredLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createRedactedLogger(
  serviceName: string,
  sink: (level: 'info' | 'warn' | 'error', line: string) => void = (level, line) => {
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.info(line);
  }
): RedactedStructuredLogger {
  const emit = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => {
    const payload = {
      ts: new Date().toISOString(),
      level,
      service: serviceName,
      event: sanitizeTelemetryString(event),
      ...(fields ? (redactTelemetryObject(fields) as Record<string, unknown>) : {}),
    };
    sink(level, JSON.stringify(payload));
  };

  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
