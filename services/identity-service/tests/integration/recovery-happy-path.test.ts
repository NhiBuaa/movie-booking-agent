import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  startConfiguredIdentityRuntime,
  type StartedIdentityRuntime,
} from '../../src/runtime.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import {
  startIsolatedIdentityEnvironment,
  type IsolatedIdentityEnv,
} from '../helpers/environment.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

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
      'web-bff:test_web_bff_service_key_min_24_chars,notification-service:test_notif_service_key_min_24_chars,cinema-core:test_core_service_key_min_24_chars',
    INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
    IDENTITY_REQUIRE_MTLS: 'false',
    CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
    ARGON2_PARALLELISM: '1',
  };
}

function extractSessionCookie(res: Response): string {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of cookies) {
    const first = raw.split(';')[0] ?? '';
    if (first.startsWith('better-auth.session_token=') && !first.endsWith('=')) {
      return first;
    }
  }
  throw new Error('Missing better-auth.session_token cookie from login response');
}

describe('T027 — US1 Happy Path via node:http runtime, FR-012 preservation, H3 mapping & logout-current M4', () => {
  let env: IsolatedIdentityEnv;
  let runtime: StartedIdentityRuntime;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    runtime = await startConfiguredIdentityRuntime(buildRecoveryEnv(env));
  }, 60_000);

  afterAll(async () => {
    await runtime?.close();
    await env?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await env.pool.query(
      `TRUNCATE TABLE
         audit_outbox_events,
         outbox_events,
         password_recovery_verify_intakes,
         password_recovery_intake_requests,
         password_recovery_reset_grants,
         claim_check_payloads,
         two_factor_challenges,
         two_factor_backup_codes,
         two_factors,
         sessions,
         accounts,
         user_role_assignments,
         verifications,
         users
       RESTART IDENTITY CASCADE`
    );
    await env.pool.query(
      `UPDATE identity_revocation_watermarks SET last_seq = 0, earliest_retained_seq = 1 WHERE scope = 'SESSION_REVOCATION'`
    );
    await env.redis.flushdb();
  });

  async function seedCustomer(email: string, rawPassword: string, opts: { emailVerified?: boolean; status?: string } = {}) {
    const userId = generateUUIDv7();
    const passHash = await hashNewCustomerPassword(rawPassword);
    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status)
       VALUES ($1::uuid, 'Khách Hàng Test', $2::text, $3::boolean, $4::text)`,
      [userId, email, opts.emailVerified ?? true, opts.status ?? 'ACTIVE']
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), userId, passHash]
    );
    await env.pool.query(
      `INSERT INTO two_factors (id, user_id, secret_encrypted, verified)
       VALUES ($1::uuid, $2::uuid, 'enc_mfa_secret', true)`,
      [generateUUIDv7(), userId]
    );
    await env.pool.query(
      `INSERT INTO two_factor_challenges (id, user_id, status, expires_at)
       VALUES ($1::uuid, $2::uuid, 'PENDING', clock_timestamp() + interval '5 minutes')`,
      [generateUUIDv7(), userId]
    );
    return userId;
  }

  async function signIn(email: string, password: string): Promise<string> {
    const res = await fetch(`${runtime.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, password, rememberMe: false }),
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  it('completes full 3-step OTP flow with leading-zero preservation, FR-012 invariants, H3 session match & epoch revocation', async () => {
    const email = 'happy.customer@example.com';
    const oldPass = 'OldCustomerPass2026!';
    const newPassNfd = 'e\u0301'.repeat(16);
    const newPassNfc = '\u00e9'.repeat(16);
    const userId = await seedCustomer(email, oldPass);

    const cookieS1 = await signIn(email, oldPass);
    const cookieS2 = await signIn(email, oldPass);

    // Step 1 via node:http runtime
    const reqRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-service-principal': 'web-bff',
        'x-original-client-ip': '203.0.113.42',
      },
      body: JSON.stringify({ email: '  Happy.Customer@Example.COM  ' }),
    });
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as { success: boolean; cooldownSeconds: number };
    expect(reqJson).toMatchObject({ success: true, cooldownSeconds: 60 });

    // Query param banned on OTP route -> 400 BAD_REQUEST (R4)
    const badQueryRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/request?debug=1`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-original-client-ip': '203.0.113.42',
      },
      body: JSON.stringify({ email }),
    });
    expect(badQueryRes.status).toBe(400);

    // Run Pha B processor to mint OTP + Claim Check (force leading-zero OTP)
    const procResult = await (async () => {
      const { IdentityIntakeProcessor } = await import('../../src/application/identity-intake.processor.ts');
      const customProc = new IdentityIntakeProcessor({
        pool: env.pool,
        recoveryConfig: runtime.recoveryConfig!,
        drawCandidateOtp: () => '012345',
      });
      return await customProc.processBatch(10);
    })();
    expect(procResult.issuedCount).toBe(1);

    // Notification fetches decrypted Claim Check
    const claimRow = await env.pool.query<{ id: string }>(
      `SELECT id FROM claim_check_payloads WHERE user_id = $1::uuid AND status = 'ACTIVE'`,
      [userId]
    );
    const claimId = claimRow.rows[0]!.id;

    const claimFetchRes = await fetch(`${runtime.baseUrl}/api/v1/internal/claim-check/${claimId}`, {
      method: 'GET',
      headers: {
        'x-internal-service-key': 'test_notif_service_key_min_24_chars',
        'x-service-principal': 'notification-service',
      },
    });
    expect(claimFetchRes.status).toBe(200);
    const claimPayload = (await claimFetchRes.json()) as { otpCode: string; recipientEmail: string };
    expect(claimPayload.otpCode).toBe('012345');
    expect(claimPayload.recipientEmail).toBe(email);

    // Step 2: verify-otp preserves sessions S1/S2 & password (FR-012)
    const verifyRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-service-principal': 'web-bff',
        'x-original-client-ip': '203.0.113.42',
      },
      body: JSON.stringify({ email, otpCode: '012345' }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      success: boolean;
      verified: boolean;
      resetGrantToken: string;
      grantExpiresAt: string;
    };
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.resetGrantToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Verify FR-012: S1 & S2 STILL alive after Step 2!
    const s1AfterStep2 = await fetch(`${runtime.baseUrl}/api/auth/get-session`, {
      headers: { cookie: cookieS1 },
    });
    expect(await s1AfterStep2.json()).not.toBeNull();

    // Claim Check must now be REVOKED + encrypted_payload = NULL -> 410 GONE
    const claimGoneRes = await fetch(`${runtime.baseUrl}/api/v1/internal/claim-check/${claimId}`, {
      method: 'GET',
      headers: {
        'x-internal-service-key': 'test_notif_service_key_min_24_chars',
        'x-service-principal': 'notification-service',
      },
    });
    expect(claimGoneRes.status).toBe(410);

    // Issue Core Assertion BEFORE confirm using S2
    const assertBeforeRes = await fetch(`${runtime.baseUrl}/api/v1/internal/auth/issue-core-assertion`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-service-principal': 'web-bff',
        cookie: cookieS2,
      },
      body: '{}',
    });
    expect(assertBeforeRes.status).toBe(200);
    const assertJson = (await assertBeforeRes.json()) as {
      claims: { sub: string; sid: string; sessionEpoch: number };
    };
    expect(assertJson.claims.sessionEpoch).toBe(1);

    // Step 3: Confirm with NFD/NFC password pair & cookie S1 -> revokedClientSessionMatched=true, ZERO Set-Cookie
    const confirmRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/confirm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
        'x-service-principal': 'web-bff',
        'x-original-client-ip': '203.0.113.42',
        cookie: cookieS1,
      },
      body: JSON.stringify({
        resetGrantToken: verifyJson.resetGrantToken,
        newPassword: newPassNfd,
        confirmPassword: newPassNfc,
      }),
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.headers.getSetCookie?.() ?? []).toEqual([]);
    const confirmJson = (await confirmRes.json()) as {
      revokedClientSessionMatched: boolean;
      identityPasswordUpdated: boolean;
      identitySessionsRevoked: boolean;
    };
    expect(confirmJson.revokedClientSessionMatched).toBe(true);
    expect(confirmJson.identityPasswordUpdated).toBe(true);
    expect(confirmJson.identitySessionsRevoked).toBe(true);

    // S1 and S2 are now both gone on get-session & core assertion fails 401
    const s1AfterConfirm = await fetch(`${runtime.baseUrl}/api/auth/get-session`, {
      headers: { cookie: cookieS1 },
    });
    expect(await s1AfterConfirm.json()).toBeNull();
    const s2AfterConfirm = await fetch(`${runtime.baseUrl}/api/auth/get-session`, {
      headers: { cookie: cookieS2 },
    });
    expect(await s2AfterConfirm.json()).toBeNull();

    // Old assertion now fails /authorize-core-action with 401 SESSION_REVOKED
    const authzStaleRes = await fetch(`${runtime.baseUrl}/api/v1/internal/auth/authorize-core-action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': 'test_core_service_key_min_24_chars',
        'x-service-principal': 'cinema-core',
      },
      body: JSON.stringify({
        sub: assertJson.claims.sub,
        sid: assertJson.claims.sid,
        sessionEpoch: assertJson.claims.sessionEpoch,
        action: 'CREATE_HOLD',
      }),
    });
    expect(authzStaleRes.status).toBe(401);
    expect((await authzStaleRes.json()) as { code: string }).toMatchObject({ code: 'SESSION_REVOKED' });

    // Re-login with NFC password works and keeps MFA two_factors intact while expiring pending challenge
    const cookieNew = await signIn(email, newPassNfc);
    expect(cookieNew).toBeTruthy();

    const tfaCheck = await env.pool.query(`SELECT verified FROM two_factors WHERE user_id = $1::uuid`, [userId]);
    expect(tfaCheck.rows[0].verified).toBe(true);
    const chCheck = await env.pool.query(`SELECT status FROM two_factor_challenges WHERE user_id = $1::uuid`, [userId]);
    expect(chCheck.rows[0].status).toBe('EXPIRED');

    // Audit outbox has all required AUD-03 events
    const audits = await env.pool.query<{ event_type: string }>(
      `SELECT event_type FROM audit_outbox_events WHERE request_id IS NOT NULL ORDER BY occurred_at ASC`
    );
    const types = audits.rows.map((r) => r.event_type);
    expect(types).toContain('PASSWORD_RESET_REQUESTED');
    expect(types).toContain('PASSWORD_RESET_OTP_ISSUED');
    expect(types).toContain('PASSWORD_RESET_OTP_VERIFIED');
    expect(types).toContain('PASSWORD_RESET_COMPLETED');
  }, 45_000);

  it('logout-current atomically revokes single SID, emits SESSION_SID_REVOKED + SESSION_LOGOUT_COMPLETED, and preserves sibling session', async () => {
    const email = 'logout.m4@example.com';
    const pass = 'LogoutM4StrongPassword!';
    await seedCustomer(email, pass);

    const cookieS1 = await signIn(email, pass);
    const cookieS2 = await signIn(email, pass);

    const logoutRes = await fetch(`${runtime.baseUrl}/api/auth/logout-current`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'content-type': 'application/json',
        cookie: cookieS1,
      },
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);

    // S2 remains active while S1 is gone
    expect(
      await (await fetch(`${runtime.baseUrl}/api/auth/get-session`, { headers: { cookie: cookieS1 } })).json()
    ).toBeNull();
    expect(
      await (await fetch(`${runtime.baseUrl}/api/auth/get-session`, { headers: { cookie: cookieS2 } })).json()
    ).not.toBeNull();

    const outboxRes = await env.pool.query<{ event_type: string; revocation_seq: string }>(
      `SELECT event_type, revocation_seq::text FROM outbox_events WHERE event_type = 'SESSION_SID_REVOKED'`
    );
    expect(outboxRes.rows).toHaveLength(1);
    expect(outboxRes.rows[0]!.revocation_seq).toBe('1');

    const auditRes = await env.pool.query<{ event_type: string }>(
      `SELECT event_type FROM audit_outbox_events WHERE event_type = 'SESSION_LOGOUT_COMPLETED'`
    );
    expect(auditRes.rows).toHaveLength(1);
  });
});
