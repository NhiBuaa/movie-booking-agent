import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  startConfiguredIdentityRuntime,
  type StartedIdentityRuntime,
} from '../../src/runtime.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import { VerifyOtpUseCase } from '../../src/application/verify-otp.usecase.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';
import {
  startIsolatedIdentityEnvironment,
  type IsolatedIdentityEnv,
} from '../helpers/environment.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T032 — Anti-Enumeration Parity (H1 neutral 400 vs 503 pre-branch, syntax 0-burn, 10/email quota)', () => {
  let env: IsolatedIdentityEnv;
  let runtime: StartedIdentityRuntime;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    runtime = await startConfiguredIdentityRuntime({
      NODE_ENV: 'test',
      IDENTITY_BASE_URL: 'http://127.0.0.1:0',
      IDENTITY_BIND_HOST: '127.0.0.1',
      IDENTITY_PORT: '0',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test_better_auth_secret_at_least_32_characters_ok',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test_rate_limit_hmac_secret_32_characters_ok',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_PROXY_CIDRS: '127.0.0.0/8,::1/128',
      PASSWORD_RECOVERY_OTP_HMAC_KEYS: 'otp-k1:test_otp_hmac_secret_v1_at_least_32_chars_ok',
      PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: 'otp-k1',
      CLAIM_CHECK_ENCRYPTION_KEYS: 'cc-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      CLAIM_CHECK_ACTIVE_KEY_VERSION: 'cc-v1',
      IDENTITY_EMAIL_HMAC_KEY: 'test_email_hmac_secret_at_least_32_characters_ok',
      IDENTITY_GRANT_HMAC_KEY: 'test_grant_hmac_secret_at_least_32_characters_ok',
      EDGE_PROXY_HMAC_SECRET: 'test_edge_proxy_hmac_secret_at_least_32_chars_ok',
      INTERNAL_SERVICE_KEYS:
        'web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars,cinema-core:test_core_service_key_min_24_chars',
      INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
      IDENTITY_REQUIRE_MTLS: 'false',
      CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
    });
  }, 60_000);

  afterAll(async () => {
    await runtime?.close();
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, password_recovery_verify_intakes, password_recovery_intake_requests, password_recovery_reset_grants, password_recovery_claim_check_payloads, accounts, verifications, users RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  async function seedAccount(email: string, status: 'ACTIVE' | 'LOCKED' | 'DELETED') {
    const uid = generateUUIDv7();
    const hash = await hashNewCustomerPassword('StrongPassword2026!');
    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status) VALUES ($1::uuid, 'User', $2::text, true, $3::text)`,
      [uid, email, status]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash) VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, hash]
    );
    return uid;
  }

  it('produces identical HTTP responses across ACTIVE, LOCKED, DELETED, and non-existent emails on request/resend/verify-otp', async () => {
    const activeEmail = 'active.parity@example.com';
    const lockedEmail = 'locked.parity@example.com';
    const deletedEmail = 'deleted.parity@example.com';
    const missingEmail = 'nonexistent.parity@example.com';

    const activeUid = await seedAccount(activeEmail, 'ACTIVE');
    await seedAccount(lockedEmail, 'LOCKED');
    await seedAccount(deletedEmail, 'DELETED');

    const headers = {
      'content-type': 'application/json',
      'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
      'x-service-principal': 'web-bff',
      'x-original-client-ip': '203.0.113.77',
    };

    // Step 1 parity across all 4 account states
    const step1Bodies: unknown[] = [];
    for (const email of [activeEmail, lockedEmail, deletedEmail, missingEmail]) {
      const r = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/request`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email }),
      });
      expect(r.status).toBe(200);
      step1Bodies.push(await r.json());
    }
    expect(step1Bodies[0]).toEqual(step1Bodies[1]);
    expect(step1Bodies[1]).toEqual(step1Bodies[2]);
    expect(step1Bodies[2]).toEqual(step1Bodies[3]);

    // Resend within 60s -> 429 cooldown across BOTH active and missing email
    for (const email of [activeEmail, missingEmail]) {
      const cd = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/resend`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email }),
      });
      expect(cd.status).toBe(429);
      expect(Number(cd.headers.get('retry-after'))).toBeGreaterThan(0);
    }

    // Mint OTP for active user via Pha B
    await runtime.intakeProcessor!.processBatch(10);

    // Invalid OTP syntax does NOT burn attempt_count
    const badSyntax = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: activeEmail, otpCode: '01ab45' }),
    });
    expect(badSyntax.status).toBe(400);
    expect((await badSyntax.json()) as { code: string }).toMatchObject({ code: 'INVALID_OTP_FORMAT' });
    const verifAfterSyntax = await env.pool.query<{ attempt_count: number }>(
      `SELECT attempt_count FROM verifications WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET'`,
      [activeUid]
    );
    expect(verifAfterSyntax.rows[0]!.attempt_count).toBe(0);

    // Step 2 parity: wrong OTP on ACTIVE vs LOCKED vs DELETED vs missing returns IDENTICAL 400 INVALID_OR_EXPIRED_OTP
    const step2Bodies: unknown[] = [];
    for (const email of [activeEmail, lockedEmail, deletedEmail, missingEmail]) {
      const v = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, otpCode: '999999' }),
      });
      expect(v.status).toBe(400);
      step2Bodies.push(await v.json());
    }
    expect(step2Bodies[0]).toEqual(step2Bodies[1]);
    expect(step2Bodies[1]).toEqual(step2Bodies[2]);
    expect(step2Bodies[2]).toEqual(step2Bodies[3]);

    // 10/email quota fires uniformly on unknown email too!
    for (let i = 0; i < 9; i += 1) {
      await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
        method: 'POST',
        headers: { ...headers, 'x-original-client-ip': `198.51.100.${i + 1}` },
        body: JSON.stringify({ email: missingEmail, otpCode: '999999' }),
      });
    }
    const overEmailQuota = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
      method: 'POST',
      headers: { ...headers, 'x-original-client-ip': '198.51.100.99' },
      body: JSON.stringify({ email: missingEmail, otpCode: '999999' }),
    });
    expect(overEmailQuota.status).toBe(429);
  });

  it('H1 parity: post-branch DB/ACK fault returns neutral 400 INVALID_OR_EXPIRED_OTP + QUARANTINED marker while pre-branch Redis outage returns 503', async () => {
    const email = 'h1.postbranch@example.com';
    const uid = await seedAccount(email, 'ACTIVE');
    const limiter = new PasswordRecoveryRedisRateLimiter(
      env.redis,
      runtime.recoveryConfig!.emailHmacKey
    );

    // Seed pending OTP
    const { IdentityIntakeProcessor } = await import('../../src/application/identity-intake.processor.ts');
    const proc = new IdentityIntakeProcessor({
      pool: env.pool,
      recoveryConfig: runtime.recoveryConfig!,
      drawCandidateOtp: () => '012345',
    });
    await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-service-principal': 'web-bff',
        'x-original-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({ email }),
    });
    await proc.processBatch(5);

    const faultyUseCase = new VerifyOtpUseCase(env.pool, runtime.recoveryConfig!, limiter, {
      onBeforeTxBCommit: async () => {
        throw new Error('SIMULATED_TX_B_COMMIT_ACK_LOST');
      },
    });

    const postBranchRes = await faultyUseCase.execute({
      rawBody: { email, otpCode: '999999' },
      clientIp: '203.0.113.50',
      requestId: 'req-h1-fault-1',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(postBranchRes.ok).toBe(false);
    expect(postBranchRes.status).toBe(400);
    if (!postBranchRes.ok) {
      expect(postBranchRes.code).toBe('INVALID_OR_EXPIRED_OTP');
    }

    // Marker persisted QUARANTINED in Postgres
    const qRow = await env.pool.query<{ marker_status: string }>(
      `SELECT marker_status FROM password_recovery_verify_intakes WHERE request_id = 'req-h1-fault-1'`
    );
    expect(qRow.rows[0]!.marker_status).toBe('QUARANTINED');

    // Pre-branch Redis outage -> 503 identically across real & nonexistent accounts
    const brokenRedis = { status: 'close', eval: async () => { throw new Error('REDIS_DOWN'); } } as unknown as typeof env.redis;
    const brokenLimiter = new PasswordRecoveryRedisRateLimiter(
      brokenRedis,
      runtime.recoveryConfig!.emailHmacKey
    );
    const preBranchUseCase = new VerifyOtpUseCase(env.pool, runtime.recoveryConfig!, brokenLimiter);
    const resReal = await preBranchUseCase.execute({
      rawBody: { email, otpCode: '012345' },
      clientIp: '203.0.113.51',
      requestId: 'req-pre-1',
      actorSource: 'CUSTOMER_WEB',
    });
    const resGhost = await preBranchUseCase.execute({
      rawBody: { email: 'ghost@example.com', otpCode: '012345' },
      clientIp: '203.0.113.51',
      requestId: 'req-pre-2',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(resReal.status).toBe(503);
    expect(resGhost.status).toBe(503);
    expect(uid).toBeTruthy();
  });
});
