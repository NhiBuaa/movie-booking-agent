import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadIdentityConfig } from '../../src/config.ts';
import { loadIdentityRecoveryConfig } from '../../src/recovery-config.ts';
import { ClaimCheckCleanupWorker } from '../../src/application/claim-check-cleanup.worker.ts';
import { ConfirmPasswordRecoveryUseCase } from '../../src/application/confirm-password-recovery.usecase.ts';
import { IdentityIntakeProcessor } from '../../src/application/identity-intake.processor.ts';
import { RecoveryIntakeCleanupWorker } from '../../src/application/recovery-intake-cleanup.worker.ts';
import { RequestPasswordRecoveryUseCase } from '../../src/application/request-password-recovery.usecase.ts';
import { VerifyOtpUseCase } from '../../src/application/verify-otp.usecase.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';
import { PasswordBlocklistService } from '../../src/infrastructure/security/password-blocklist.ts';
import { hashPasswordPwd2Nfc } from '../../src/password-hash.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../../src/runtime.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';

describe('T044 — Concurrent Mixed Password Recovery Chaos & Zero PostgreSQL 40P01 Deadlocks', () => {
  let env: IsolatedIdentityEnv;
  let runtime: StartedIdentityRuntime;
  let blocklist: PasswordBlocklistService;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    blocklist = await PasswordBlocklistService.loadAndVerify();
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
      ARGON2_PARALLELISM: '1',
    });
  }, 60_000);

  afterAll(async () => {
    await runtime?.close();
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, password_recovery_verify_intakes, password_recovery_intake_requests, password_recovery_reset_grants, password_recovery_claim_check_payloads, sessions, accounts, verifications, users RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  it('survives concurrent flood of request, resend, intake, verify, confirm, cleanup workers & logins with ZERO 40P01 deadlocks', async () => {
    // Watch PostgreSQL errors/deadlocks through pg_stat_database counters BEFORE and AFTER flood
    const deadlocksBeforeRes = await env.pool.query<{ deadlocks: string }>(
      `SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()`
    );
    const deadlocksBefore = Number(deadlocksBeforeRes.rows[0]?.deadlocks ?? 0);

    const emails = ['chaos.a@example.com', 'chaos.b@example.com', 'chaos.c@example.com'];
    const initialPass = 'ChaosInitialStrongPassword2026!';
    for (const email of emails) {
      const uid = generateUUIDv7();
      await env.pool.query(
        `INSERT INTO users (id, name, email, email_verified, status)
         VALUES ($1::uuid, 'Chaos User', $2::text, true, 'ACTIVE')`,
        [uid, email]
      );
      await env.pool.query(
        `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
         VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
        [generateUUIDv7(), uid, await hashPasswordPwd2Nfc(initialPass, 1)]
      );
    }

    const baseCfg = loadIdentityConfig({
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
    });
    const recCfg = loadIdentityRecoveryConfig({
      NODE_ENV: 'test',
      PASSWORD_RECOVERY_OTP_HMAC_KEYS: 'otp-k1:test_otp_hmac_secret_v1_at_least_32_chars_ok',
      PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: 'otp-k1',
      CLAIM_CHECK_ENCRYPTION_KEYS: 'cc-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      CLAIM_CHECK_ACTIVE_KEY_VERSION: 'cc-v1',
      IDENTITY_EMAIL_HMAC_KEY: 'test_email_hmac_secret_at_least_32_characters_ok',
      IDENTITY_GRANT_HMAC_KEY: 'test_grant_hmac_secret_at_least_32_characters_ok',
      EDGE_PROXY_HMAC_SECRET: 'test_edge_proxy_hmac_secret_at_least_32_chars_ok',
      INTERNAL_SERVICE_KEYS: 'web-bff:test_web_bff_service_key_min_24_chars',
      CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
      ARGON2_PARALLELISM: '1',
    });
    const limiter = new PasswordRecoveryRedisRateLimiter(env.redis, recCfg.emailHmacKey);
    const reqUse = new RequestPasswordRecoveryUseCase(env.pool, recCfg, limiter);
    const verifyUse = new VerifyOtpUseCase(env.pool, recCfg, limiter);
    const confirmUse = new ConfirmPasswordRecoveryUseCase(env.pool, baseCfg, recCfg, limiter, blocklist);
    const proc1 = new IdentityIntakeProcessor({ pool: env.pool, recoveryConfig: recCfg, workerId: 'chaos-w1' });
    const proc2 = new IdentityIntakeProcessor({ pool: env.pool, recoveryConfig: recCfg, workerId: 'chaos-w2' });
    const ccCleanup = new ClaimCheckCleanupWorker(env.pool, 60);
    const intakeCleanup = new RecoveryIntakeCleanupWorker(env.pool);

    // Phase 1 Chaos: Concurrent requests, resends, dual intake workers, cleanup workers, email updates & logins
    const chaosOps: Array<Promise<unknown>> = [];
    for (let i = 0; i < 12; i += 1) {
      const email = emails[i % emails.length]!;
      chaosOps.push(
        reqUse.execute({
          kind: i % 2 === 0 ? 'REQUEST' : 'RESEND',
          rawBody: { email },
          clientIp: `203.0.113.${50 + (i % 20)}`,
          requestId: `chaos-req-${i}`,
          actorSource: 'CUSTOMER_WEB',
        })
      );
      chaosOps.push(
        fetch(`${runtime.baseUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: 'http://127.0.0.1:3000' },
          body: JSON.stringify({ email, password: initialPass, rememberMe: false }),
        })
      );
    }
    chaosOps.push(proc1.processBatch(25));
    chaosOps.push(proc2.processBatch(25));
    chaosOps.push(intakeCleanup.runOnce());
    chaosOps.push(ccCleanup.runOnce());

    const results = await Promise.allSettled(chaosOps);
    const rejectedErrors = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(rejectedErrors).toEqual([]);

    // Drain any remaining accepted intakes then hammer verify + confirm + resend + cleanup + login concurrently
    await proc1.processBatch(50);

    // Issue known grants/OTPs and race confirm vs verify vs resend vs signIn vs cleanup simultaneously
    const phase2Ops: Array<Promise<unknown>> = [];
    for (const email of emails) {
      for (let k = 0; k < 5; k += 1) {
        phase2Ops.push(
          verifyUse.execute({
            rawBody: { email, otpCode: '012345' },
            clientIp: `203.0.113.${10 + k}`,
            requestId: `chaos-ver-${email}-${k}`,
            actorSource: 'CUSTOMER_WEB',
          })
        );
        phase2Ops.push(
          reqUse.execute({
            kind: 'RESEND',
            rawBody: { email },
            clientIp: `203.0.113.${10 + k}`,
            requestId: `chaos-res2-${email}-${k}`,
            actorSource: 'CUSTOMER_WEB',
          })
        );
        phase2Ops.push(
          confirmUse.execute({
            rawBody: {
              resetGrantToken: `rgt_race_${email}_${k}`,
              newPassword: 'ChaosStrongUpdatedPwd2026!',
              confirmPassword: 'ChaosStrongUpdatedPwd2026!',
            },
            clientIp: `203.0.113.${10 + k}`,
            requestId: `chaos-conf-${email}-${k}`,
            actorSource: 'CUSTOMER_WEB',
            cookieHeader: null,
            authorizationHeader: null,
          })
        );
      }
    }
    phase2Ops.push(proc1.processBatch(50));
    phase2Ops.push(proc2.processBatch(50));
    phase2Ops.push(intakeCleanup.runOnce());
    phase2Ops.push(ccCleanup.runOnce());

    const phase2Res = await Promise.allSettled(phase2Ops);
    expect(phase2Res.filter((r) => r.status === 'rejected')).toEqual([]);

    // Confirm ZERO PostgreSQL deadlocks (SQLSTATE 40P01) recorded across the entire chaos run
    await new Promise((r) => setTimeout(r, 100));
    const deadlocksAfterRes = await env.pool.query<{ deadlocks: string }>(
      `SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()`
    );
    const deadlocksAfter = Number(deadlocksAfterRes.rows[0]?.deadlocks ?? 0);
    expect(deadlocksAfter - deadlocksBefore).toBe(0);
  }, 45_000);
});
