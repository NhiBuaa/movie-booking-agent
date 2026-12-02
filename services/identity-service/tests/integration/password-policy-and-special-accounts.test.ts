import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadIdentityConfig } from '../../src/config.ts';
import { loadIdentityRecoveryConfig } from '../../src/recovery-config.ts';
import { ConfirmPasswordRecoveryUseCase } from '../../src/application/confirm-password-recovery.usecase.ts';
import { PasswordRecoveryRedisRateLimiter } from '../../src/infrastructure/rate-limiter.ts';
import {
  PasswordBlocklistService,
  PasswordBlocklistUnavailableError,
} from '../../src/infrastructure/security/password-blocklist.ts';
import { hashResetGrantToken } from '../../src/infrastructure/crypto/reset-token.ts';
import { hashPasswordPwd2Nfc, verifyCustomerPassword } from '../../src/password-hash.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../../src/runtime.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';

describe('T036 — PWD-001..007 Policy, NFD/NFC, Argon2id Dual Verifier, Fail-Secure 503 & Special Accounts', () => {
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
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, password_recovery_verify_intakes, password_recovery_intake_requests, password_recovery_reset_grants, password_recovery_claim_check_payloads, sessions, two_factor_challenges, two_factors, accounts, verifications, users RESTART IDENTITY CASCADE`
    );
    await env.redis.flushdb();
  });

  async function seedActiveGrant(opts: {
    email: string;
    status: 'ACTIVE' | 'PENDING_CLOSURE' | 'LOCKED' | 'DELETED';
    emailVerified?: boolean;
    withMfa?: boolean;
    oldPassword?: string;
  }) {
    const uid = generateUUIDv7();
    const verifId = generateUUIDv7();
    const grantId = generateUUIDv7();
    const rawGrant = `rgt_${generateUUIDv7().replace(/-/g, '')}`;
    const grantHash = hashResetGrantToken(rawGrant);
    const oldHash = await hashPasswordPwd2Nfc(opts.oldPassword ?? 'OldStrongPassword2026!', 1);

    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status)
       VALUES ($1::uuid, 'Policy User', $2::text, $3::boolean, $4::text)`,
      [uid, opts.email, opts.emailVerified ?? true, opts.status]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash, password_compromised_at)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text, now() - interval '1 day')`,
      [generateUUIDv7(), uid, oldHash]
    );
    if (opts.withMfa) {
      await env.pool.query(
        `INSERT INTO two_factors (id, user_id, secret_encrypted, verified)
         VALUES ($1::uuid, $2::uuid, 'enc-mfa-secret', true)`,
        [generateUUIDv7(), uid]
      );
      await env.pool.query(
        `INSERT INTO two_factor_backup_codes (id, user_id, code_hash, generation, is_active, used)
         VALUES ($1::uuid, $2::uuid, $3::varchar, 1, true, false)`,
        [generateUUIDv7(), uid, 'b'.repeat(64)]
      );
    }
    await env.pool.query(
      `INSERT INTO verifications (
         id, user_id, identifier, purpose, target_email, target_email_version,
         value, otp_hmac_key_id, otp_hmac, attempt_count, status, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::text, 'PASSWORD_RESET', $3::text, 1,
         'hmac', 'otp-k1', repeat('a', 64), 1, 'CONSUMED', clock_timestamp() + interval '10 minutes'
       )`,
      [verifId, uid, opts.email]
    );
    await env.pool.query(
      `INSERT INTO password_recovery_reset_grants (
         id, user_id, otp_verification_id, grant_token_hash, target_email, target_email_version, status, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::char(64), $5::text, 1, 'ACTIVE', clock_timestamp() + interval '5 minutes'
       )`,
      [grantId, uid, verifId, grantHash, opts.email]
    );

    return { uid, grantId, rawGrant, oldHash };
  }

  function makeUseCase(customBlocklist: PasswordBlocklistService = blocklist) {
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
    return new ConfirmPasswordRecoveryUseCase(env.pool, baseCfg, recCfg, limiter, customBlocklist);
  }

  it('enforces 14/15/128/129 NFC boundaries, leading/trailing space preservation, blocklist case-folding, and fail-secure 503 keeping grant ACTIVE', async () => {
    const { rawGrant, grantId, uid } = await seedActiveGrant({
      email: 'pwd.bounds@example.com',
      status: 'ACTIVE',
    });
    const uc = makeUseCase();

    // 14 chars -> 400 PWD_LENGTH_INVALID & grant stays ACTIVE
    const short14 = await uc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: 'a'.repeat(14),
        confirmPassword: 'a'.repeat(14),
      },
      clientIp: '203.0.113.10',
      requestId: 'req-short-14',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(short14.status).toBe(400);
    if (!short14.ok) expect(short14.code).toBe('PWD_LENGTH_INVALID');

    // 129 NFC code points -> 400 PWD_LENGTH_INVALID
    const long129 = await uc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: 'X'.repeat(129),
        confirmPassword: 'X'.repeat(129),
      },
      clientIp: '203.0.113.10',
      requestId: 'req-long-129',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(long129.status).toBe(400);
    if (!long129.ok) expect(long129.code).toBe('PWD_LENGTH_INVALID');

    // 14 base + combining acute accent in NFD = 15 UTF-16 code units BUT only 14 NFC code points -> MUST reject 400!
    const nfd14CodePoints = 'abcdefghijklme\u0301';
    expect(Array.from(nfd14CodePoints.normalize('NFC')).length).toBe(14);
    const nfdShort = await uc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: nfd14CodePoints,
        confirmPassword: nfd14CodePoints,
      },
      clientIp: '203.0.113.10',
      requestId: 'req-nfd-14',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(nfdShort.status).toBe(400);
    if (!nfdShort.ok) expect(nfdShort.code).toBe('PWD_LENGTH_INVALID');

    // Blocklisted password upper-cased ("1q2w3e4r5t6y7u8i9o0p" in NCSC) -> 400 PASSWORD_IN_BLOCKLIST
    const blockedRes = await uc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: '1Q2W3E4R5T6Y7U8I9O0P',
        confirmPassword: '1Q2W3E4R5T6Y7U8I9O0P',
      },
      clientIp: '203.0.113.10',
      requestId: 'req-blocked-ncsc',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(blockedRes.status).toBe(400);
    if (!blockedRes.ok) expect(blockedRes.code).toBe('PASSWORD_IN_BLOCKLIST');

    // Corrupted blocklist checksum throws PasswordBlocklistUnavailableError -> fail-secure 503, keeping grant ACTIVE
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'corrupt-blocklist-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'list.txt'), 'password123456789\n', 'utf8');
      await fs.writeFile(
        path.join(tmpDir, 'manifest.json'),
        JSON.stringify({
          version: '1.0',
          files: [{ filename: 'list.txt', sha256: '0'.repeat(64), lineCount: 1 }],
        })
      );
      await expect(PasswordBlocklistService.loadAndVerify(tmpDir)).rejects.toBeInstanceOf(
        PasswordBlocklistUnavailableError
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const faultyBlocklistUc = makeUseCase({
      isBlocked: () => {
        throw new PasswordBlocklistUnavailableError('Corrupted blocklist in runtime');
      },
    } as unknown as PasswordBlocklistService);
    const failSecure503 = await faultyBlocklistUc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: 'SafeEnoughPassword2026!',
        confirmPassword: 'SafeEnoughPassword2026!',
      },
      clientIp: '203.0.113.10',
      requestId: 'req-blocklist-503',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(failSecure503.status).toBe(503);

    const gStillActive = await env.pool.query<{ status: string }>(
      `SELECT status FROM password_recovery_reset_grants WHERE id = $1::uuid`,
      [grantId]
    );
    expect(gStillActive.rows[0]?.status).toBe('ACTIVE');

    // Clear confirm attempt quota used during boundary/blocklist probes before verifying 15-char spaced pass
    await env.redis.flushdb();

    // Exact 15 NFC code points WITH leading/trailing spaces ('  Pass1234567  ' -> len 15) succeeds & preserves spaces!
    const exact15Spaced = '  Pass1234567  ';
    expect(Array.from(exact15Spaced.normalize('NFC')).length).toBe(15);
    const ok15 = await uc.execute({
      rawBody: {
        resetGrantToken: rawGrant,
        newPassword: exact15Spaced,
        confirmPassword: exact15Spaced,
      },
      clientIp: '203.0.113.10',
      requestId: 'req-exact-15-space',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(ok15.status).toBe(200);

    const accRow = await env.pool.query<{ password_hash: string; password_compromised_at: Date | null }>(
      `SELECT password_hash, password_compromised_at FROM accounts WHERE user_id = $1::uuid`,
      [uid]
    );
    expect(accRow.rows[0]?.password_compromised_at).toBeNull();
    // Dual verifier check against exact spaces vs trimmed spaces
    expect((await verifyCustomerPassword(accRow.rows[0]!.password_hash, exact15Spaced)).verified).toBe(true);
    expect((await verifyCustomerPassword(accRow.rows[0]!.password_hash, exact15Spaced.trim())).verified).toBe(false);

    // Also verify Argon2id p=4 hash verifies cleanly via dual verifier (A-03 PWD-002)
    const p4Hash = await hashPasswordPwd2Nfc('HighParallelismStrongPwd2026!', 4);
    expect(p4Hash).toContain(',p=4$');
    expect((await verifyCustomerPassword(p4Hash, 'HighParallelismStrongPwd2026!')).verified).toBe(true);
  }, 30_000);

  it('rejects LOCKED & DELETED accounts cleanly, allows PENDING_CLOSURE, and preserves emailVerified=false (Q3) + MFA (two_factors)', async () => {
    const uc = makeUseCase();

    // 1. LOCKED account -> grant revoked with USER_LOCKED, password untouched
    const locked = await seedActiveGrant({ email: 'locked.acct@example.com', status: 'LOCKED' });
    const resLocked = await uc.execute({
      rawBody: {
        resetGrantToken: locked.rawGrant,
        newPassword: 'NewStrongPassword2026!',
        confirmPassword: 'NewStrongPassword2026!',
      },
      clientIp: '203.0.113.20',
      requestId: 'req-locked-confirm',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(resLocked.status).toBe(400);
    if (!resLocked.ok) expect(resLocked.code).toBe('INVALID_OR_EXPIRED_RESET_GRANT');
    const lockedGrant = await env.pool.query<{ status: string; revocation_reason: string }>(
      `SELECT status, revocation_reason FROM password_recovery_reset_grants WHERE id = $1::uuid`,
      [locked.grantId]
    );
    expect(lockedGrant.rows[0]).toEqual({ status: 'REVOKED', revocation_reason: 'USER_LOCKED' });

    // 2. DELETED account -> grant revoked with USER_DELETED
    const deleted = await seedActiveGrant({ email: 'deleted.acct@example.com', status: 'DELETED' });
    const resDeleted = await uc.execute({
      rawBody: {
        resetGrantToken: deleted.rawGrant,
        newPassword: 'NewStrongPassword2026!',
        confirmPassword: 'NewStrongPassword2026!',
      },
      clientIp: '203.0.113.21',
      requestId: 'req-deleted-confirm',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(resDeleted.status).toBe(400);
    const deletedGrant = await env.pool.query<{ status: string; revocation_reason: string }>(
      `SELECT status, revocation_reason FROM password_recovery_reset_grants WHERE id = $1::uuid`,
      [deleted.grantId]
    );
    expect(deletedGrant.rows[0]).toEqual({ status: 'REVOKED', revocation_reason: 'USER_DELETED' });

    // 3. PENDING_CLOSURE account with emailVerified=false (Q3) + MFA (two_factors) + NFD vs NFC confirm
    const pendingClosure = await seedActiveGrant({
      email: 'pending.closure@example.com',
      status: 'PENDING_CLOSURE',
      emailVerified: false,
      withMfa: true,
    });
    const passNfd = 'Caf\u0065\u0301PendingClosure2026!';
    const passNfc = 'Caf\u00e9PendingClosure2026!';
    const resPc = await uc.execute({
      rawBody: {
        resetGrantToken: pendingClosure.rawGrant,
        newPassword: passNfd,
        confirmPassword: passNfc,
      },
      clientIp: '203.0.113.22',
      requestId: 'req-pc-confirm',
      actorSource: 'CUSTOMER_WEB',
      cookieHeader: null,
      authorizationHeader: null,
    });
    expect(resPc.status).toBe(200);

    const pcUser = await env.pool.query<{ email_verified: boolean; status: string }>(
      `SELECT email_verified, status FROM users WHERE id = $1::uuid`,
      [pendingClosure.uid]
    );
    // Q3: NEVER flip email_verified!
    expect(pcUser.rows[0]).toEqual({ email_verified: false, status: 'PENDING_CLOSURE' });

    // Record-preservation proof only: TOTP + backup codes stay intact across A-05 confirm
    // (runtime MFA enforcement at A-03 login boundary is tested separately via HTTP in recovery-happy-path.test.ts)
    const pcMfa = await env.pool.query<{ verified: boolean }>(
      `SELECT verified FROM two_factors WHERE user_id = $1::uuid`,
      [pendingClosure.uid]
    );
    expect(pcMfa.rows[0]?.verified).toBe(true);
    const pcBackupCodes = await env.pool.query<{ is_active: boolean; used: boolean }>(
      `SELECT is_active, used FROM two_factor_backup_codes WHERE user_id = $1::uuid`,
      [pendingClosure.uid]
    );
    expect(pcBackupCodes.rows).toEqual([{ is_active: true, used: false }]);
  });
});
