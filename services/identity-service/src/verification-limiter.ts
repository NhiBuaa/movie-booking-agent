import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS } from '@platform/contracts';

export const VERIF_REQ_IP_WINDOW_SECONDS = 15 * 60;
export const VERIF_REQ_IP_LIMIT = 10;
export const VERIF_REQ_ID_WINDOW_SECONDS = 15 * 60;
export const VERIF_REQ_ID_LIMIT = 5;

export const VERIF_VERIFY_IP_WINDOW_SECONDS = 15 * 60;
export const VERIF_VERIFY_IP_LIMIT = 20;
export const VERIF_VERIFY_ID_WINDOW_SECONDS = 60 * 60;
export const VERIF_VERIFY_ID_LIMIT = 15;

const DUAL_FIXED_WINDOW_LUA = `
local ipKey = KEYS[1]
local idKey = KEYS[2]
local ipLimit = tonumber(ARGV[1])
local ipTtl = tonumber(ARGV[2])
local idLimit = tonumber(ARGV[3])
local idTtl = tonumber(ARGV[4])

local ipCount = redis.call('INCR', ipKey)
if ipCount == 1 then
  redis.call('EXPIRE', ipKey, ipTtl)
end
local ipRem = redis.call('TTL', ipKey)
if ipRem < 0 then
  redis.call('EXPIRE', ipKey, ipTtl)
  ipRem = ipTtl
end
if ipCount > ipLimit then
  return {0, ipRem}
end

local idCount = redis.call('INCR', idKey)
if idCount == 1 then
  redis.call('EXPIRE', idKey, idTtl)
end
local idRem = redis.call('TTL', idKey)
if idRem < 0 then
  redis.call('EXPIRE', idKey, idTtl)
  idRem = idTtl
end

if idCount > idLimit then
  return {0, idRem}
end

return {1, 0}
`;

const ACQUIRE_COOLDOWN_LUA = `
local cdKey = KEYS[1]
local cdSeconds = tonumber(ARGV[1])
local ok = redis.call('SET', cdKey, '1', 'EX', cdSeconds, 'NX')
if ok then
  return {1, cdSeconds}
end
local rem = redis.call('TTL', cdKey)
if rem < 1 then rem = cdSeconds end
return {0, rem}
`;

const CHECK_COOLDOWN_LUA = `
local cdKey = KEYS[1]
local remMs = redis.call('PTTL', cdKey)
if remMs <= 0 then
  return {1, 0}
end
return {0, math.ceil(remMs / 1000)}
`;

const SYNC_COOLDOWN_FROM_ISSUED_AT_LUA = `
local cdKey = KEYS[1]
local remMs = tonumber(ARGV[1])
if remMs <= 0 then
  return 0
end
local currentRem = redis.call('PTTL', cdKey)
if currentRem <= 0 or remMs < currentRem then
  redis.call('SET', cdKey, '1', 'PX', remMs)
end
return 1
`;

export interface VerificationRateDecision {
  allowed: boolean;
  enforced: boolean;
  degraded?: boolean;
  retryAfterSeconds?: number;
}

export interface VerificationCooldownDecision {
  allowed: boolean;
  enforced: boolean;
  remainingSeconds: number;
  degraded?: boolean;
}

export interface VerificationLimiter {
  consumeRequestQuota(normalizedEmail: string, clientIp: string): Promise<VerificationRateDecision>;
  acquireResendCooldown(normalizedEmail: string): Promise<VerificationCooldownDecision>;
  checkResendCooldown?(normalizedEmail: string): Promise<VerificationCooldownDecision>;
  setResendCooldownFromIssuedAt?(
    normalizedEmail: string,
    issuedAt: Date,
    currentNow: Date
  ): Promise<void>;
  consumeVerifyQuota(normalizedEmail: string, clientIp: string): Promise<VerificationRateDecision>;
}

