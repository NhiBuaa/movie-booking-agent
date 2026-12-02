import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RequestPasswordRecoveryUseCase } from '../../src/application/request-password-recovery.usecase.ts';
import { IdentityIntakeProcessor } from '../../src/application/identity-intake.processor.ts';
import { reconcileVerifyIntakes, VerifyOtpUseCase } from '../../src/application/verify-otp.usecase.ts';
import { ConfirmPasswordRecoveryUseCase } from '../../src/application/confirm-password-recovery.usecase.ts';
import { loadIdentityConfig, type IdentityConfig } from '../../src/config.ts';
import { loadIdentityRecoveryConfig, type IdentityRecoveryConfig } from '../../src/recovery-config.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';
import { PasswordBlocklistService } from '../../src/infrastructure/security/password-blocklist.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T032 — R2 5 Isolated Failure Fixtures, R7 Deterministic Dedup (Request & Resend), SUPERSEDED, E1->E2->E1 & Q4', () => {
  let env: IsolatedIdentityEnv;
  let baseConfig: IdentityConfig;
  let recoveryConfig: IdentityRecoveryConfig;
  let limiter: PasswordRecoveryRedisRateLimiter;
  let blocklist: PasswordBlocklistService;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    const rawEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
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
      INTERNAL_SERVICE_KEYS: 'web-bff:test_web_bff_service_key_min_24_chars',
      CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
    };
    baseConfig = loadIdentityConfig(rawEnv);
    recoveryConfig = loadIdentityRecoveryConfig(rawEnv);
    limiter = new PasswordRecoveryRedisRateLimiter(env.redis, recoveryConfig.emailHmacKey);
    blocklist = await PasswordBlocklistService.loadAndVerify();
  }, 60_000);

  afterAll(async () => {
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, password_recovery_verify_intakes, password_recovery_intake_requests, password_recovery_reset_grants, password_recovery_claim_check_payloads, accounts, verifications, users RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  async function seedUserAndOtp(email: string, otpCode = '012345') {
    const uid = generateUUIDv7();
    const passHash = await hashNewCustomerPassword('RaceTestPassword2026!');
    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status) VALUES ($1::uuid, 'Race User', $2::text, true, 'ACTIVE')`,
      [uid, email]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash) VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, passHash]
    );
    const reqUse = new RequestPasswordRecoveryUseCase(env.pool, recoveryConfig, limiter);
    await reqUse.execute({
      kind: 'REQUEST',
      rawBody: { email },
      clientIp: '203.0.113.10',
      requestId: `req-${generateUUIDv7()}`,
      actorSource: 'CUSTOMER_WEB',
    });
    const proc = new IdentityIntakeProcessor({
      pool: env.pool,
      recoveryConfig,
      drawCandidateOtp: () => otpCode,
    });
    await proc.processBatch(5);
    const vRes = await env.pool.query<{ id: string }>(
      `SELECT id FROM verifications WHERE user_id = $1::uuid AND purpose = 'PASSWORD_RESET' AND status = 'PENDING'`,
      [uid]
    );
    return { uid, verifId: vRes.rows[0]!.id };
  }

  it('covers all 5 R2 isolated failure fixtures (Tx B rollback, Redis TTL expiry after restart, SAVEPOINT audit_denial, and reconcile)', async () => {
    // Fixtures 1 & 3 & 4: Rollback/lost ACK after Tx A2 holds PROCESSING_OTP/QUARANTINED even AFTER flushing Redis!
    const email1 = 'r2.quarantine@example.com';
    const { uid: uid1, verifId: verifId1 } = await seedUserAndOtp(email1, '012345');

    await env.pool.query(`UPDATE verifications SET attempt_count = 4 WHERE id = $1::uuid`, [verifId1]);
    const failingAttempt5 = new VerifyOtpUseCase(env.pool, recoveryConfig, limiter, {
      onBeforeTxBCommit: async () => {
        throw new Error('DB_WRITE_FAILED_AFTER_TX_A2');
      },
    });

    const f1Res = await failingAttempt5.execute({
      rawBody: { email: email1, otpCode: '999999' },
      clientIp: '203.0.113.11',
      requestId: 'r2-req-fail-5',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(f1Res.status).toBe(400);

    // Flush ALL Redis keys (simulates Redis restart / TTL expiry): Postgres QUARANTINED marker STILL blocks correct OTP!
    await env.redis.flushdb();
    const healthyVerify = new VerifyOtpUseCase(env.pool, recoveryConfig, limiter);
    const blockedAfterRedisFlush = await healthyVerify.execute({
      rawBody: { email: email1, otpCode: '012345' },
      clientIp: '203.0.113.12',
      requestId: 'r2-req-after-flush',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(blockedAfterRedisFlush.status).toBe(400);

    // Reconcile marks verifId1 REVOKED ATTEMPT_TRACKING_UNCERTAIN + Claim Check REVOKED NULL
    const recon = await reconcileVerifyIntakes(env.pool);
    expect(recon.reconciledUncertainCount).toBe(1);
    const vPostRecon = await env.pool.query<{ status: string; revocation_reason: string }>(
      `SELECT status, revocation_reason FROM verifications WHERE id = $1::uuid`,
      [verifId1]
    );
    expect(vPostRecon.rows[0]).toEqual({
      status: 'REVOKED',
      revocation_reason: 'ATTEMPT_TRACKING_UNCERTAIN',
    });

    // Fixture 5 + SAVEPOINT audit_denial: 4 wrong attempts (even with audit failure!) -> 5th correct OTP still succeeds!
    const email2 = 'r2.savepoint@example.com';
    const { verifId: verifId2 } = await seedUserAndOtp(email2, '012345');
    const auditFailingVerify = new VerifyOtpUseCase(env.pool, recoveryConfig, limiter, {
      onBeforeAuditDenialInsert: async () => {
        throw new Error('AUDIT_INSERT_FAIL_INSIDE_SAVEPOINT');
      },
    });
    for (let i = 0; i < 4; i += 1) {
      const wr = await auditFailingVerify.execute({
        rawBody: { email: email2, otpCode: '999999' },
        clientIp: '203.0.113.13',
        requestId: `sp-wrong-${i}`,
        actorSource: 'CUSTOMER_WEB',
      });
      expect(wr.status).toBe(400);
    }
    const vCount = await env.pool.query<{ attempt_count: number; status: string }>(
      `SELECT attempt_count, status FROM verifications WHERE id = $1::uuid`,
      [verifId2]
    );
    expect(vCount.rows[0]).toEqual({ attempt_count: 4, status: 'PENDING' });

    const fifthCorrectRes = await healthyVerify.execute({
      rawBody: { email: email2, otpCode: '012345' },
      clientIp: '203.0.113.14',
      requestId: 'sp-correct-5',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(fifthCorrectRes.status).toBe(200);
    expect(uid1).toBeTruthy();
  });

  it('enforces R7 deterministic OTP dedup across request & resend, SUPERSEDED invariants, E1->E2->E1 trigger & Q4 post-unlock guard', async () => {
    const email = 'r7.dedup@example.com';
    const { uid, verifId: firstVerifId } = await seedUserAndOtp(email, '012345');

    // Clear 60s Redis cooldown and resend -> #1 draw collides ('012345'), #2 succeeds ('654321')!
    await env.redis.flushdb();
    const reqUse = new RequestPasswordRecoveryUseCase(env.pool, recoveryConfig, limiter);
    await reqUse.execute({
      kind: 'RESEND',
      rawBody: { email },
      clientIp: '203.0.113.20',
      requestId: 'r7-resend-1',
      actorSource: 'CUSTOMER_WEB',
    });

    const draws = ['012345', '654321'];
    let idx = 0;
    const procR7 = new IdentityIntakeProcessor({
      pool: env.pool,
      recoveryConfig,
      drawCandidateOtp: () => draws[idx++] ?? '654321',
    });
    const procRes1 = await procR7.processBatch(5);
    expect(procRes1.issuedCount).toBe(1);
    expect(idx).toBe(2);

    // Old OTP must be SUPERSEDED, and exhausting 8 collision draws keeps '654321' intact!
    const firstState = await env.pool.query<{ status: string }>(
      `SELECT status FROM verifications WHERE id = $1::uuid`,
      [firstVerifId]
    );
    expect(firstState.rows[0]!.status).toBe('SUPERSEDED');

    await env.redis.flushdb();
    await reqUse.execute({
      kind: 'RESEND',
      rawBody: { email },
      clientIp: '203.0.113.21',
      requestId: 'r7-resend-exhaust',
      actorSource: 'CUSTOMER_WEB',
    });
    const procExhaust = new IdentityIntakeProcessor({
      pool: env.pool,
      recoveryConfig,
      drawCandidateOtp: () => '654321',
    });
    const resExhaust = await procExhaust.processBatch(5);
    expect(resExhaust.failedTerminalCount).toBe(1);

    // Verify '654321' is STILL PENDING & verifies cleanly!
    const verifyOk = await new VerifyOtpUseCase(env.pool, recoveryConfig, limiter).execute({
      rawBody: { email, otpCode: '654321' },
      clientIp: '203.0.113.22',
      requestId: 'r7-verify-ok',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(verifyOk.ok).toBe(true);
    if (!verifyOk.ok) return;

    // A-04 E1 -> E2 -> E1 email_version trigger bumps 1 -> 2 -> 3 & blocks confirm grant
    await env.pool.query(`UPDATE users SET email = 'temp.e2@example.com' WHERE id = $1::uuid`, [uid]);
    await env.pool.query(`UPDATE users SET email = $2::text WHERE id = $1::uuid`, [uid, email]);

    const confirmAfterEmailChange = await new ConfirmPasswordRecoveryUseCase(
      env.pool,
      baseConfig,
      recoveryConfig,
      limiter,
      blocklist
    ).execute({
      rawBody: {
        resetGrantToken: verifyOk.body.resetGrantToken,
        newPassword: 'BrandNewStrongPassword2026!',
        confirmPassword: 'BrandNewStrongPassword2026!',
      },
      clientIp: '203.0.113.22',
      requestId: 'confirm-email-v3',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(confirmAfterEmailChange.ok).toBe(false);
    expect(confirmAfterEmailChange.status).toBe(400);
    if (!confirmAfterEmailChange.ok) {
      expect(confirmAfterEmailChange.code).toBe('INVALID_OR_EXPIRED_RESET_GRANT');
    }

    // Q4 Post-unlock guard: issue fresh OTP, then set security_locked_at > issued_at + restore ACTIVE -> rejected!
    const { uid: uidQ4, verifId: verifQ4 } = await seedUserAndOtp('q4.unlock@example.com', '000999');
    await env.pool.query(
      `UPDATE verifications SET issued_at = clock_timestamp() - interval '2 minutes' WHERE id = $1::uuid`,
      [verifQ4]
    );
    await env.pool.query(
      `UPDATE users SET security_locked_at = clock_timestamp() - interval '1 minute', status = 'ACTIVE' WHERE id = $1::uuid`,
      [uidQ4]
    );
    const verifyPreLockOtp = await new VerifyOtpUseCase(env.pool, recoveryConfig, limiter).execute({
      rawBody: { email: 'q4.unlock@example.com', otpCode: '000999' },
      clientIp: '203.0.113.23',
      requestId: 'q4-verify',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(verifyPreLockOtp.status).toBe(400);
  });
});
