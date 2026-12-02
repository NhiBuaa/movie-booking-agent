import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRedactedLogger, redactTelemetryObject } from '../../src/infrastructure/observability/logger.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../../src/runtime.ts';
import { hashNewCustomerPassword } from '../../src/password-hash.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from '../helpers/environment.ts';
import { generateUUIDv7 } from '../../src/utils/uuid.ts';

describe('T038 — Identity Service Zero-Secret Structured Logging & Request/Confirm Telemetry', () => {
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

  it('never leaks raw OTP, email, IP, grant token, password, or session cookie through logger or runtime error paths', async () => {
    const lines: string[] = [];
    const logger = createRedactedLogger('identity-service', (_level, line) => lines.push(line));
    logger.info('pwd_verify for secret.user@example.com', {
      email: 'secret.user@example.com',
      otpCode: '049218',
      resetGrantToken: 'rgt_sensitive_token_999',
      newPassword: 'UltraSecretPassword#2026',
      clientIp: '203.0.113.55',
      authorization: 'Bearer session_secret_xyz',
      cookie: 'better-auth.session_token=secret-cookie-val',
      correlationId: 'corr-1234',
    });

    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain('secret.user@example.com');
    expect(lines[0]).not.toContain('049218');
    expect(lines[0]).not.toContain('rgt_sensitive_token_999');
    expect(lines[0]).not.toContain('UltraSecretPassword#2026');
    expect(lines[0]).not.toContain('203.0.113.55');
    expect(lines[0]).not.toContain('session_secret_xyz');
    expect(lines[0]).not.toContain('secret-cookie-val');
    expect(lines[0]).toContain('corr-1234');

    const redactedErr = redactTelemetryObject(
      new Error('Failed for alice@example.com with {"otpCode":"112233"}')
    );
    expect(JSON.stringify(redactedErr)).not.toContain('alice@example.com');
    expect(JSON.stringify(redactedErr)).not.toContain('112233');

    // Also verify end-to-end HTTP endpoints never echo raw OTP / grant / IP / internal secrets in error bodies
    const uid = generateUUIDv7();
    await env.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status) VALUES ($1::uuid, 'Sanitize', 'sanitize@example.com', true, 'ACTIVE')`,
      [uid]
    );
    await env.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash) VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, await hashNewCustomerPassword('InitialStrongPwd2026!')]
    );

    const headers = {
      'content-type': 'application/json',
      'x-internal-service-key': 'test_web_bff_service_key_min_24_chars',
      'x-service-principal': 'web-bff',
      'x-original-client-ip': '203.0.113.77',
    };

    const reqRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/request`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: 'sanitize@example.com' }),
    });
    const reqText = await reqRes.text();
    expect(reqRes.status).toBe(200);
    expect(reqText).not.toContain('sanitize@example.com');
    expect(reqText).not.toContain('203.0.113.77');

    const verifyErrRes = await fetch(`${runtime.baseUrl}/api/v1/identity/password-recovery/verify-otp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: 'sanitize@example.com', otpCode: '098765' }),
    });
    const verifyErrText = await verifyErrRes.text();
    expect(verifyErrRes.status).toBe(400);
    expect(verifyErrText).not.toContain('098765');
    expect(verifyErrText).not.toContain('sanitize@example.com');
  });
});
