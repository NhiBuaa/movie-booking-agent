import crypto from 'node:crypto';
import type Redis from 'ioredis';

export const MAX_DIAGNOSTIC_LOG_RETENTION_DAYS = 7 as const; // FR-015

const REAUTH_FAIL_LIMIT = 5;
const REAUTH_WINDOW_MS = 15 * 60_000;

const OTP_FAIL_LIMIT = 15;
const OTP_FAIL_WINDOW_MS = 60 * 60_000;

const EDGE_THROTTLE_LIMIT = 20;
const EDGE_THROTTLE_WINDOW_MS = 60_000;

const CHECK_WINDOW_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])

redis.call('ZREMRANGEBYSCORE', key, '-inf', nowMs - windowMs)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2])
  end
  local retryMs = (oldestScore + windowMs) - nowMs
  if retryMs < 1000 then retryMs = 1000 end
  return {0, retryMs}
end
return {1, 0}
`;

const CONSUME_WINDOW_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local ttlSec = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', key, '-inf', nowMs - windowMs)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2])
  end
  local retryMs = (oldestScore + windowMs) - nowMs
  if retryMs < 1000 then retryMs = 1000 end
  return {0, retryMs}
end
redis.call('ZADD', key, nowMs, member)
redis.call('EXPIRE', key, ttlSec)
return {1, 0}
`;

export type SecurityRateDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: 429; readonly retryAfterSeconds: number }
  | { readonly allowed: false; readonly status: 503; readonly code: 'SERVICE_UNAVAILABLE' };

export interface SecurityRateLimiter {
  checkReauthAllowed(userId: string, now: Date): Promise<SecurityRateDecision>;
  recordReauthResult(userId: string, verified: boolean, now: Date): Promise<SecurityRateDecision>;
  checkOtpFailBudgetAllowed(userId: string, now: Date): Promise<SecurityRateDecision>;
  recordOtpFailure(userId: string, now: Date): Promise<SecurityRateDecision>;
  consumeEdgeEmailChangeThrottle(clientIp: string, now: Date): Promise<SecurityRateDecision>;
}

function hmacKeyPart(secret: string, purpose: string, rawValue: string): string {
  return crypto.createHmac('sha256', secret).update(`${purpose}:${rawValue}`).digest('hex');
}

export function createRedisSecurityRateLimiter(options: {
  redis: Redis;
  hmacSecret: string;
}): SecurityRateLimiter {
  const { redis, hmacSecret } = options;

  async function checkWindow(key: string, now: Date, windowMs: number, limit: number): Promise<SecurityRateDecision> {
    try {
      const res = (await redis.eval(
        CHECK_WINDOW_LUA,
        1,
        key,
        String(now.getTime()),
        String(windowMs),
        String(limit)
      )) as [number, number];
      if (Number(res[0]) === 1) {
        return { allowed: true };
      }
      return {
        allowed: false,
        status: 429,
        retryAfterSeconds: Math.max(1, Math.ceil(Number(res[1]) / 1000)),
      };
    } catch {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
  }

  async function consumeWindow(
    key: string,
    now: Date,
    windowMs: number,
    limit: number
  ): Promise<SecurityRateDecision> {
    try {
      const member = `${now.getTime()}:${crypto.randomUUID()}`;
      const ttlSec = Math.ceil(windowMs / 1000) + 60;
      const res = (await redis.eval(
        CONSUME_WINDOW_LUA,
        1,
        key,
        String(now.getTime()),
        String(windowMs),
        String(limit),
        member,
        String(ttlSec)
      )) as [number, number];
      if (Number(res[0]) === 1) {
        return { allowed: true };
      }
      return {
        allowed: false,
        status: 429,
        retryAfterSeconds: Math.max(1, Math.ceil(Number(res[1]) / 1000)),
      };
    } catch {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
  }

  return {
    async checkReauthAllowed(userId, now) {
      const uidHmac = hmacKeyPart(hmacSecret, 'reauth', userId);
      return checkWindow(`ident:reauth:fail:${uidHmac}`, now, REAUTH_WINDOW_MS, REAUTH_FAIL_LIMIT);
    },

    async recordReauthResult(userId, verified, now) {
      const uidHmac = hmacKeyPart(hmacSecret, 'reauth', userId);
      const key = `ident:reauth:fail:${uidHmac}`;
      try {
        if (verified) {
          await redis.del(key);
          return { allowed: true };
        }
        return await consumeWindow(key, now, REAUTH_WINDOW_MS, REAUTH_FAIL_LIMIT);
      } catch {
        return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
      }
    },

    async checkOtpFailBudgetAllowed(userId, now) {
      const uidHmac = hmacKeyPart(hmacSecret, 'ec-otp', userId);
      return checkWindow(`ident:ec:otpfail:${uidHmac}`, now, OTP_FAIL_WINDOW_MS, OTP_FAIL_LIMIT);
    },

    async recordOtpFailure(userId, now) {
      const uidHmac = hmacKeyPart(hmacSecret, 'ec-otp', userId);
      return consumeWindow(`ident:ec:otpfail:${uidHmac}`, now, OTP_FAIL_WINDOW_MS, OTP_FAIL_LIMIT);
    },

    async consumeEdgeEmailChangeThrottle(clientIp, now) {
      const ipHmac = hmacKeyPart(hmacSecret, 'ec-edge-ip', clientIp);
      return consumeWindow(`ident:ec:edge_throttle:${ipHmac}`, now, EDGE_THROTTLE_WINDOW_MS, EDGE_THROTTLE_LIMIT);
    },
  };
}

export interface DiagnosticLogSanitizerOptions {
  retentionDays?: number;
}

const PII_SECRET_PATTERNS: readonly RegExp[] = [
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  /(\+?84|0)[35789][0-9]{8}/g,
  /\$argon2id\$[^\s"']+/g,
  /legacy-v1-scrypt-nfkc:[^\s"']+/g,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/g,
];

/**
 * FR-015: Strips emails, VN phones, password hashes, IPs and enforces <= 7 days diagnostic log ceiling.
 */
export function sanitizeDiagnosticLogMessage(
  raw: string,
  options: DiagnosticLogSanitizerOptions = {}
): { message: string; maxRetentionDays: number } {
  const requestedDays = options.retentionDays ?? MAX_DIAGNOSTIC_LOG_RETENTION_DAYS;
  const boundedDays = Math.min(MAX_DIAGNOSTIC_LOG_RETENTION_DAYS, Math.max(1, requestedDays));
  let cleaned = raw;
  for (const pattern of PII_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  return {
    message: cleaned.slice(0, 256),
    maxRetentionDays: boundedDays,
  };
}
