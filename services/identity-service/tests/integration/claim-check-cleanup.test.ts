import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';
import { ClaimCheckCleanupWorker } from '../../src/application/claim-check-cleanup.worker.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../../src/runtime.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T030 — ClaimCheckCleanupWorker (+60m retention ceiling, 410 vs 404 CLAIM_PURGED_OR_UNKNOWN, A-02/A-04 isolation)', () => {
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
      INTERNAL_SERVICE_KEYS: 'web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars,cinema-core:test_core_service_key_min_24_chars',
      INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
      IDENTITY_REQUIRE_MTLS: 'false',
      CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
      CLAIM_CHECK_METADATA_RETENTION_AFTER_EXPIRY_MINUTES: '60',
    });
  }, 60_000);

  afterAll(async () => {
    await runtime?.close();
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(`TRUNCATE TABLE password_recovery_claim_check_payloads, verifications, users RESTART IDENTITY CASCADE`);
  });

  it('wipes expired PASSWORD_RESET ciphertexts while isolating A-02/A-04 and purges metadata after +60m', async () => {
    const userId = generateUUIDv7();
    const verifId = generateUUIDv7();
    const recentExpiredClaim = generateUUIDv7();
    const oldPurgeClaim = generateUUIDv7();
    const a04Claim = generateUUIDv7();

    await env.pool.query(
      `INSERT INTO users (id, name, email, status) VALUES ($1::uuid, 'Cleanup User', 'clean@example.com', 'ACTIVE')`,
      [userId]
    );
    await env.pool.query(
      `INSERT INTO verifications (id, identifier, value, purpose, user_id, target_email, target_email_version, otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, expires_at)
       VALUES ($1::uuid, $2::text, $3::text, 'PASSWORD_RESET', $4::uuid, 'clean@example.com', 1, 'otp-k1', $3::char(64), 0, 5, 'PENDING', clock_timestamp() - interval '2 minutes')`,
      [verifId, `pwd-reset:${userId}`, 'a'.repeat(64), userId]
    );
    await env.pool.query(
      `INSERT INTO password_recovery_claim_check_payloads (id, user_id, reference_id, purpose, status, encrypted_payload, key_version, expires_at)
       VALUES
         ($1::uuid, $4::uuid, $5::uuid, 'PASSWORD_RESET', 'ACTIVE', 'ciphertext_recent', 'cc-v1', clock_timestamp() - interval '2 minutes'),
         ($2::uuid, $4::uuid, $5::uuid, 'PASSWORD_RESET', 'EXPIRED', NULL, 'cc-v1', clock_timestamp() - interval '61 minutes'),
         ($3::uuid, $4::uuid, $5::uuid, 'EMAIL_CHANGE_NEW', 'ACTIVE', 'a04_untouched_cipher', 'cc-v1', clock_timestamp() - interval '120 minutes')`,
      [recentExpiredClaim, oldPurgeClaim, a04Claim, userId, verifId]
    );

    const worker = new ClaimCheckCleanupWorker(env.pool, 60);
    const report = await worker.runOnce();
    expect(report.expiredCipherClearedCount).toBe(1);
    expect(report.purgedMetadataCount).toBe(1);

    // Recent expired claim metadata returns 410 CLAIM_EXPIRED (<= 60m) with ciphertext NULLed
    const res410 = await fetch(`${runtime.baseUrl}/api/v1/internal/claim-check/${recentExpiredClaim}`, {
      headers: {
        'x-internal-service-key': 'test_notif_service_key_min_24_chars',
        'x-service-principal': 'notification-service',
      },
    });
    expect(res410.status).toBe(410);

    // Purged (> +60m) returns structured JSON 404 CLAIM_PURGED_OR_UNKNOWN
    const res404 = await fetch(`${runtime.baseUrl}/api/v1/internal/claim-check/${oldPurgeClaim}`, {
      headers: {
        'x-internal-service-key': 'test_notif_service_key_min_24_chars',
        'x-service-principal': 'notification-service',
      },
    });
    expect(res404.status).toBe(404);
    expect(await res404.json()).toMatchObject({ code: 'CLAIM_PURGED_OR_UNKNOWN' });

    // A-04 Claim Check untouched!
    const a04Row = await env.pool.query<{ status: string; encrypted_payload: string | null }>(
      `SELECT status, encrypted_payload FROM password_recovery_claim_check_payloads WHERE id = $1::uuid`,
      [a04Claim]
    );
    expect(a04Row.rows[0]).toEqual({ status: 'ACTIVE', encrypted_payload: 'a04_untouched_cipher' });
  });
});
