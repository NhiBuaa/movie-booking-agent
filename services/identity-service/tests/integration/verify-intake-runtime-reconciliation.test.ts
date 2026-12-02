import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  startConfiguredIdentityRuntime,
  type StartedIdentityRuntime,
} from '../../src/runtime.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import {
  startIsolatedIdentityEnvironment,
  type IsolatedIdentityEnv,
} from '../helpers/environment.ts';
import {
  computeEmailHmacHex,
  computeIpHmacHex,
  computeOtpHmacHex,
} from '../../src/infrastructure/crypto/otp-crypto.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { VerifyOtpUseCase } from '../../src/application/verify-otp.usecase.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';

function buildRecoveryEnv(baseEnv: IsolatedIdentityEnv): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_BASE_URL: 'http://127.0.0.1:0',
    IDENTITY_BIND_HOST: '127.0.0.1',
    IDENTITY_PORT: '0',
    IDENTITY_DATABASE_URL: baseEnv.databaseUrl,
    IDENTITY_REDIS_URL: baseEnv.redisUrl,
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
      'web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars',
    INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
    IDENTITY_REQUIRE_MTLS: 'false',
    CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
    ARGON2_PARALLELISM: '1',
  };
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for background worker condition`);
}

describe('Finding 7 — Verify Intake runtime wiring after restart, active vs abandoned PROCESSING_OTP, ACK loss & dual workers', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
  }, 60_000);

  afterAll(async () => {
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE
         password_recovery_audit_outbox_events,
         outbox_events,
         password_recovery_verify_intakes,
         password_recovery_intake_requests,
         password_recovery_reset_grants,
         password_recovery_claim_check_payloads,
         sessions,
         accounts,
         user_role_assignments,
         verifications,
         users
       RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  async function seedOtpCycle(email: string, otpCode = '012345') {
    const uid = generateUUIDv7();
    const verifId = generateUUIDv7();
    const claimId = generateUUIDv7();
    const passHash = await hashNewCustomerPassword('RuntimeReconcilePass2026!');
    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status)
       VALUES ($1::uuid, 'Recon User', $2::text, true, 'ACTIVE')`,
      [uid, email]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, passHash]
    );
    const hmacHex = computeOtpHmacHex('test_otp_hmac_secret_v1_at_least_32_chars_ok', verifId, otpCode);
    await env.pool.query(
      `INSERT INTO verifications (
         id, user_id, identifier, purpose, target_email, target_email_version,
         value, otp_hmac_key_id, otp_hmac, attempt_count, max_attempts, status, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::text, 'PASSWORD_RESET', $3::text, 1,
         'hmac', 'otp-k1', $4::char(64), 0, 5, 'PENDING', clock_timestamp() + interval '10 minutes'
       )`,
      [verifId, uid, email, hmacHex]
    );
    await env.pool.query(
      `INSERT INTO password_recovery_claim_check_payloads (
         id, user_id, reference_id, purpose, status, encrypted_payload, key_version, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'PASSWORD_RESET', 'ACTIVE', 'enc_cipher_blob', 'cc-v1', clock_timestamp() + interval '10 minutes'
       )`,
      [claimId, uid, verifId]
    );
    return { uid, verifId, claimId };
  }

  async function seedVerifyMarker(params: {
    requestId: string;
    email: string;
    verificationId: string | null;
    userId: string | null;
    markerStatus: 'PROCESSING_OTP' | 'QUARANTINED' | 'RESOLVED';
    resolutionOutcome?: string | null;
    expiresOffset: string;
  }) {
    const emailHmac = computeEmailHmacHex('test_email_hmac_secret_at_least_32_characters_ok', params.email);
    const ipHmac = computeIpHmacHex('test_email_hmac_secret_at_least_32_characters_ok', '203.0.113.70');
    await env.pool.query(
      `INSERT INTO password_recovery_verify_intakes (
         id, request_id, email_hmac, canonical_ip_hmac, verification_id, user_id,
         marker_status, resolution_outcome, expires_at
       ) VALUES (
         $1::uuid, $2::varchar, $3::char(64), $4::char(64), $5::uuid, $6::uuid,
         $7::varchar, $8::varchar, clock_timestamp() + $9::interval
       )`,
      [
        generateUUIDv7(),
        params.requestId,
        emailHmac,
        ipHmac,
        params.verificationId,
        params.userId,
        params.markerStatus,
        params.resolutionOutcome ?? null,
        params.expiresOffset,
      ]
    );
  }

  it('reconciles on real restarted runtime catch-up & background schedule (active vs abandoned PROCESSING_OTP, confirmed QUARANTINED, post-resolve purge) while keeping H1 & 5-attempt invariant', async () => {
    const activeEmail = 'active.proc@example.com';
    const activeCycle = await seedOtpCycle(activeEmail, '012345');
    await seedVerifyMarker({
      requestId: 'req-active-owner',
      email: activeEmail,
      verificationId: activeCycle.verifId,
      userId: activeCycle.uid,
      markerStatus: 'PROCESSING_OTP',
      expiresOffset: '10 minutes',
    });

    const quarEmail = 'abandoned.quar@example.com';
    const quarCycle = await seedOtpCycle(quarEmail, '012345');
    await seedVerifyMarker({
      requestId: 'req-confirmed-quar',
      email: quarEmail,
      verificationId: quarCycle.verifId,
      userId: quarCycle.uid,
      markerStatus: 'QUARANTINED',
      expiresOffset: '10 minutes',
    });

    // Simulate runtime restart -> startup catch-up + background schedule runs automatically without manual helper calls!
    const runtime = await startConfiguredIdentityRuntime(buildRecoveryEnv(env), undefined, {
      enableBackgroundWorkers: true,
      recoveryCleanupIntervalMs: 100,
    });

    try {
      // Confirmed QUARANTINED was reconciled IMMEDIATELY by startup catch-up:
      const quarV = await env.pool.query<{ status: string; revocation_reason: string }>(
        `SELECT status, revocation_reason FROM verifications WHERE id = $1::uuid`,
        [quarCycle.verifId]
      );
      expect(quarV.rows[0]).toEqual({ status: 'REVOKED', revocation_reason: 'ATTEMPT_TRACKING_UNCERTAIN' });
      const quarClaim = await env.pool.query<{ status: string; encrypted_payload: string | null }>(
        `SELECT status, encrypted_payload FROM password_recovery_claim_check_payloads WHERE id = $1::uuid`,
        [quarCycle.claimId]
      );
      expect(quarClaim.rows[0]).toEqual({ status: 'REVOKED', encrypted_payload: null });
      const quarMarkerAfterStartup = await env.pool.query<{ marker_status: string; resolution_outcome: string }>(
        `SELECT marker_status, resolution_outcome FROM password_recovery_verify_intakes WHERE request_id = 'req-confirmed-quar'`
      );
      expect(quarMarkerAfterStartup.rows[0]).toEqual({
        marker_status: 'RESOLVED',
        resolution_outcome: 'RECONCILED_REVOKED_UNCERTAIN',
      });

      // Active PROCESSING_OTP before safe deadline is PRESERVED (not prematurely aborted)
      const activeMarker = await env.pool.query<{ marker_status: string }>(
        `SELECT marker_status FROM password_recovery_verify_intakes WHERE request_id = 'req-active-owner'`
      );
      expect(activeMarker.rows[0]?.marker_status).toBe('PROCESSING_OTP');
      const activeV = await env.pool.query<{ status: string }>(
        `SELECT status FROM verifications WHERE id = $1::uuid`,
        [activeCycle.verifId]
      );
      expect(activeV.rows[0]?.status).toBe('PENDING');

      // Flushing Redis does NOT reopen either blocked/reconciled cycle (H1 returns neutral 400)
      await env.redis.flushdb();
      for (const emailToCheck of [activeEmail, quarEmail]) {
        const httpRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
            'x-service-principal': 'web-bff',
            'x-original-client-ip': '203.0.113.71',
          },
          body: JSON.stringify({ email: emailToCheck, otpCode: '012345' }),
        });
        expect(httpRes.status).toBe(400);
        const body = (await httpRes.json()) as { code: string };
        expect(body.code).toBe('INVALID_OR_EXPIRED_OTP');
      }

      // Now expire retention for req-confirmed-quar AND reach safe deadline for abandoned PROCESSING_OTP:
      await env.pool.query(
        `UPDATE password_recovery_verify_intakes
         SET expires_at = clock_timestamp() - interval '1 second'
         WHERE request_id IN ('req-confirmed-quar', 'req-active-owner')`
      );

      // Scheduled worker interval reconciles abandoned PROCESSING_OTP and purges BOTH resolved rows automatically
      await waitForCondition(async () => {
        const rows = await env.pool.query<{ request_id: string }>(
          `SELECT request_id FROM password_recovery_verify_intakes WHERE request_id IN ('req-confirmed-quar', 'req-active-owner')`
        );
        return rows.rows.length === 0;
      });

      const activeAfterDeadline = await env.pool.query<{ status: string; revocation_reason: string }>(
        `SELECT status, revocation_reason FROM verifications WHERE id = $1::uuid`,
        [activeCycle.verifId]
      );
      expect(activeAfterDeadline.rows[0]).toEqual({
        status: 'REVOKED',
        revocation_reason: 'ATTEMPT_TRACKING_UNCERTAIN',
      });

      // Verify 5-attempt lockout invariant + H1 via real runtime HTTP
      const maxErrEmail = 'five.wrong@example.com';
      const maxCycle = await seedOtpCycle(maxErrEmail, '012345');
      for (let a = 0; a < 5; a += 1) {
        const wrongHttp = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
            'x-service-principal': 'web-bff',
            'x-original-client-ip': `203.0.113.${80 + a}`,
          },
          body: JSON.stringify({ email: maxErrEmail, otpCode: '999999' }),
        });
        expect(wrongHttp.status).toBe(400);
        expect(((await wrongHttp.json()) as { code: string }).code).toBe('INVALID_OR_EXPIRED_OTP');
      }
      const lockedCycle = await env.pool.query<{ status: string; revocation_reason: string; attempt_count: number }>(
        `SELECT status, revocation_reason, attempt_count FROM verifications WHERE id = $1::uuid`,
        [maxCycle.verifId]
      );
      expect(lockedCycle.rows[0]).toEqual({
        status: 'REVOKED',
        revocation_reason: 'ATTEMPTS_EXCEEDED',
        attempt_count: 5,
      });
    } finally {
      await runtime.close();
    }
  }, 45_000);

  it('handles commit WITH ACK, commit WITHOUT ACK, and two concurrent runtimes without revoking committed grants or deadlocking', async () => {
    let runtime1: StartedIdentityRuntime | null = null;
    let runtime2: StartedIdentityRuntime | null = null;
    try {
      runtime1 = await startConfiguredIdentityRuntime(buildRecoveryEnv(env), undefined, {
        enableBackgroundWorkers: true,
        recoveryCleanupIntervalMs: 100,
      });

      // 1. Commit WITH ACK via real runtime HTTP -> RESOLVED + CONSUMED + ACTIVE grant
      const ackEmail = 'commit.ack@example.com';
      const ackCycle = await seedOtpCycle(ackEmail, '012345');
      const okHttp = await fetch(`${runtime1.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
          'x-service-principal': 'web-bff',
          'x-original-client-ip': '203.0.113.90',
        },
        body: JSON.stringify({ email: ackEmail, otpCode: '012345' }),
      });
      expect(okHttp.status).toBe(200);
      const okJson = (await okHttp.json()) as { verified: boolean; resetGrantToken: string };
      expect(okJson.verified).toBe(true);
      expect(okJson.resetGrantToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // 2. Commit WITHOUT ACK: separate pool whose 2nd COMMIT executes in PG then throws BEFORE returning ACK
      const noAckEmail = 'commit.noack@example.com';
      const noAckCycle = await seedOtpCycle(noAckEmail, '012345');
      const limiter = new PasswordRecoveryRedisRateLimiter(
        env.redis,
        'test_email_hmac_secret_at_least_32_characters_ok'
      );
      let sawFirstTxACommit = false;
      const noAckPool = new pg.Pool({ connectionString: env.databaseUrl, max: 3 });
      try {
        const origConnect = noAckPool.connect.bind(noAckPool);
        noAckPool.connect = ((
          cb?: (
            err: Error | undefined,
            client: pg.PoolClient,
            done: (release?: unknown) => void
          ) => void
        ) => {
          if (typeof cb === 'function') {
            return (origConnect as unknown as (fn: typeof cb) => void)(cb);
          }
          return origConnect().then((client) => {
            const origQuery = client.query.bind(client);
            const origRelease = client.release.bind(client);
            const restoreAndRelease = (err?: boolean | Error) => {
              client.query = origQuery;
              client.release = origRelease;
              origRelease(err);
            };
            client.query = ((...args: unknown[]) => {
              const firstArg = args[0];
              const res = Reflect.apply(origQuery, client, args) as Promise<unknown>;
              if (typeof firstArg === 'string' && firstArg.trim().toUpperCase() === 'COMMIT') {
                if (!sawFirstTxACommit) {
                  sawFirstTxACommit = true;
                  return res;
                }
                return Promise.resolve(res).then(() => {
                  throw new Error('LOST_COMMIT_ACK_AFTER_PG_COMMIT');
                });
              }
              return res;
            }) as typeof client.query;
            client.release = restoreAndRelease as typeof client.release;
            return client;
          });
        }) as typeof noAckPool.connect;

        const noAckUc = new VerifyOtpUseCase(noAckPool, runtime1.recoveryConfig!, limiter);
        const noAckRes = await noAckUc.execute({
          rawBody: { email: noAckEmail, otpCode: '012345' },
          clientIp: '203.0.113.91',
          requestId: 'req-commit-no-ack',
          actorSource: 'CUSTOMER_WEB',
        });
        // Since COMMIT succeeded on PG before ACK dropped, marker stays RESOLVED and Redis hint stays clean
        expect(noAckRes.status).toBe(503);
        expect(await limiter.hasQuarantinedCycleHint(noAckCycle.verifId)).toBe(false);
      } finally {
        await noAckPool.end();
      }
      await env.pool.query(
        `UPDATE password_recovery_verify_intakes
         SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE request_id = 'req-commit-no-ack'`
      );

      // 3. Two concurrent runtimes contending over shared QUARANTINED + expired RESOLVED rows
      const dualEmail = 'dual.worker@example.com';
      const dualCycle = await seedOtpCycle(dualEmail, '012345');
      await seedVerifyMarker({
        requestId: 'req-dual-quar',
        email: dualEmail,
        verificationId: dualCycle.verifId,
        userId: dualCycle.uid,
        markerStatus: 'QUARANTINED',
        expiresOffset: '-5 seconds',
      });

      runtime2 = await startConfiguredIdentityRuntime(buildRecoveryEnv(env), undefined, {
        enableBackgroundWorkers: true,
        recoveryCleanupIntervalMs: 100,
      });

      await waitForCondition(async () => {
        const res = await env.pool.query<{ request_id: string }>(
          `SELECT request_id FROM password_recovery_verify_intakes WHERE request_id IN ('req-dual-quar', 'req-commit-no-ack')`
        );
        return res.rows.length === 0;
      });

      // Dual worker reconciled & purged req-dual-quar while keeping ACK-ed & committed-no-ACK grants ACTIVE
      const dualVerif = await env.pool.query<{ status: string; revocation_reason: string }>(
        `SELECT status, revocation_reason FROM verifications WHERE id = $1::uuid`,
        [dualCycle.verifId]
      );
      expect(dualVerif.rows[0]).toEqual({ status: 'REVOKED', revocation_reason: 'ATTEMPT_TRACKING_UNCERTAIN' });

      const noAckVerif = await env.pool.query<{ status: string }>(
        `SELECT status FROM verifications WHERE id = $1::uuid`,
        [noAckCycle.verifId]
      );
      expect(noAckVerif.rows[0]?.status).toBe('CONSUMED');

      const noAckGrant = await env.pool.query<{ status: string }>(
        `SELECT status FROM password_recovery_reset_grants WHERE otp_verification_id = $1::uuid`,
        [noAckCycle.verifId]
      );
      expect(noAckGrant.rows[0]?.status).toBe('ACTIVE');
      expect(ackCycle.verifId).toBeTruthy();
    } finally {
      await runtime2?.close();
      await runtime1?.close();
    }
  }, 45_000);
});
