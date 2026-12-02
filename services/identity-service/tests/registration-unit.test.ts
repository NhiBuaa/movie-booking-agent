import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRegistrationBlocklistCache,
  loadRegistrationBlocklist,
  RegistrationBlocklistError,
} from '../src/blocklist.ts';
import { loadIdentityConfig } from '../src/config.ts';
import { createRegisterRateLimiter } from '../src/register-limiter.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import type { SafeAuthLogEntry } from '../src/http-boundary.ts';

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_PORT: '0',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/identity_test',
    IDENTITY_REDIS_URL: 'redis://127.0.0.1:6379/0',
    BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
    IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000,http://localhost:3000',
    IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://,exp://',
    INTERNAL_SERVICE_KEY: 'internal-service-secret-minimum-32-chars!!',
    ...overrides,
  };
}

describe('A-01 (007) Identity blocklist, rate limiter, and IP forwarding boundary', () => {
  afterEach(() => {
    clearRegistrationBlocklistCache();
  });

  it('loads pinned SecLists 100k + Vietnamese blocklist and fails securely on missing/tampered checksum', async () => {
    const blocked = await loadRegistrationBlocklist();
    expect(blocked.has('123456789123456789')).toBe(true);
    expect(blocked.has('chuyentaucuoihe')).toBe(true);
    expect(blocked.has('matkhaucuatoi123')).toBe(true);
    expect(blocked.size).toBeGreaterThan(95_000);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reg-blocklist-fail-'));
    try {
      await expect(loadRegistrationBlocklist({ blocklistDir: tempDir })).rejects.toThrow(
        RegistrationBlocklistError
      );

      await fs.writeFile(path.join(tempDir, 'sample.txt'), 'tamperedpassphrase1\n', 'utf8');
      await fs.writeFile(
        path.join(tempDir, 'manifest.json'),
        JSON.stringify({
          version: '1.0.0',
          files: {
            'sample.txt': {
              sha256: crypto.createHash('sha256').update('original').digest('hex').toUpperCase(),
            },
          },
        }),
        'utf8'
      );

      clearRegistrationBlocklistCache();
      await expect(loadRegistrationBlocklist({ blocklistDir: tempDir })).rejects.toThrow(/SHA-256/);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces 5 requests per 15 minutes per IP in degraded local fallback mode', async () => {
    const limiter = createRegisterRateLimiter({
      hmacSecret: 'test-rate-limit-hmac-secret-32-chars!!',
    });

    const t0 = new Date('2026-11-30T10:00:00.000Z');
    for (let i = 0; i < 5; i += 1) {
      const allowed = await limiter.consumeIpQuota('203.0.113.10', t0);
      expect(allowed.allowed).toBe(true);
      expect(allowed.degraded).toBe(true);
    }

    const blocked = await limiter.consumeIpQuota('203.0.113.10', t0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Different IP stays independent
    expect((await limiter.consumeIpQuota('203.0.113.11', t0)).allowed).toBe(true);

    // Next 15-minute window resets cleanly
    const tNextWindow = new Date(t0.getTime() + 15 * 60 * 1000 + 1000);
    expect((await limiter.consumeIpQuota('203.0.113.10', tNextWindow)).allowed).toBe(true);
  });

  it('enforces internal key & single forwarded IP validation on POST /api/v1/identity/register without leaking secrets', async () => {
    const logs: SafeAuthLogEntry[] = [];
    const seenClientIps: string[] = [];
    const config = loadIdentityConfig(validEnv());

    const server = createIdentityHttpServer({
      config,
      logSink: (entry) => logs.push(entry),
      handlers: {
        registerV1: async (ctx) => {
          seenClientIps.push(ctx.clientIp);
          return new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 });
        },
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Missing internal secret when forwarding X-Original-Client-IP -> 401 UNAUTHORIZED_INTERNAL_CALL
      const missingKeyRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'Content-Type': 'application/json',
          'X-Original-Client-IP': '203.0.113.42',
        },
        body: '{}',
      });
      expect(missingKeyRes.status).toBe(401);
      expect(await missingKeyRes.json()).toMatchObject({
        success: false,
        code: 'UNAUTHORIZED_INTERNAL_CALL',
      });

      // 2. Comma-separated / malformed X-Original-Client-IP -> 400 MALFORMED_FORWARDED_IP
      const badIpRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': config.internalServiceKey!,
          'X-Original-Client-IP': '203.0.113.42, 198.51.100.1',
        },
        body: '{}',
      });
      expect(badIpRes.status).toBe(400);
      expect(await badIpRes.json()).toMatchObject({
        success: false,
        code: 'MALFORMED_FORWARDED_IP',
      });

      // 3. Valid internal BFF call without browser Origin -> 200 and preserves exact client IP
      const validInternalRes = await fetch(`${baseUrl}/api/v1/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': config.internalServiceKey!,
          'X-Original-Client-IP': '2001:db8::42',
        },
        body: '{}',
      });
      expect(validInternalRes.status).toBe(200);
      expect(seenClientIps).toEqual(['2001:db8::42']);

      // Ensure logs contain no sensitive secret values
      expect(JSON.stringify(logs)).not.toContain(config.internalServiceKey!);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
