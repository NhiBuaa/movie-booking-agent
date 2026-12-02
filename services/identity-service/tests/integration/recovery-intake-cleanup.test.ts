import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';
import { RecoveryIntakeCleanupWorker } from '../../src/application/recovery-intake-cleanup.worker.ts';
import { IdentityIntakeProcessor } from '../../src/application/identity-intake.processor.ts';
import { loadIdentityRecoveryConfig } from '../../src/recovery-config.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T030 — RecoveryIntakeCleanupWorker R10 (both intake_requests & verify_intakes isolation)', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
  }, 60_000);

  afterAll(async () => {
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE password_recovery_verify_intakes, password_recovery_intake_requests, verifications, users RESTART IDENTITY CASCADE`
    );
  });

  it('expires overdue intake_requests idempotently, stops late Pha B safely, and NEVER purges R2 protected verify_intakes', async () => {
    const userId = generateUUIDv7();
    const pendingVerifId = generateUUIDv7();
    const consumedVerifId = generateUUIDv7();

    await env.pool.query(
      `INSERT INTO users (id, name, email, status) VALUES ($1::uuid, 'Intake User', 'intake@example.com', 'ACTIVE')`,
      [userId]
    );
    await env.pool.query(
      `INSERT INTO verifications (id, identifier, value, purpose, user_id, target_email, target_email_version, otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, expires_at)
       VALUES
         ($1::uuid, $3::text, $4::text, 'PASSWORD_RESET', $5::uuid, 'intake@example.com', 1, 'otp-k1', $4::char(64), 0, 5, 'PENDING', clock_timestamp() + interval '10 minutes'),
         ($2::uuid, $3::text, $4::text, 'PASSWORD_RESET', $5::uuid, 'intake@example.com', 1, 'otp-k1', $4::char(64), 0, 5, 'CONSUMED', clock_timestamp() - interval '10 minutes')`,
      [pendingVerifId, consumedVerifId, `pwd-reset:${userId}`, 'c'.repeat(64), userId]
    );

    const expiredAcceptedId = generateUUIDv7();
    const expiredProcessingId = generateUUIDv7();
    const freshAcceptedId = generateUUIDv7();

    await env.pool.query(
      `INSERT INTO password_recovery_intake_requests (id, request_kind, email_hmac, encrypted_email, key_version, request_id, actor_scope, status, expires_at)
       VALUES
         ($1::uuid, 'REQUEST', $4::char(64), 'enc_expired_1', 'cc-v1', 'req-exp-1', 'ACT-GUEST/CUSTOMER_WEB', 'ACCEPTED', clock_timestamp() - interval '1 minute'),
         ($2::uuid, 'RESEND', $4::char(64), 'enc_expired_2', 'cc-v1', 'req-exp-2', 'ACT-GUEST/CUSTOMER_WEB', 'PROCESSING', clock_timestamp() - interval '2 minutes'),
         ($3::uuid, 'REQUEST', $4::char(64), 'enc_fresh_3', 'cc-v1', 'req-fresh-3', 'ACT-GUEST/CUSTOMER_WEB', 'ACCEPTED', clock_timestamp() + interval '10 minutes')`,
      [expiredAcceptedId, expiredProcessingId, freshAcceptedId, 'd'.repeat(64)]
    );

    // 4 cases on password_recovery_verify_intakes:
    // (a) Active PROCESSING_OTP (expires +10m on PENDING non-expired OTP) -> PROTECTED while owner works (R2)
    // (b) QUARANTINED expired (orphaned, no verif) -> RECONCILED to RESOLVED and PURGED per retention!
    // (c) RESOLVED expired pointing to STILL-PENDING non-expired OTP -> PROTECTED (R10)
    // (d) RESOLVED expired pointing to CONSUMED/finished OTP -> PURGEABLE
    await env.pool.query(
      `INSERT INTO password_recovery_verify_intakes (id, request_id, email_hmac, canonical_ip_hmac, verification_id, user_id, marker_status, resolution_outcome, expires_at)
       VALUES
         ($1::uuid, 'vi-proc', $5::char(64), $5::char(64), $6::uuid, $8::uuid, 'PROCESSING_OTP', NULL, clock_timestamp() + interval '10 minutes'),
         ($2::uuid, 'vi-quar', $5::char(64), $5::char(64), NULL, NULL, 'QUARANTINED', NULL, clock_timestamp() - interval '5 minutes'),
         ($3::uuid, 'vi-res-pending', $5::char(64), $5::char(64), $6::uuid, $8::uuid, 'RESOLVED', 'REJECTED_NON_ATTEMPT_CAUSE', clock_timestamp() - interval '5 minutes'),
         ($4::uuid, 'vi-res-done', $5::char(64), $5::char(64), $7::uuid, $8::uuid, 'RESOLVED', 'OTP_VERIFIED_GRANT_ISSUED', clock_timestamp() - interval '5 minutes')`,
      [
        generateUUIDv7(),
        generateUUIDv7(),
        generateUUIDv7(),
        generateUUIDv7(),
        'e'.repeat(64),
        pendingVerifId,
        consumedVerifId,
        userId,
      ]
    );

    const worker = new RecoveryIntakeCleanupWorker(env.pool);
    const r1 = await worker.runOnce();
    expect(r1.expiredIntakeRequestsCount).toBe(2);
    expect(r1.reconciledExpiredCount).toBe(1);
    expect(r1.purgedVerifyIntakesCount).toBe(2); // vi-res-done + reconciled vi-quar

    // Idempotent second run changes 0 rows
    const r2 = await worker.runOnce();
    expect(r2).toEqual({
      reconciledUncertainCount: 0,
      reconciledExpiredCount: 0,
      expiredIntakeRequestsCount: 0,
      purgedVerifyIntakesCount: 0,
    });

    const reqRows = await env.pool.query<{ id: string; status: string; encrypted_email: string | null }>(
      `SELECT id, status, encrypted_email FROM password_recovery_intake_requests WHERE id = ANY($1::uuid[])`,
      [[expiredAcceptedId, expiredProcessingId]]
    );
    for (const row of reqRows.rows) {
      expect(row.status).toBe('EXPIRED');
      expect(row.encrypted_email).toBeNull();
    }

    const survivingVerify = await env.pool.query<{ request_id: string; marker_status: string }>(
      `SELECT request_id, marker_status FROM password_recovery_verify_intakes ORDER BY request_id`
    );
    expect(survivingVerify.rows).toEqual([
      { request_id: 'vi-proc', marker_status: 'PROCESSING_OTP' },
      { request_id: 'vi-res-pending', marker_status: 'RESOLVED' },
    ]);

    // Verify Pha B processor seeing EXPIRED row stops without issuing OTP
    const cfg = loadIdentityRecoveryConfig({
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
    });
    const proc = new IdentityIntakeProcessor({ pool: env.pool, recoveryConfig: cfg });
    // Even if expired row somehow lacked worker run, Pha B skips expires_at <= clock_timestamp()
    const procRes = await proc.processBatch(10);
    expect(procRes.claimedCount).toBe(1); // only freshAcceptedId
  });
});
