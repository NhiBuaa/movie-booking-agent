import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  startIsolatedPasswordRecoveryStack,
  type StartedTestcontainersStack,
} from '@platform/test-harness';
import {
  startConfiguredIdentityRuntime,
  type StartedIdentityRuntime,
} from '../../src/runtime.ts';
import { runIdentityMigrations } from '../../src/db/migrate.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T006 — Identity Internal Booking Authorization (REVISE_ORDER, A-02, PENDING_CLOSURE, Epoch/SID)', () => {
  let stack: StartedTestcontainersStack;
  let runtime: StartedIdentityRuntime;

  const WEB_BFF_KEY = 'test_web_bff_service_key_min_24_chars';
  const CORE_KEY = 'test_core_service_key_min_24_chars';

  beforeAll(async () => {
    stack = await startIsolatedPasswordRecoveryStack({
      withNotificationDb: false,
      withCinemaCoreDb: false,
      withKafkaDebezium: false,
    });
    await runIdentityMigrations(stack.identityPg.databaseUrl);
    runtime = await startConfiguredIdentityRuntime({
      NODE_ENV: 'test',
      IDENTITY_BASE_URL: 'http://127.0.0.1:0',
      IDENTITY_BIND_HOST: '127.0.0.1',
      IDENTITY_PORT: '0',
      IDENTITY_DATABASE_URL: stack.identityPg.databaseUrl,
      IDENTITY_REDIS_URL: stack.redisUrl,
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
      INTERNAL_SERVICE_KEYS: `web-bff:${WEB_BFF_KEY},cinema-core:${CORE_KEY}`,
      INTERNAL_NETWORK_CIDRS: '127.0.0.0/8,::1/128',
      IDENTITY_REQUIRE_MTLS: 'false',
      CORE_ASSERTION_SIGNING_SECRET: 'test_core_assertion_signing_secret_32_chars_ok',
      ARGON2_PARALLELISM: '1',
    });
  }, 60_000);

  beforeEach(async () => {
    await stack.identityPg.pool.query(
      `TRUNCATE TABLE password_recovery_audit_outbox_events, outbox_events, sessions, accounts, users RESTART IDENTITY CASCADE`
    );
  });

  afterAll(async () => {
    await runtime?.close();
    await stack?.cleanup();
  }, 30_000);

  async function seedUser(options: {
    status: 'ACTIVE' | 'PENDING_CLOSURE' | 'LOCKED' | 'DELETED';
    emailVerified: boolean;
    sessionEpoch?: number;
  }) {
    const uid = generateUUIDv7();
    const sid = generateUUIDv7();
    const token = `tok_${generateUUIDv7()}`;
    await stack.identityPg.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status, session_epoch)
       VALUES ($1::uuid, 'Auth User', $2, $3, $4, $5)`,
      [uid, `auth-${uid}@example.com`, options.emailVerified, options.status, options.sessionEpoch ?? 1]
    );
    await stack.identityPg.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash)
       VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, await hashNewCustomerPassword('StrongPassword2026!')]
    );
    await stack.identityPg.pool.query(
      `INSERT INTO sessions (id, user_id, token, mode, expires_at, last_activity_at, idle_expires_at, absolute_expires_at)
       VALUES ($1::uuid, $2::uuid, $3::text, 'STANDARD', now() + interval '1 hour', now(), now() + interval '30 minutes', now() + interval '12 hours')`,
      [sid, uid, token]
    );
    return { uid, sid, token, epoch: options.sessionEpoch ?? 1 };
  }

  async function callAuthorize(payload: Record<string, unknown>) {
    const res = await fetch(`${runtime.baseUrl}/api/v1/internal/auth/authorize-core-action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-key': CORE_KEY,
        'x-service-principal': 'cinema-core',
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('limits each Booking decision to the remaining source session lifetime', async () => {
    const { uid, sid, epoch } = await seedUser({ status: 'ACTIVE', emailVerified: true });
    const request = { sub: uid, sid, sessionEpoch: epoch };
    for (const action of ['CREATE_HOLD', 'CREATE_ORDER']) {
      const fresh = await callAuthorize({ ...request, action });
      expect(fresh.body).toMatchObject({ code: 'ALLOWED', action, validForMs: 450 });
      await stack.identityPg.pool.query(
        `UPDATE sessions SET idle_expires_at = clock_timestamp() + interval '350 milliseconds' WHERE id = $1::uuid`,
        [sid]
      );
      const nearExpiry = await callAuthorize({ ...request, action });
      expect(nearExpiry.body).toMatchObject({ code: 'ALLOWED', action });
      expect(nearExpiry.body.validForMs).toBeGreaterThan(0);
      expect(nearExpiry.body.validForMs).toBeLessThanOrEqual(350);
      await stack.identityPg.pool.query(
        `UPDATE sessions SET idle_expires_at = clock_timestamp() + interval '30 minutes' WHERE id = $1::uuid`,
        [sid]
      );
    }
    await stack.identityPg.pool.query(
      `UPDATE sessions SET idle_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [sid]
    );
    expect(await callAuthorize({ ...request, action: 'CREATE_ORDER' })).toMatchObject({
      status: 401, body: { code: 'SESSION_REVOKED' },
    });
  });

  it('allows REVISE_ORDER alongside existing write actions and rejects wrong action, unverified email, pending closure, or revoked epoch/sid', async () => {
    const active = await seedUser({ status: 'ACTIVE', emailVerified: true, sessionEpoch: 2 });

    // Regression across CREATE_HOLD, CREATE_ORDER, CREATE_PAYMENT_INTENT + new REVISE_ORDER
    for (const action of ['CREATE_HOLD', 'CREATE_ORDER', 'CREATE_PAYMENT_INTENT', 'REVISE_ORDER']) {
      const ok = await callAuthorize({
        sub: active.uid,
        sid: active.sid,
        sessionEpoch: 2,
        action,
      });
      expect(ok.status, `action=${action}`).toBe(200);
      expect(ok.body).toEqual({
        code: 'ALLOWED',
        allowed: true,
        action,
        sub: active.uid,
        sid: active.sid,
        authorizedSessionEpoch: 2,
        accountStatus: 'ACTIVE',
        emailVerified: true,
        ...(['CREATE_HOLD', 'CREATE_ORDER'].includes(action) ? { validForMs: 450 } : {}),
      });
    }

    // Stale epoch -> 401 SESSION_REVOKED
    const staleEpoch = await callAuthorize({
      sub: active.uid,
      sid: active.sid,
      sessionEpoch: 1,
      action: 'REVISE_ORDER',
    });
    expect(staleEpoch.status).toBe(401);
    expect(staleEpoch.body.code).toBe('SESSION_REVOKED');

    // Invalid action -> 401 INVALID_AUTH_CLAIM
    const badAction = await callAuthorize({
      sub: active.uid,
      sid: active.sid,
      sessionEpoch: 2,
      action: 'UNKNOWN_OP',
    });
    expect(badAction.status).toBe(401);
    expect(badAction.body.code).toBe('INVALID_AUTH_CLAIM');

    // Unverified email -> 403 EMAIL_VERIFICATION_REQUIRED
    const unverified = await seedUser({ status: 'ACTIVE', emailVerified: false });
    const unverifiedRes = await callAuthorize({
      sub: unverified.uid,
      sid: unverified.sid,
      sessionEpoch: 1,
      action: 'REVISE_ORDER',
    });
    expect(unverifiedRes.status).toBe(403);
    expect(unverifiedRes.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    // Pending closure -> 403 ACCOUNT_ACTION_RESTRICTED
    const pendingClosure = await seedUser({ status: 'PENDING_CLOSURE', emailVerified: true });
    const pendingRes = await callAuthorize({
      sub: pendingClosure.uid,
      sid: pendingClosure.sid,
      sessionEpoch: 1,
      action: 'CREATE_HOLD',
    });
    expect(pendingRes.status).toBe(403);
    expect(pendingRes.body.code).toBe('ACCOUNT_ACTION_RESTRICTED');
  });
});
