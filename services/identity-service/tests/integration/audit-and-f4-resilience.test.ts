import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadIdentityConfig } from '../../src/config.ts';
import { loadIdentityRecoveryConfig } from '../../src/recovery-config.ts';
import { ConfirmPasswordRecoveryUseCase } from '../../src/application/confirm-password-recovery.usecase.ts';
import { AuditOutboxRelayWorker } from '../../src/application/outbox-retention.worker.ts';
import { RequestPasswordRecoveryUseCase } from '../../src/application/request-password-recovery.usecase.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';
import { PasswordBlocklistService } from '../../src/infrastructure/security/password-blocklist.ts';
import { hashResetGrantToken } from '../../src/infrastructure/crypto/reset-token.ts';
import { hashPasswordPwd2Nfc } from '../../src/password-hash.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';

describe('T037 — AUD-03 Mandatory Rollback, Audit Relay & Identity F4 Fault Resilience', () => {
  let env: IsolatedIdentityEnv;
  let blocklist: PasswordBlocklistService;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    blocklist = await PasswordBlocklistService.loadAndVerify();
  }, 60_000);

  afterAll(async () => {
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, password_recovery_verify_intakes, password_recovery_intake_requests, password_recovery_reset_grants, password_recovery_claim_check_payloads, sessions, accounts, verifications, users RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  it('rolls back entire Step 3 password update, session revocation & epoch bump when AUD-03 audit insert fails', async () => {
    const uid = generateUUIDv7();
    const verifId = generateUUIDv7();
    const grantId = generateUUIDv7();
    const sid = generateUUIDv7();
    const rawGrant = `rgt_${generateUUIDv7().replace(/-/g, '')}`;
    const oldHash = await hashPasswordPwd2Nfc('InitialPasswordBeforeAuditFail!', 1);

    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
       VALUES ($1::uuid, 'Audit User', 'audit.fail@example.com', true, 'ACTIVE', 1)`,
      [uid]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, oldHash]
    );
    await env.pool.query(
      `INSERT INTO sessions (id, user_id, token, mode, expires_at, last_activity_at, idle_expires_at, absolute_expires_at)
       VALUES ($1::uuid, $2::uuid, 'sess-tok-1', 'STANDARD', now() + interval '1 hour', now(), now() + interval '1 hour', now() + interval '12 hours')`,
      [sid, uid]
    );
    await env.pool.query(
      `INSERT INTO verifications (
         id, user_id, identifier, purpose, target_email, target_email_version,
         value, otp_hmac_key_id, otp_hmac, attempt_count, status, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, 'audit.fail@example.com', 'PASSWORD_RESET', 'audit.fail@example.com', 1,
         'hmac', 'otp-k1', repeat('b', 64), 1, 'CONSUMED', clock_timestamp() + interval '10 minutes'
       )`,
      [verifId, uid]
    );
    await env.pool.query(
      `INSERT INTO password_recovery_reset_grants (
         id, user_id, otp_verification_id, grant_token_hash, target_email, target_email_version, status, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::char(64), 'audit.fail@example.com', 1, 'ACTIVE', clock_timestamp() + interval '5 minutes'
       )`,
      [grantId, uid, verifId, hashResetGrantToken(rawGrant)]
    );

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

    const failingAuditConfirm = new ConfirmPasswordRecoveryUseCase(
      env.pool,
      baseCfg,
      recCfg,
      limiter,
      blocklist,
      {
        onBeforeAuditInsert: async () => {
          throw new Error('AUD-03_AUDIT_SINK_FAILURE');
        },
      }
    );

    const res = await failingAuditConfirm.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: 'BrandNewPasswordShouldRollback2026!',
        confirmPassword: 'BrandNewPasswordShouldRollback2026!',
      },
      clientIp: '203.0.113.30',
      requestId: 'req-aud03-rollback',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });

    expect(res.status).toBe(503);
    if (!res.ok) expect(res.code).toBe('SERVICE_UNAVAILABLE');

    // Verify full atomic rollback: password hash untouched, epoch unchanged, session intact, grant ACTIVE, 0 outbox/audit rows
    const accAfter = await env.pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM accounts WHERE user_id = $1::uuid`,
      [uid]
    );
    expect(accAfter.rows[0]?.password_hash).toBe(oldHash);

    const usrAfter = await env.pool.query<{ session_epoch: number }>(
      `SELECT session_epoch FROM users WHERE id = $1::uuid`,
      [uid]
    );
    expect(usrAfter.rows[0]?.session_epoch).toBe(1);

    const sessAfter = await env.pool.query(`SELECT id FROM sessions WHERE id = $1::uuid`, [sid]);
    expect(sessAfter.rowCount).toBe(1);

    const grantAfter = await env.pool.query<{ status: string }>(
      `SELECT status FROM password_recovery_reset_grants WHERE id = $1::uuid`,
      [grantId]
    );
    expect(grantAfter.rows[0]?.status).toBe('ACTIVE');

    const outboxAfter = await env.pool.query(`SELECT id FROM outbox_events WHERE aggregate_id = $1::uuid`, [uid]);
    expect(outboxAfter.rowCount).toBe(0);
  });

  it('forwards PENDING password_recovery_audit_outbox_events without dropping on transient failure and purges expired rows after retention', async () => {
    const idPending = generateUUIDv7();
    const idExpired = generateUUIDv7();

    await env.pool.query(
      `INSERT INTO password_recovery_audit_outbox_events (
         id, event_type, request_id, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code, expires_at
       ) VALUES
         ($1::uuid, 'PASSWORD_RESET_REQUESTED', 'req-relay-1', NULL, 'ACT-GUEST/CUSTOMER_WEB', 'VERIFICATION_OTP', NULL, 'SUCCESS', 'ACCEPTED', clock_timestamp() + interval '30 days'),
         ($2::uuid, 'PASSWORD_RESET_COMPLETED', 'req-expired-1', NULL, 'ACT-GUEST/CUSTOMER_WEB', 'RESET_GRANT', NULL, 'SUCCESS', 'PASSWORD_UPDATED_SESSIONS_REVOKED', clock_timestamp() - interval '1 minute')`,
      [idPending, idExpired]
    );

    const failingWorker = new AuditOutboxRelayWorker(env.pool, async () => {
      throw new Error('AUDIT_SINK_DOWN');
    });
    await expect(failingWorker.runOnce()).rejects.toThrow('AUDIT_SINK_DOWN');

    // Both rows preserved on rollback when forwardBatch throws
    const midCount = await env.pool.query(`SELECT id FROM password_recovery_audit_outbox_events`);
    expect(midCount.rowCount).toBe(2);

    const forwarded: Array<{ eventType: string; requestId: string }> = [];
    const healthyWorker = new AuditOutboxRelayWorker(env.pool, async (events) => {
      for (const e of events) {
        forwarded.push({ eventType: e.eventType, requestId: e.requestId });
      }
    });

    const relayRes = await healthyWorker.runOnce();
    expect(relayRes.forwardedCount).toBe(1);
    expect(relayRes.purgedExpiredCount).toBe(1);
    expect(forwarded).toEqual([{ eventType: 'PASSWORD_RESET_REQUESTED', requestId: 'req-relay-1' }]);

    const remaining = await env.pool.query<{ id: string; delivery_status: string }>(
      `SELECT id, delivery_status FROM password_recovery_audit_outbox_events`
    );
    expect(remaining.rows).toEqual([{ id: idPending, delivery_status: 'FORWARDED' }]);

    // F4: Redis down during Request intake returns clean 503 SERVICE_UNAVAILABLE without throwing unhandled error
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
    const brokenRedis = { eval: async () => { throw new Error('REDIS_DOWN'); } } as unknown as typeof env.redis;
    const reqF4 = new RequestPasswordRecoveryUseCase(
      env.pool,
      recCfg,
      new PasswordRecoveryRedisRateLimiter(brokenRedis, recCfg.emailHmacKey)
    );
    const f4Res = await reqF4.execute({
      kind: 'REQUEST',
      rawBody: { email: 'f4.resilience@example.com' },
      clientIp: '203.0.113.40',
      requestId: 'req-f4-redis-down',
      actorSource: 'CUSTOMER_WEB',
    });
    expect(f4Res.ok).toBe(false);
    expect(f4Res.status).toBe(503);
    if (!f4Res.ok) {
      expect(f4Res.code).toBe('SERVICE_UNAVAILABLE');
    }
  });
});