export interface CreateVerificationLimiterOptions {
  redis?: Redis;
  hmacSecret: string;
  strictRedis?: boolean;
  cooldownSeconds?: number;
  requestIpLimit?: number;
  requestIpWindowSeconds?: number;
  requestIdentityLimit?: number;
  requestIdentityWindowSeconds?: number;
  verifyIpLimit?: number;
  verifyIpWindowSeconds?: number;
  verifyIdentityLimit?: number;
  verifyIdentityWindowSeconds?: number;
}

function hmacKey(secret: string, prefix: string, value: string): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${prefix}:${value}`, 'utf8')
    .digest('hex');
  return `${prefix}:${digest}`;
}

export function createVerificationLimiter(
  options: CreateVerificationLimiterOptions
): VerificationLimiter {
  const {
    redis,
    hmacSecret,
    strictRedis = true,
    cooldownSeconds = EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
    requestIpLimit = VERIF_REQ_IP_LIMIT,
    requestIpWindowSeconds = VERIF_REQ_IP_WINDOW_SECONDS,
    requestIdentityLimit = VERIF_REQ_ID_LIMIT,
    requestIdentityWindowSeconds = VERIF_REQ_ID_WINDOW_SECONDS,
    verifyIpLimit = VERIF_VERIFY_IP_LIMIT,
    verifyIpWindowSeconds = VERIF_VERIFY_IP_WINDOW_SECONDS,
    verifyIdentityLimit = VERIF_VERIFY_ID_LIMIT,
    verifyIdentityWindowSeconds = VERIF_VERIFY_ID_WINDOW_SECONDS,
  } = options;

  const fallbackCounts = new Map<string, { count: number; expiresAtMs: number }>();
  const fallbackCooldowns = new Map<string, number>();

  const runFallbackFixedWindow = (
    key: string,
    limit: number,
    windowSeconds: number,
    nowMs: number
  ): { allowed: boolean; waitSeconds: number } => {
    const existing = fallbackCounts.get(key);
    if (!existing || existing.expiresAtMs <= nowMs) {
      fallbackCounts.set(key, { count: 1, expiresAtMs: nowMs + windowSeconds * 1000 });
      return { allowed: true, waitSeconds: 0 };
    }
    existing.count += 1;
    if (existing.count > limit) {
      return {
        allowed: false,
        waitSeconds: Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000)),
      };
    }
    return { allowed: true, waitSeconds: 0 };
  };

  async function runDualQuota(
    ipKey: string,
    idKey: string,
    ipLimit: number,
    ipWindow: number,
    idLimit: number,
    idWindow: number
  ): Promise<VerificationRateDecision> {
    if (!redis) {
      if (strictRedis) {
        return { allowed: false, enforced: false, degraded: true };
      }
      const nowMs = Date.now();
      const ipRes = runFallbackFixedWindow(ipKey, ipLimit, ipWindow, nowMs);
      const decision = ipRes.allowed ? runFallbackFixedWindow(idKey, idLimit, idWindow, nowMs) : ipRes;
      if (!decision.allowed) {
        return {
          allowed: false,
          enforced: true,
          retryAfterSeconds: decision.waitSeconds,
        };
      }
      return { allowed: true, enforced: true };
    }

    try {
      const result = (await redis.eval(
        DUAL_FIXED_WINDOW_LUA,
        2,
        ipKey,
        idKey,
        String(ipLimit),
        String(ipWindow),
        String(idLimit),
        String(idWindow)
      )) as [number | string, number | string];
      const ok = Number(result?.[0]) === 1;
      const wait = Math.max(1, Number(result?.[1] ?? 1));
      if (!ok) {
        return { allowed: false, enforced: true, retryAfterSeconds: wait };
      }
      return { allowed: true, enforced: true };
    } catch {
      return { allowed: false, enforced: false, degraded: true };
    }
  }

  return {
    async consumeRequestQuota(normalizedEmail, clientIp) {
      return runDualQuota(
        hmacKey(hmacSecret, 'ev:req:ip', clientIp || 'unknown'),
        hmacKey(hmacSecret, 'ev:req:id', normalizedEmail),
        requestIpLimit,
        requestIpWindowSeconds,
        requestIdentityLimit,
        requestIdentityWindowSeconds
      );
    },

    async acquireResendCooldown(normalizedEmail) {
      const cdKey = hmacKey(hmacSecret, 'ev:req:cd', normalizedEmail);
      if (!redis) {
        if (strictRedis) {
          return {
            allowed: false,
            enforced: false,
            remainingSeconds: cooldownSeconds,
            degraded: true,
          };
        }
        const nowMs = Date.now();
        const expiresAtMs = fallbackCooldowns.get(cdKey);
        if (expiresAtMs && expiresAtMs > nowMs) {
          return {
            allowed: false,
            enforced: true,
            remainingSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000)),
          };
        }
        fallbackCooldowns.set(cdKey, nowMs + cooldownSeconds * 1000);
        return { allowed: true, enforced: true, remainingSeconds: cooldownSeconds };
      }

      try {
        const res = (await redis.eval(
          ACQUIRE_COOLDOWN_LUA,
          1,
          cdKey,
          String(cooldownSeconds)
        )) as [number | string, number | string];
        const ok = Number(res?.[0]) === 1;
        const remainingSeconds = Math.max(1, Number(res?.[1] ?? cooldownSeconds));
        return {
          allowed: ok,
          enforced: true,
          remainingSeconds,
        };
      } catch {
        return {
          allowed: false,
          enforced: false,
          remainingSeconds: cooldownSeconds,
          degraded: true,
        };
      }
    },

    async checkResendCooldown(normalizedEmail) {
      const cdKey = hmacKey(hmacSecret, 'ev:req:cd', normalizedEmail);
      if (!redis) {
        if (strictRedis) {
          return {
            allowed: false,
            enforced: false,
            remainingSeconds: cooldownSeconds,
            degraded: true,
          };
        }
        const nowMs = Date.now();
        const expiresAtMs = fallbackCooldowns.get(cdKey);
        if (expiresAtMs && expiresAtMs > nowMs) {
          return {
            allowed: false,
            enforced: true,
            remainingSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000)),
          };
        }
        return { allowed: true, enforced: true, remainingSeconds: 0 };
      }

      try {
        const res = (await redis.eval(CHECK_COOLDOWN_LUA, 1, cdKey)) as [
          number | string,
          number | string,
        ];
        const ok = Number(res?.[0]) === 1;
        const remainingSeconds = Math.max(0, Number(res?.[1] ?? 0));
        return { allowed: ok, enforced: true, remainingSeconds };
      } catch {
        return {
          allowed: false,
          enforced: false,
          remainingSeconds: cooldownSeconds,
          degraded: true,
        };
      }
    },

    async setResendCooldownFromIssuedAt(normalizedEmail, issuedAt, currentNow) {
      const expiresAtMs = issuedAt.getTime() + cooldownSeconds * 1000;
      const remainingMs = expiresAtMs - currentNow.getTime();
      if (remainingMs <= 0) return;

      const cdKey = hmacKey(hmacSecret, 'ev:req:cd', normalizedEmail);
      if (!redis) {
        if (!strictRedis) {
          const fallbackTargetMs = Date.now() + remainingMs;
          const prev = fallbackCooldowns.get(cdKey);
          if (!prev || fallbackTargetMs < prev) {
            fallbackCooldowns.set(cdKey, fallbackTargetMs);
          }
        }
        return;
      }

      await redis
        .eval(SYNC_COOLDOWN_FROM_ISSUED_AT_LUA, 1, cdKey, String(Math.ceil(remainingMs)))
        .catch(() => undefined);
    },

    async consumeVerifyQuota(normalizedEmail, clientIp) {
      return runDualQuota(
        hmacKey(hmacSecret, 'ev:ver:ip', clientIp || 'unknown'),
        hmacKey(hmacSecret, 'ev:ver:id', normalizedEmail),
        verifyIpLimit,
        verifyIpWindowSeconds,
        verifyIdentityLimit,
        verifyIdentityWindowSeconds
      );
    },
  };
}
