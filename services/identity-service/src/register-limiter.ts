import crypto from 'node:crypto';
import type Redis from 'ioredis';

export const REGISTER_WINDOW_SECONDS = 15 * 60;
export const REGISTER_LIMIT_PER_WINDOW = 5;
const MAX_LOCAL_LRU_ENTRIES = 10_000;

/**
 * Atomic Fixed Window Counter over Redis (`INCR` + `EXPIRE` inside one Lua transaction)
 * ensuring every created key always has a finite TTL and never remains permanent.
 */
const REGISTER_FIXED_WINDOW_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttlSec = tonumber(ARGV[2])

local current = redis.call('INCR', key)
if current == 1 then
  redis.call('EXPIRE', key, ttlSec)
end

local ttl = redis.call('TTL', key)
if ttl < 0 then
  redis.call('EXPIRE', key, ttlSec)
  ttl = ttlSec
end

if current > limit then
  return {0, ttl}
end

return {1, ttl}
`;

export interface RegisterRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
  degraded?: boolean;
}

export interface RegisterRateLimiter {
  consumeIpQuota(clientIp: string, now?: Date): Promise<RegisterRateLimitDecision>;
}

function hmacIpKey(secret: string, clientIp: string): string {
  const digest = crypto.createHmac('sha256', secret).update(`register_ip:${clientIp}`).digest('hex');
  return `reg:ip:${digest}`;
}

export interface CreateRegisterRateLimiterOptions {
  redis?: Redis;
  hmacSecret: string;
  limit?: number;
  windowSeconds?: number;
}

export function createRegisterRateLimiter(
  options: CreateRegisterRateLimiterOptions
): RegisterRateLimiter {
  const { redis, hmacSecret } = options;
  const limit = options.limit ?? REGISTER_LIMIT_PER_WINDOW;
  const windowSeconds = options.windowSeconds ?? REGISTER_WINDOW_SECONDS;
  const fallbackStore = new Map<string, { count: number; expiresAtMs: number }>();

  const consumeLocalFallback = (key: string, nowMs: number): RegisterRateLimitDecision => {
    const existing = fallbackStore.get(key);
    const windowMs = windowSeconds * 1000;

    if (!existing || existing.expiresAtMs <= nowMs) {
      if (fallbackStore.size >= MAX_LOCAL_LRU_ENTRIES) {
        const oldestKey = fallbackStore.keys().next().value;
        if (oldestKey !== undefined) fallbackStore.delete(oldestKey);
      }
      fallbackStore.set(key, { count: 1, expiresAtMs: nowMs + windowMs });
      return { allowed: true, degraded: true };
    }

    // Refresh insertion order for simple LRU behavior
    fallbackStore.delete(key);
    const nextCount = existing.count + 1;
    fallbackStore.set(key, { count: nextCount, expiresAtMs: existing.expiresAtMs });

    if (nextCount > limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds, degraded: true };
    }

    return { allowed: true, degraded: true };
  };

  return {
    async consumeIpQuota(clientIp: string, now: Date = new Date()): Promise<RegisterRateLimitDecision> {
      const key = hmacIpKey(hmacSecret, clientIp);
      if (!redis) {
        return consumeLocalFallback(key, now.getTime());
      }

      try {
        const raw = (await redis.eval(
          REGISTER_FIXED_WINDOW_LUA,
          1,
          key,
          String(limit),
          String(windowSeconds)
        )) as [number | string, number | string];

        const allowed = Number(raw[0]) === 1;
        const ttl = Math.max(1, Number(raw[1]) || windowSeconds);
        return allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: ttl };
      } catch {
        // Best-effort Degraded Local Rate Limiting when Redis is unavailable
        return consumeLocalFallback(key, now.getTime());
      }
    },
  };
}
