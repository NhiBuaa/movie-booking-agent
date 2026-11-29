import crypto from 'node:crypto';
import { AuthErrorCode } from '@platform/contracts';
import type Redis from 'ioredis';
import type { SignInLimiterDecision, SignInLimiterHook } from './auth.ts';

const EMAIL_FAILURE_WINDOW_MS = 15 * 60_000;
const EMAIL_FAILURE_THRESHOLD = 5;
const EMAIL_COOLDOWN_MS = 15 * 60_000;
const IP_WINDOW_MS = 60_000;
const IP_LIMIT_PER_MIN = 30;
const MAX_REDIS_TTL_SECONDS = 3600;

/**
 * Atomically checks email cooldown AND enforces independent 30 req/min/IP sliding window.
 * Requests during active email cooldown do NOT extend blockedUntil, and still consume IP quota.
 */
const BEFORE_VERIFY_LUA = `
local cooldownKey = KEYS[1]
local ipKey = KEYS[2]

local nowMs = tonumber(ARGV[1])
local ipWindowMs = tonumber(ARGV[2])
local ipLimit = tonumber(ARGV[3])
local memberId = ARGV[4]
local maxTtlSec = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', ipKey, '-inf', nowMs - ipWindowMs)
local ipCount = redis.call('ZCARD', ipKey)
if ipCount >= ipLimit then
  local oldest = redis.call('ZRANGE', ipKey, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2])
  end
  local retryMs = (oldestScore + ipWindowMs) - nowMs
  if retryMs < 1000 then retryMs = 1000 end
  return {0, retryMs, 'IP_RATE_LIMIT'}
end

redis.call('ZADD', ipKey, nowMs, memberId)
redis.call('EXPIRE', ipKey, maxTtlSec)

local blockedUntil = redis.call('GET', cooldownKey)
if blockedUntil and tonumber(blockedUntil) > nowMs then
  local retryMs = tonumber(blockedUntil) - nowMs
  if retryMs < 1000 then retryMs = 1000 end
  return {0, retryMs, 'EMAIL_COOLDOWN'}
end

return {1, 0, 'OK'}
`;

/**
 * Atomically records failure / clears email failure counter on success.
 * Never resets IP limit counters on email login success.
 */
const AFTER_VERIFY_LUA = `
local failsKey = KEYS[1]
local cooldownKey = KEYS[2]

local nowMs = tonumber(ARGV[1])
local failWindowMs = tonumber(ARGV[2])
local threshold = tonumber(ARGV[3])
local cooldownMs = tonumber(ARGV[4])
local succeeded = ARGV[5]
local memberId = ARGV[6]
local maxTtlSec = tonumber(ARGV[7])

if succeeded == '1' then
  redis.call('DEL', failsKey, cooldownKey)
  return 0
end

redis.call('ZREMRANGEBYSCORE', failsKey, '-inf', nowMs - failWindowMs)
redis.call('ZADD', failsKey, nowMs, memberId)
redis.call('EXPIRE', failsKey, maxTtlSec)

local count = redis.call('ZCARD', failsKey)
if count >= threshold then
  local existingBlock = redis.call('GET', cooldownKey)
  if not existingBlock or tonumber(existingBlock) <= nowMs then
    redis.call('SET', cooldownKey, tostring(nowMs + cooldownMs), 'EX', maxTtlSec)
  end
  redis.call('DEL', failsKey)
  return 1
end

return 0
`;

export interface CreateRedisLoginLimiterOptions {
  redis: Redis;
  hmacSecret: string;
  maxConcurrency?: number;
}

function hmacDigest(secret: string, purpose: string, rawValue: string): string {
  return crypto.createHmac('sha256', secret).update(`${purpose}:${rawValue}`).digest('hex');
}

export function createRedisLoginLimiter(options: CreateRedisLoginLimiterOptions): SignInLimiterHook {
  const { redis, hmacSecret, maxConcurrency = 2 } = options;
  let activeHashSlots = 0;

  const keysFor = (canonicalIdentifierKey: string, clientIp: string) => {
    const identifierHash = hmacDigest(hmacSecret, 'identifier', canonicalIdentifierKey);
    const ipHash = hmacDigest(hmacSecret, 'ip', clientIp);
    return {
      identifierFailsKey: `auth:rl:ef:${identifierHash}`,
      identifierCooldownKey: `auth:rl:ec:${identifierHash}`,
      ipWindowKey: `auth:rl:ip:${ipHash}`,
    };
  };

  return {
    async beforeVerify(identifierKey: string, clientIp: string, now: Date): Promise<SignInLimiterDecision> {
      const { identifierCooldownKey, ipWindowKey } = keysFor(identifierKey, clientIp);
      const memberId = `${now.getTime()}:${crypto.randomUUID()}`;

      const rawResult = (await redis.eval(
        BEFORE_VERIFY_LUA,
        2,
        identifierCooldownKey,
        ipWindowKey,
        String(now.getTime()),
        String(IP_WINDOW_MS),
        String(IP_LIMIT_PER_MIN),
        memberId,
        String(MAX_REDIS_TTL_SECONDS)
      )) as [number, number, string];

      const allowed = Number(rawResult[0]) === 1;
      if (allowed) {
        return { allowed: true };
      }

      const retryAfterSeconds = Math.max(1, Math.ceil(Number(rawResult[1]) / 1000));
      return {
        allowed: false,
        status: 429,
        code: AuthErrorCode.AUTH_RATE_LIMITED,
        retryAfterSeconds,
        message: 'Too many login attempts. Please wait before trying again.',
      };
    },

    async afterVerify(identifierKey: string, clientIp: string, succeeded: boolean, now: Date): Promise<void> {
      const { identifierFailsKey, identifierCooldownKey } = keysFor(identifierKey, clientIp);
      const memberId = `${now.getTime()}:${crypto.randomUUID()}`;

      await redis.eval(
        AFTER_VERIFY_LUA,
        2,
        identifierFailsKey,
        identifierCooldownKey,
        String(now.getTime()),
        String(EMAIL_FAILURE_WINDOW_MS),
        String(EMAIL_FAILURE_THRESHOLD),
        String(EMAIL_COOLDOWN_MS),
        succeeded ? '1' : '0',
        memberId,
        String(MAX_REDIS_TTL_SECONDS)
      );
    },

    async withHashConcurrencySlot<T>(
      fn: () => Promise<T>
    ): Promise<{ executed: true; result: T } | { executed: false }> {
      if (activeHashSlots >= maxConcurrency) {
        return { executed: false };
      }
      activeHashSlots += 1;
      try {
        const result = await fn();
        return { executed: true, result };
      } finally {
        activeHashSlots -= 1;
      }
    },
  };
}
