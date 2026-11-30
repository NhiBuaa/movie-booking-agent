import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { normalizeCanonicalIpLiteral } from '@platform/contracts';
import { computeEmailHmacHex, computeIpHmacHex } from './crypto/otp-crypto.ts';

const ATOMIC_FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  ttl = tonumber(ARGV[1])
  redis.call('EXPIRE', KEYS[1], ttl)
end
if current > tonumber(ARGV[2]) then
  return {0, ttl}
end
return {1, ttl}
`;

const ATOMIC_MULTI_BUCKET_LUA = `
for i = 1, #KEYS do
  local maxLimit = tonumber(ARGV[(i * 2) - 1])
  local cur = tonumber(redis.call('GET', KEYS[i]) or '0')
  if cur >= maxLimit then
    local ttl = redis.call('TTL', KEYS[i])
    if ttl < 0 then ttl = tonumber(ARGV[i * 2]) end
    return {0, i, ttl}
  end
end
for i = 1, #KEYS do
  local windowSec = tonumber(ARGV[i * 2])
  local after = redis.call('INCR', KEYS[i])
  if after == 1 then
    redis.call('EXPIRE', KEYS[i], windowSec)
  end
end
return {1, 0, 0}
`;

export interface RateLimitResult {
  allowed: boolean;
  status?: 429 | 503;
  code?: 'RATE_LIMIT_EXCEEDED' | 'SERVICE_UNAVAILABLE';
  retryAfterSeconds?: number;
}

export class PasswordRecoveryRedisRateLimiter {
  private readonly redis: Redis;
  private readonly emailHmacKey: string;

  constructor(redis: Redis, emailHmacKey: string) {
    this.redis = redis;
    this.emailHmacKey = emailHmacKey;
  }

  private normalizeIpOrThrow(rawIp: string): string {
    const canonical = normalizeCanonicalIpLiteral(rawIp.trim());
    if (!canonical) {
      throw new Error('INVALID_CANONICAL_IP_FOR_RATE_LIMIT');
    }
    return canonical;
  }

  private async runMultiBucket(
    keys: string[],
    limitsAndWindowsSec: Array<[number, number]>
  ): Promise<RateLimitResult> {
    if (!this.redis || this.redis.status === 'end' || this.redis.status === 'close') {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
    const args: Array<string | number> = [];
    for (const [limit, win] of limitsAndWindowsSec) {
      args.push(limit, win);
    }
    try {
      const res = (await this.redis.eval(
        ATOMIC_MULTI_BUCKET_LUA,
        keys.length,
        ...keys,
        ...args
      )) as [number, number, number];

      if (res[0] === 1) {
        return { allowed: true };
      }
      return {
        allowed: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfterSeconds: Math.max(1, Number(res[2]) || 60),
      };
    } catch {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
  }

  /** Step 1 Request / Resend: 10/IP (15m), 3/email (15m), 60s cooldown per email */
  async checkAndConsumeRequestOrResend(params: {
    clientIp: string;
    canonicalEmail: string;
    requireCooldown?: boolean;
  }): Promise<RateLimitResult> {
    const canonicalIp = this.normalizeIpOrThrow(params.clientIp);
    const ipHmac = computeIpHmacHex(this.emailHmacKey, canonicalIp);
    const emailHmac = computeEmailHmacHex(this.emailHmacKey, params.canonicalEmail);

    const ipKey = `ident:ratelimit:pwdreset:req:ip:${ipHmac}`;
    const emailKey = `ident:ratelimit:pwdreset:req:email:${emailHmac}`;
    const cooldownKey = `ident:cooldown:pwdreset:${emailHmac}`;

    try {
      if (!this.redis || this.redis.status === 'end' || this.redis.status === 'close') {
        return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
      }

      if (params.requireCooldown) {
        const cooldownTtl = await this.redis.ttl(cooldownKey);
        if (cooldownTtl > 0) {
          return {
            allowed: false,
            status: 429,
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfterSeconds: cooldownTtl,
          };
        }
      }

      const quota = await this.runMultiBucket([ipKey, emailKey], [
        [10, 15 * 60],
        [3, 15 * 60],
      ]);
      if (!quota.allowed) {
        return quota;
      }

      await this.redis.set(cooldownKey, '1', 'EX', 60);
      return { allowed: true };
    } catch {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
  }

  /** Step 2 Verify OTP: 15/IP (15m) & 10/email (15m) uniformly across existing or unknown emails */
  async checkAndConsumeVerifyOtp(params: {
    clientIp: string;
    canonicalEmail: string;
  }): Promise<RateLimitResult> {
    const canonicalIp = this.normalizeIpOrThrow(params.clientIp);
    const ipHmac = computeIpHmacHex(this.emailHmacKey, canonicalIp);
    const emailHmac = computeEmailHmacHex(this.emailHmacKey, params.canonicalEmail);

    return this.runMultiBucket(
      [
        `ident:ratelimit:pwdreset:otp:ip:${ipHmac}`,
        `ident:ratelimit:pwdreset:otp:email:${emailHmac}`,
      ],
      [
        [15, 15 * 60],
        [10, 15 * 60],
      ]
    );
  }

  /** Step 3 Confirm: 5/IP (15m) & 5/grantPrefix (15m) */
  async checkAndConsumeConfirm(params: {
    clientIp: string;
    rawGrantToken: string;
  }): Promise<RateLimitResult> {
    const canonicalIp = this.normalizeIpOrThrow(params.clientIp);
    const ipHmac = computeIpHmacHex(this.emailHmacKey, canonicalIp);
    const grantPrefix = crypto
      .createHmac('sha256', this.emailHmacKey)
      .update(`grant-prefix-v1:${params.rawGrantToken.trim()}`, 'utf8')
      .digest('hex')
      .slice(0, 24);

    return this.runMultiBucket(
      [
        `ident:ratelimit:pwdreset:confirm:ip:${ipHmac}`,
        `ident:ratelimit:pwdreset:confirm:grant:${grantPrefix}`,
      ],
      [
        [5, 15 * 60],
        [5, 15 * 60],
      ]
    );
  }

  /**
   * R2 Advisory Acceleration Hint ONLY:
   * Redis TTL (>= 15m) speeds up rejection of an already quarantined cycle,
   * NEVER serves as source of truth — PostgreSQL `password_recovery_verify_intakes`
   * remains SSoT even after Redis restarts or TTL expires.
   */
  async markQuarantinedCycleHint(verificationId: string, ttlSeconds = 15 * 60): Promise<void> {
    try {
      await this.redis.set(
        `ident:otpcycle:quarantined:${verificationId}`,
        '1',
        'EX',
        Math.max(900, ttlSeconds)
      );
    } catch {
      // Advisory hint failure must not alter R2 DB SSoT safety
    }
  }

  async hasQuarantinedCycleHint(verificationId: string): Promise<boolean> {
    try {
      const val = await this.redis.get(`ident:otpcycle:quarantined:${verificationId}`);
      return val === '1';
    } catch {
      return false;
    }
  }

  async clearQuarantinedCycleHint(verificationId: string): Promise<void> {
    try {
      await this.redis.del(`ident:otpcycle:quarantined:${verificationId}`);
    } catch {
      // Ignore cache delete failure
    }
  }

  async checkSingleWindow(key: string, maxLimit: number, windowSec: number): Promise<RateLimitResult> {
    try {
      const res = (await this.redis.eval(
        ATOMIC_FIXED_WINDOW_LUA,
        1,
        key,
        windowSec,
        maxLimit
      )) as [number, number];
      return res[0] === 1
        ? { allowed: true }
        : {
            allowed: false,
            status: 429,
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfterSeconds: Math.max(1, Number(res[1]) || 60),
          };
    } catch {
      return { allowed: false, status: 503, code: 'SERVICE_UNAVAILABLE' };
    }
  }
}
