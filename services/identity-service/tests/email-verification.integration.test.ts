import {
  AuthenticatedSendVerificationResponseSchema,
  PublicVerificationRequestResponseSchema,
  RegisterSystemErrorResponseSchema,
  UNIFIED_VERIFICATION_REJECTED_MESSAGE,
  UNIFIED_VERIFICATION_RESEND_MESSAGE,
  UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE,
  VerifyEmailOtpSuccessResponseSchema,
} from '@platform/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentityAuthService } from '../src/auth.ts';
import { loadIdentityConfig, type IdentityConfig } from '../src/config.ts';
import type { SafeAuthLogEntry } from '../src/http-boundary.ts';
import { createRegisterRateLimiter } from '../src/register-limiter.ts';
import {
  createEmailVerificationHandlers,
  createPublicVerificationIssuer,
  type AuditCollectorForwarder,
  type MandatoryAuditWriter,
} from '../src/routes/email-verification.ts';
import { createRegisterCustomerHandler } from '../src/routes/register-customer.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { decryptClaimCheckPayload, encryptClaimCheckPayload } from '../src/verification-crypto.ts';
import { createVerificationLimiter, VERIF_REQ_ID_LIMIT, VERIF_REQ_IP_LIMIT } from '../src/verification-limiter.ts';
import {
  createClaimCheckInternalHandlers,
  createComposedClaimCheckConsumeHandler,
  unsealClaimCheckPayload,
} from '../src/claim-check-internal.ts';
import { createEmailChangeHandlers } from '../src/email-change.ts';
import { createRedisSecurityRateLimiter } from '../src/security-rate-limiter.ts';
import { hashNewCustomerPassword } from '../src/password-hash.ts';
import {
  enqueuePublicVerificationRequest,
  processNextPublicVerificationRequest,
  purgeExpiredPublicVerificationRequests,
} from '../src/verification-request-intake.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { createTestClock } from './helpers/clock.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';
import { seedIdentityFixtures } from './helpers/seed.ts';
import { createTestIdentityCertificate } from './helpers/tls-certificate.ts';

describe('A-02 (009) Email Verification integration (OTP lifecycle, anti-enumeration, concurrency, Claim Check, NFR-SEC-02)', () => {
  let env: IsolatedIdentityEnv;
  let config: IdentityConfig;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const logs: SafeAuthLogEntry[] = [];
  const clock = createTestClock('2026-11-30T10:00:00.000Z');
  const INTERNAL_KEY = 'test-internal-service-key-min-32-chars!!';
  const CLAIM_CHECK_KEY = 'test-claim-check-service-key-min-32-ch!';

  let nextAuditWriterHook: MandatoryAuditWriter | undefined;
  let nextCollectorHook: AuditCollectorForwarder | undefined;
  let limiterShouldFailClosed = false;
  let afterRequestQuotaCheck: (() => Promise<void>) | undefined;
  let beforeRegistrationIssue: (() => void) | undefined;
  let duringRegistrationAudit: (() => void) | undefined;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment({ migrate: true });
    config = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
      OTP_HMAC_SECRET: 'test-otp-hmac-secret-minimum-32-chars!!',
      CLAIM_CHECK_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
      INTERNAL_SERVICE_KEY: INTERNAL_KEY,
      CLAIM_CHECK_SERVICE_KEY: CLAIM_CHECK_KEY,
    });

    const authService = createIdentityAuthService({
      config,
      pool: env.pool,
      now: () => clock.now(),
    });

    const registerLimiter = createRegisterRateLimiter({
      redis: env.redis,
      hmacSecret: config.rateLimitHmacSecret,
    });

    const realVerificationLimiter = createVerificationLimiter({
      redis: env.redis,
      hmacSecret: config.rateLimitHmacSecret,
      strictRedis: true,
    });

    const verificationLimiter: typeof realVerificationLimiter = {
      async consumeRequestQuota(email, ip) {
        if (limiterShouldFailClosed) {
          return { allowed: false, enforced: false, degraded: true };
        }
        const decision = await realVerificationLimiter.consumeRequestQuota(email, ip);
        await afterRequestQuotaCheck?.();
        return decision;
      },
      async acquireResendCooldown(email) {
        if (limiterShouldFailClosed) {
          return { allowed: false, enforced: false, remainingSeconds: 60, degraded: true };
        }
        return realVerificationLimiter.acquireResendCooldown(email);
      },
      async checkResendCooldown(email) {
        if (limiterShouldFailClosed) {
          return { allowed: false, enforced: false, remainingSeconds: 60, degraded: true };
        }
        return realVerificationLimiter.checkResendCooldown!(email);
      },
      async setResendCooldownFromIssuedAt(email, issuedAt, currentNow) {
        await realVerificationLimiter.setResendCooldownFromIssuedAt!(email, issuedAt, currentNow);
      },
      async consumeVerifyQuota(email, ip) {
        if (limiterShouldFailClosed) {
          return { allowed: false, enforced: false, degraded: true };
        }
        return realVerificationLimiter.consumeVerifyQuota(email, ip);
      },
    };

    const verificationHandlers = createEmailVerificationHandlers({
      config,
      pool: env.pool,
      rateLimiter: verificationLimiter,
      now: () => clock.now(),
      mandatoryAuditWriter: async (tx, ev, cfg) => {
        if (nextAuditWriterHook) {
          await nextAuditWriterHook(tx, ev, cfg);
        }
      },
      auditForwarder: async (ids) => {
        if (nextCollectorHook) {
          await nextCollectorHook(ids);
        }
      },
    });

    const registerV1 = createRegisterCustomerHandler({
      config,
      pool: env.pool,
      now: () => clock.now(),
      rateLimiter: registerLimiter,
      verificationLimiter,
      beforeOutboxInsertHook: () => beforeRegistrationIssue?.(),
      mandatoryAuditWriter: () => Promise.resolve(duringRegistrationAudit?.()),
    });

    const server = createIdentityHttpServer({
      config,
      logSink: (entry) => logs.push(entry),
      handlers: {
        ...authService.handlers,
        registerV1,
        ...verificationHandlers,
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    clock.setNow('2026-11-30T10:00:00.000Z');
    logs.length = 0;
    nextAuditWriterHook = undefined;
    nextCollectorHook = undefined;
    limiterShouldFailClosed = false;
    afterRequestQuotaCheck = undefined;
    beforeRegistrationIssue = undefined;
    duringRegistrationAudit = undefined;
    await env.redis.flushall();
    await env.resetDb();
    await seedIdentityFixtures(env.databaseUrl);
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    if (env) await env.cleanup();
  });

  async function extractLatestClaimOtpForEmail(email: string): Promise<{ claimId: string; otp: string }> {
    const res = await env.pool.query<{
      claim_id: string;
      encrypted_payload: string;
    }>(
      `SELECT ccp."claim_id", ccp."encrypted_payload"
         FROM "claim_check_payloads" ccp
         JOIN "users" u ON u."id" = ccp."user_id"
         JOIN "email_verification_challenges" evc ON evc."id" = ccp."challenge_id"
        WHERE u."email" = $1 AND evc."status" = 'PENDING'
        ORDER BY evc."issued_at" DESC
        LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    const row = res.rows[0];
    if (!row) throw new Error(`No PENDING claim payload found for ${email}`);
    const payload = decryptClaimCheckPayload(config.claimCheckEncryptionKey, row.encrypted_payload);
    return { claimId: row.claim_id, otp: payload.otp };
  }

  async function registerCustomer(email: string, ip = '198.51.100.1') {
    return fetch(`${baseUrl}/api/v1/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': ip,
      },
      body: JSON.stringify({
        fullName: 'Nguyễn Minh Hoàng',
        email,
        password: 'chuyen tau cuoi he 2026',
      }),
    });
  }

  async function publicRequestOtp(email: string, ip = '198.51.100.2') {
    return fetch(`${baseUrl}/api/v1/identity/email-verification/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': ip,
      },
      body: JSON.stringify({ email }),
    });
  }

  async function processPublicRequest() {
    return processNextPublicVerificationRequest({
      pool: env.pool,
      encryptionKey: config.claimCheckEncryptionKey,
      now: clock.now,
      issue: createPublicVerificationIssuer({
        config,
        now: clock.now,
        mandatoryAuditWriter: async (tx, event, cfg) => {
          await nextAuditWriterHook?.(tx, event, cfg);
        },
      }),
    });
  }

  async function verifyOtp(
    body: { email?: string; otp: string; sessionMode?: 'authenticated' },
    cookie?: string,
    ip = '198.51.100.3'
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Internal-Service-Key': INTERNAL_KEY,
      'X-Original-Client-IP': ip,
    };
    if (cookie) headers['Cookie'] = cookie;
    return fetch(`${baseUrl}/api/v1/identity/email-verification/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function signInCookie(email: string) {
    const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:3000' },
      body: JSON.stringify({ email, password: 'chuyen tau cuoi he 2026', rememberMe: false }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    expect(cookie).not.toBe('');
    return cookie;
  }

  it('keeps the email quota intact when Redis rejects a public request on IP quota', async () => {
    const saturatedIp = '198.51.100.10';
    const target = 'quota-target@example.test';
    const warmup = await Promise.all(Array.from({ length: VERIF_REQ_IP_LIMIT }, (_, i) =>
      publicRequestOtp(`quota-warmup-${i}@example.test`, saturatedIp)
    ));
    expect(warmup.map(({ status }) => status)).toEqual(Array(VERIF_REQ_IP_LIMIT).fill(200));

    const throttled = await Promise.all(Array.from({ length: VERIF_REQ_ID_LIMIT }, () =>
      publicRequestOtp(target, saturatedIp)
    ));
    expect(throttled.map(({ status }) => status)).toEqual(Array(VERIF_REQ_ID_LIMIT).fill(429));
    expect(Number(throttled[0]!.headers.get('retry-after'))).toBeGreaterThan(0);

    const fromFreshIp = await Promise.all(Array.from({ length: VERIF_REQ_ID_LIMIT + 1 }, () =>
      publicRequestOtp(target, '198.51.100.11')
    ));
    expect(fromFreshIp.map(({ status }) => status).sort()).toEqual([...Array(VERIF_REQ_ID_LIMIT).fill(200), 429]);
    const { rows } = await env.pool.query('SELECT count(*)::int AS receipts FROM "email_verification_request_receipts"');
    expect(rows).toEqual([{ receipts: VERIF_REQ_IP_LIMIT + VERIF_REQ_ID_LIMIT }]);
  });

  it('A-01 new registration emits initial A-02 challenge, AES Claim Check, PII-free notification outbox, while duplicate registration does not', async () => {
    const r1 = await registerCustomer('newbie.a02@example.com');
    expect(r1.status).toBe(200);

    const { claimId, otp } = await extractLatestClaimOtpForEmail('newbie.a02@example.com');
    expect(otp).toMatch(/^\d{6}$/);

    // Outbox notification event exists with ZERO email and ZERO OTP
    const outboxRes = await env.pool.query<{ payload: Record<string, unknown>; aggregate_id: string }>(
      `SELECT "aggregate_id", "payload" FROM "outbox_events" WHERE "aggregate_type" = 'notification'`
    );
    expect(outboxRes.rows).toHaveLength(1);
    const outboxSerialized = JSON.stringify(outboxRes.rows[0]!.payload);
    expect(outboxRes.rows[0]!.aggregate_id).toBe(claimId);
    expect(outboxSerialized).not.toContain('newbie.a02@example.com');
    expect(outboxSerialized).not.toContain(otp);

    // Claim Check consume endpoint reveals OTP & email to Notification Service
    const ccRes = await fetch(`${baseUrl}/api/internal/claim-check/consume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Claim-Check-Key': CLAIM_CHECK_KEY,
        'X-Service-Id': 'notification-service',
      },
      body: JSON.stringify({ claimId, attemptNumber: 1 }),
    });
    expect(ccRes.status).toBe(200);
    const ccJson = await ccRes.json();
    expect(ccJson).toMatchObject({
      deliver: true,
      toEmail: 'newbie.a02@example.com',
      otp,
    });

    // Duplicate registration (anti-enumeration) must NOT supersede or create a second OTP
    const r2 = await registerCustomer('newbie.a02@example.com', '198.51.100.99');
    expect(r2.status).toBe(200);
    const challengesRes = await env.pool.query<{ id: string }>(
      `SELECT evc."id" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id" WHERE u."email" = $1`,
      ['newbie.a02@example.com']
    );
    expect(challengesRes.rows).toHaveLength(1);
  });

  it('returns the neutral response while the account worker is paused and keeps the receipt private', async () => {
    const email = 'paused-receipt@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    clock.advanceSeconds(61);
    const before = await env.pool.query(`SELECT "id" FROM "email_verification_challenges"`);
    let issueAuditCalls = 0;
    nextAuditWriterHook = async () => { issueAuditCalls++; };

    const result = await publicRequestOtp(email);
    expect(result.status).toBe(200);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(PublicVerificationRequestResponseSchema.parse(await result.json()).accepted).toBe(true);
    expect(issueAuditCalls).toBe(0);
    const unchanged = await env.pool.query(`SELECT "id" FROM "email_verification_challenges"`);
    expect(unchanged.rows).toEqual(before.rows);
    const receipts = await env.pool.query(`SELECT * FROM "email_verification_request_receipts"`);
    expect(receipts.rows).toHaveLength(1);
    expect(JSON.stringify(receipts.rows)).not.toContain(email);
    expect(await processPublicRequest()).toBe('COMPLETED');
    expect(issueAuditCalls).toBe(2);
    expect(await processPublicRequest()).toBe('EMPTY');
  });

  it('rejects malformed email before using any receipt quota and preserves a valid UTF-8 address', async () => {
    const invalid = await publicRequestOtp('first\u0000last@example.com');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await env.redis.keys('ev:req:*')).toEqual([]);
    expect(await processPublicRequest()).toBe('EMPTY');

    const email = 'điện.ảnh+vé@example.com';
    expect((await publicRequestOtp(`  ${email.toUpperCase()}  `)).status).toBe(200);
    const processedEmails: string[] = [];
    expect(await processNextPublicVerificationRequest({
      pool: env.pool,
      encryptionKey: config.claimCheckEncryptionKey,
      now: clock.now,
      issue: async (_transaction, receipt) => { processedEmails.push(receipt.email); },
    })).toBe('COMPLETED');
    expect(processedEmails).toEqual([email]);
  });

  it('processes parallel receipts for one address without duplicate issuance', async () => {
    const email = 'parallel-receipts@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    clock.advanceSeconds(61);
    const accepted = await Promise.all([publicRequestOtp(email), publicRequestOtp(email)]);
    expect(accepted.map(({ status }) => status)).toEqual([200, 200]);
    expect(await Promise.all([processPublicRequest(), processPublicRequest()])).toEqual(['COMPLETED', 'COMPLETED']);
    const challenge = await env.pool.query(
      `SELECT "status" FROM "email_verification_challenges" WHERE "email_snapshot" = $1 ORDER BY "issued_at"`,
      [email]
    );
    expect(challenge.rows).toEqual([{ status: 'SUPERSEDED' }, { status: 'PENDING' }]);
    expect(await processPublicRequest()).toBe('EMPTY');
  });

  it('purges expired receipts and ignores receipts accepted before the matching account existed', async () => {
    const email = 'registered-later@example.com';
    expect((await publicRequestOtp(email)).status).toBe(200);
    clock.advanceSeconds(1);
    await env.pool.query(
      `INSERT INTO "users" ("name", "email", "created_at") VALUES ('Fixture', $1, $2)`,
      [email, clock.now()]
    );
    expect(await processPublicRequest()).toBe('COMPLETED');
    expect((await env.pool.query('SELECT "id" FROM "email_verification_challenges"')).rows).toEqual([]);

    expect((await publicRequestOtp(email)).status).toBe(200);
    clock.advanceMinutes(5);
    expect(await processPublicRequest()).toBe('EMPTY');
    expect(await purgeExpiredPublicVerificationRequests({ pool: env.pool, now: clock.now })).toBe(1);
    expect((await env.pool.query('SELECT "id" FROM "email_verification_request_receipts"')).rows).toEqual([]);
  });

  it('cannot reuse ciphertext under a different receipt ID and discards it after bounded retries', async () => {
    const email = 'receipt-cipher-context@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    clock.advanceSeconds(61);
    expect((await publicRequestOtp(email)).status).toBe(200);
    await env.pool.query(
      `UPDATE "email_verification_request_receipts" SET "id" = gen_random_uuid()`
    );

    for (const waitSeconds of [1, 2, 4, 8]) {
      expect(await processPublicRequest()).toBe('RETRY_SCHEDULED');
      expect(await processPublicRequest()).toBe('EMPTY');
      clock.advanceSeconds(waitSeconds);
    }
    expect(await processPublicRequest()).toBe('DISCARDED');
    expect(await processPublicRequest()).toBe('EMPTY');
    expect((await env.pool.query(`SELECT "id" FROM "email_verification_challenges" WHERE "email_snapshot" = $1`, [email])).rows).toHaveLength(1);
  });

  it('maintains 6-case public request anti-enumeration uniformity and eligibility rules (ACTIVE-only)', async () => {
    await registerCustomer('unverified@example.com');
    // Immediately after A-01 registration, A-02 resend cooldown is already active (`#15`) -> does NOT supersede OTP #1
    const blockedEarlyRes = await publicRequestOtp('unverified@example.com', '198.51.101.9');
    expect(blockedEarlyRes.status).toBe(200);
    const earlyCountRes = await env.pool.query<{ count: string }>(
      `SELECT count(evc."id")::text AS "count"
         FROM "email_verification_challenges" evc
         JOIN "users" u ON u."id" = evc."user_id"
        WHERE u."email" = $1`,
      ['unverified@example.com']
    );
    expect(Number(earlyCountRes.rows[0]!.count)).toBe(1);

    clock.advanceSeconds(61);
    const cdKeys = await env.redis.keys('ev:req:cd:*');
    if (cdKeys.length > 0) await env.redis.del(...cdKeys);
    await registerCustomer('verified@example.com');
    await env.pool.query(`UPDATE "users" SET "email_verified" = true WHERE "email" = $1`, ['verified@example.com']);
    await registerCustomer('locked@example.com');
    await env.pool.query(`UPDATE "users" SET "status" = 'LOCKED' WHERE "email" = $1`, ['locked@example.com']);
    await registerCustomer('pending-closure@example.com');
    await env.pool.query(`UPDATE "users" SET "status" = 'PENDING_CLOSURE' WHERE "email" = $1`, ['pending-closure@example.com']);
    await registerCustomer('deleted@example.com');
    await env.pool.query(`UPDATE "users" SET "status" = 'DELETED' WHERE "email" = $1`, ['deleted@example.com']);

    const emails = [
      'unverified@example.com',
      'never.registered@example.com',
      'verified@example.com',
      'locked@example.com',
      'pending-closure@example.com',
      'deleted@example.com',
    ];

    const responses = [];
    for (let i = 0; i < emails.length; i++) {
      const res = await publicRequestOtp(emails[i]!, `198.51.101.${10 + i}`);
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
      const parsed = PublicVerificationRequestResponseSchema.parse(await res.json());
      expect(parsed.message).toBe(UNIFIED_VERIFICATION_RESEND_MESSAGE);
      responses.push(parsed);
    }

    // All 6 payloads must match byte-for-byte
    expect(new Set(responses.map((r) => JSON.stringify(r))).size).toBe(1);
    const receipts = await env.pool.query<{ size: number }>(
      'SELECT length("encrypted_input") AS size FROM "email_verification_request_receipts"'
    );
    expect(receipts.rows).toHaveLength(7);
    expect(new Set(receipts.rows.map(({ size }) => size)).size).toBe(1);
    for (let i = 0; i < 7; i++) expect(await processPublicRequest()).toBe('COMPLETED');

    // Only unverified ACTIVE account rolled into a new (2nd) challenge; verified/locked/pending_closure/deleted stayed untouched at 1
    const challengeCounts = await env.pool.query<{ email: string; count: string }>(
      `SELECT u."email", count(evc."id")::text AS "count"
         FROM "users" u
         JOIN "email_verification_challenges" evc ON evc."user_id" = u."id"
        WHERE u."email" = ANY($1::text[])
        GROUP BY u."email"`,
      [emails.filter((e) => e !== 'never.registered@example.com')]
    );
    const byEmail = Object.fromEntries(challengeCounts.rows.map((r) => [r.email, Number(r.count)]));
    expect(byEmail['unverified@example.com']).toBe(2);
    expect(byEmail['verified@example.com']).toBe(1);
    expect(byEmail['locked@example.com']).toBe(1);
    expect(byEmail['pending-closure@example.com']).toBe(1);
    expect(byEmail['deleted@example.com']).toBe(1);
  });

  it('maintains response and timing parity across 11 public verify rejections', async () => {
    // Issue the expiring fixture first so the other cases remain eligible.
    await registerCustomer('case2-expired@example.com');
    const { otp: expiredOtp } = await extractLatestClaimOtpForEmail('case2-expired@example.com');
    clock.advanceSeconds(15 * 60 + 1);

    await registerCustomer('case1-wrong@example.com');
    const { otp: correctOtp } = await extractLatestClaimOtpForEmail('case1-wrong@example.com');
    const wrongOtp = correctOtp === '999999' ? '888888' : '999999';

    await registerCustomer('case3-consumed@example.com');
    const { otp: consumedOtp } = await extractLatestClaimOtpForEmail('case3-consumed@example.com');
    const consumed = await verifyOtp({ email: 'case3-consumed@example.com', otp: consumedOtp }, undefined, '198.51.102.3');
    expect(consumed.status).toBe(200);

    await registerCustomer('case4-revoked@example.com');
    const { otp: revokedOtp } = await extractLatestClaimOtpForEmail('case4-revoked@example.com');
    for (let i = 0; i < 5; i++) {
      const rejected = await verifyOtp(
        { email: 'case4-revoked@example.com', otp: revokedOtp === '000000' ? '000001' : '000000' },
        undefined,
        `198.51.102.${10 + i}`
      );
      expect(rejected.status).toBe(400);
    }

    await registerCustomer('case5-sup@example.com');
    const { otp: oldOtp } = await extractLatestClaimOtpForEmail('case5-sup@example.com');
    clock.advanceSeconds(61);
    const cooldownKeys = await env.redis.keys('ev:req:cd:*');
    if (cooldownKeys.length > 0) await env.redis.del(...cooldownKeys);
    await publicRequestOtp('case5-sup@example.com', '198.51.102.16');
    expect(await processPublicRequest()).toBe('COMPLETED');

    await env.pool.query(
      `INSERT INTO "users" ("id", "name", "email", "email_verified", "status")
       VALUES ('01945000-0000-7000-8000-000000000106', 'No OTP', 'case6-none@example.com', false, 'ACTIVE')`
    );

    const rejectionCases = [
      ['wrong', 'case1-wrong@example.com', wrongOtp],
      ['expired', 'case2-expired@example.com', expiredOtp],
      ['consumed', 'case3-consumed@example.com', consumedOtp],
      ['revoked', 'case4-revoked@example.com', revokedOtp],
      ['superseded', 'case5-sup@example.com', oldOtp],
      ['no-challenge', 'case6-none@example.com', '123456'],
      ['missing', 'case7-missing@example.com', '123456'],
      ['already-verified', 'verified@example.com', '654321'],
    ];
    for (const [status, email, registrationIp] of [
      ['LOCKED', 'case9-locked@example.com', '198.51.102.90'],
      ['PENDING_CLOSURE', 'case10-pc@example.com', '198.51.102.91'],
      ['DELETED', 'case11-del@example.com', '198.51.102.92'],
    ]) {
      await registerCustomer(email, registrationIp);
      const { otp } = await extractLatestClaimOtpForEmail(email);
      await env.pool.query(`UPDATE "users" SET "status" = $1 WHERE "email" = $2`, [status, email]);
      rejectionCases.push([status, email, otp]);
    }

    async function measureRejection([label, email, otp]: string[], index: number) {
      const startedAt = performance.now();
      const response = await verifyOtp({ email, otp }, undefined, `198.51.102.${30 + index}`);
      const body = await response.json();
      const elapsedMs = performance.now() - startedAt;
      expect(response.status, label).toBe(400);
      expect(response.headers.getSetCookie(), label).toEqual([]);
      expect(body, label).toEqual({
        success: false,
        error: {
          code: 'EMAIL_VERIFICATION_REJECTED',
          message: UNIFIED_VERIFICATION_REJECTED_MESSAGE,
        },
      });
      return { label, elapsedMs };
    }

    const sequential = [];
    const concurrent = [];
    // Four measurements per case keep the wrong-OTP fixtures below the fifth-attempt transition.
    for (let round = 0; round < 2; round++) {
      for (const [index, fixture] of rejectionCases.entries()) {
        sequential.push(await measureRejection(fixture, index));
      }
      concurrent.push(...await Promise.all(rejectionCases.map(measureRejection)));
    }
    for (const [mode, samples] of [['sequential', sequential], ['concurrent', concurrent]] as const) {
      console.info('A-02 public verify rejection latency (ms)', mode, samples.map(({ label, elapsedMs }) =>
        `${label}=${elapsedMs.toFixed(1)}`
      ).join(' '));
      for (const { label, elapsedMs } of samples) {
        expect(elapsedMs, `${mode}: ${label}`).toBeGreaterThanOrEqual(90);
      }
    }
  });

  it('allows success up to 5th attempt (4 wrong + 1 right), locks atomically on 5th wrong, and survives concurrency race', async () => {
    await registerCustomer('four-then-right@example.com');
    const { otp } = await extractLatestClaimOtpForEmail('four-then-right@example.com');
    const badOtp = otp === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) {
      const failRes = await verifyOtp({ email: 'four-then-right@example.com', otp: badOtp }, undefined, `198.51.103.${i}`);
      expect(failRes.status).toBe(400);
    }
    const passRes = await verifyOtp({ email: 'four-then-right@example.com', otp }, undefined, '198.51.103.5');
    expect(passRes.status).toBe(200);
    expect(passRes.headers.getSetCookie()).toEqual([]);
    const parsedPass = VerifyEmailOtpSuccessResponseSchema.parse(await passRes.json());
    expect(parsedPass.sessionMode).toBe('unauthenticated');
    expect(parsedPass.nextAction).toBe('login');

    // Concurrency around threshold 5: 3 wrong first, then race 4 wrong + 1 right simultaneously
    await registerCustomer('race5@example.com');
    const { otp: raceOtp } = await extractLatestClaimOtpForEmail('race5@example.com');
    const wrongOtp = raceOtp === '000000' ? '222222' : '000000';
    for (let i = 0; i < 3; i++) {
      await verifyOtp({ email: 'race5@example.com', otp: wrongOtp }, undefined, `198.51.104.${i}`);
    }
    const racers = await Promise.all([
      verifyOtp({ email: 'race5@example.com', otp: wrongOtp }, undefined, '198.51.104.10'),
      verifyOtp({ email: 'race5@example.com', otp: wrongOtp }, undefined, '198.51.104.11'),
      verifyOtp({ email: 'race5@example.com', otp: raceOtp }, undefined, '198.51.104.12'),
    ]);
    const okCount = racers.filter((r) => r.status === 200).length;
    expect(okCount).toBeLessThanOrEqual(1);
    const challengeRow = await env.pool.query<{ failed_attempts: number; status: string }>(
      `SELECT evc."failed_attempts", evc."status" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id" WHERE u."email" = 'race5@example.com'`
    );
    expect(challengeRow.rows[0]!.failed_attempts).toBeLessThanOrEqual(5);
    expect(['CONSUMED', 'REVOKED']).toContain(challengeRow.rows[0]!.status);
  });

  it('invalidates OTP on A-04 email_version increment (even E1 -> E2 -> E1)', async () => {
    await registerCustomer('e1@example.com');
    const { claimId, otp } = await extractLatestClaimOtpForEmail('e1@example.com');

    // Simulate A-04 email version bump (e.g., E1 -> E2 -> E1)
    await env.pool.query(`UPDATE "users" SET "email_version" = 3 WHERE "email" = 'e1@example.com'`);

    const ccRes = await fetch(`${baseUrl}/api/internal/claim-check/consume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Claim-Check-Key': CLAIM_CHECK_KEY,
        'X-Service-Id': 'notification-service',
      },
      body: JSON.stringify({ claimId, attemptNumber: 1 }),
    });
    expect(ccRes.status).toBe(410);
    expect(await ccRes.json()).toEqual({ deliver: false, reasonCode: 'EMAIL_VERSION_MISMATCH' });

    const verRes = await verifyOtp({ email: 'e1@example.com', otp });
    expect(verRes.status).toBe(400);
  });

  it('denies Claim Check when a same-version payload no longer matches the current recipient', async () => {
    const email = 'current-claim-address@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    const { claimId } = await extractLatestClaimOtpForEmail(email);
    const { rows: payloads } = await env.pool.query<{ encrypted_payload: string }>(
      `SELECT "encrypted_payload" FROM "claim_check_payloads" WHERE "claim_id" = $1`,
      [claimId]
    );
    const payload = decryptClaimCheckPayload(config.claimCheckEncryptionKey, payloads[0]!.encrypted_payload);
    const inconsistentPayload = encryptClaimCheckPayload(config.claimCheckEncryptionKey, {
      ...payload,
      toEmail: 'former-claim-address@example.com',
    });
    await env.pool.query(
      `UPDATE "claim_check_payloads" SET "encrypted_payload" = $2 WHERE "claim_id" = $1`,
      [claimId, inconsistentPayload]
    );

    const result = await fetch(`${baseUrl}/api/internal/claim-check/consume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Claim-Check-Key': CLAIM_CHECK_KEY,
        'X-Service-Id': 'notification-service',
      },
      body: JSON.stringify({ claimId, attemptNumber: 1 }),
    });
    expect(result.status).toBe(410);
    expect(await result.json()).toEqual({ deliver: false, reasonCode: 'EMAIL_VERSION_MISMATCH' });
    const { rows } = await env.pool.query(
      `SELECT "consume_count", "last_consumed_at" FROM "claim_check_payloads" WHERE "claim_id" = $1`,
      [claimId]
    );
    expect(rows).toEqual([{ consume_count: 0, last_consumed_at: null }]);
  });

  it('distinguishes an authoritative session lookup outage from a missing session during resend', async () => {
    const email = 'resend-session-outage@example.test';
    expect((await registerCustomer(email)).status).toBe(200);
    const cookie = await signInCookie(email);

    async function send() {
      return fetch(`${baseUrl}/api/v1/identity/email-verification/send-authenticated`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Service-Key': INTERNAL_KEY, Cookie: cookie },
        body: '{}',
      });
    }

    const query = vi.spyOn(env.pool, 'query');
    try {
      query.mockRejectedValueOnce(new Error('Simulated session query outage'));
      const response = await send();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: 'SERVICE_DEGRADED', message: UNIFIED_VERIFICATION_SYSTEM_ERROR_MESSAGE },
      });
      expect(response.headers.get('set-cookie')).toBeNull();
    } finally {
      query.mockRestore();
    }

    await env.pool.query(
      'DELETE FROM "sessions" WHERE "user_id" = (SELECT "id" FROM "users" WHERE "email" = $1)',
      [email]
    );
    const missing = await send();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(await env.redis.keys('ev:req:id:*')).toHaveLength(0);
    const { rows } = await env.pool.query('SELECT "status" FROM "email_verification_challenges" WHERE "email_snapshot" = $1', [email]);
    expect(rows).toEqual([{ status: 'PENDING' }]);
  });

  it('binds authenticated resend to the displayed email before quota or issuance', async () => {
    const email = 'resend-current-account@example.test';
    expect((await registerCustomer(email)).status).toBe(200);
    const cookie = await signInCookie(email);
    clock.advanceSeconds(61);

    function send(body: string) {
      return fetch(`${baseUrl}/api/v1/identity/email-verification/send-authenticated`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Service-Key': INTERNAL_KEY, Cookie: cookie },
        body,
      });
    }

    const invalid = await send(JSON.stringify({ email: 'invalid' }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });

    const previous = await send(JSON.stringify({ email: 'resend-previous-account@example.test' }));
    expect(previous.status).toBe(403);
    expect(await previous.json()).toMatchObject({ error: { code: 'USER_MISMATCH' } });
    expect(await env.redis.keys('ev:req:id:*')).toHaveLength(0);
    expect(await env.redis.keys('ev:req:ip:*')).toHaveLength(0);
    const { rows: before } = await env.pool.query(
      'SELECT "status" FROM "email_verification_challenges" WHERE "email_snapshot" = $1',
      [email]
    );
    expect(before).toEqual([{ status: 'PENDING' }]);

    const current = await send(JSON.stringify({ email: ` ${email.toUpperCase()} ` }));
    expect(current.status).toBe(200);
    expect(AuthenticatedSendVerificationResponseSchema.parse(await current.json()).sent).toBe(true);
    const { rows: after } = await env.pool.query(
      'SELECT "status" FROM "email_verification_challenges" WHERE "email_snapshot" = $1 ORDER BY "issued_at"',
      [email]
    );
    expect(after).toEqual([{ status: 'SUPERSEDED' }, { status: 'PENDING' }]);
  });

  it('preserves authenticated OTP intent when a cookie is missing, expired, or bound to another email', async () => {
    const email = 'verify-session-intent@example.test';
    expect((await registerCustomer(email)).status).toBe(200);
    const cookie = await signInCookie(email);
    const { otp } = await extractLatestClaimOtpForEmail(email);
    const body = { email, otp, sessionMode: 'authenticated' } as const;

    const noCookie = await verifyOtp(body);
    expect(noCookie.status).toBe(401);
    expect(await noCookie.json()).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });

    const mismatched = await verifyOtp({ ...body, email: 'different@example.test' }, cookie);
    expect(mismatched.status).toBe(403);
    expect(await mismatched.json()).toMatchObject({ error: { code: 'USER_MISMATCH' } });

    const query = vi.spyOn(env.pool, 'query');
    try {
      query.mockRejectedValueOnce(new Error('Simulated session query outage'));
      const response = await verifyOtp(body, cookie);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'SERVICE_DEGRADED' } });
    } finally {
      query.mockRestore();
    }

    await env.pool.query(
      `UPDATE "sessions" SET "expires_at" = $2, "idle_expires_at" = $2
         WHERE "user_id" = (SELECT "id" FROM "users" WHERE "email" = $1)`,
      [email, clock.now()]
    );
    const expired = await verifyOtp(body, cookie);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(expired.headers.get('set-cookie')).toBeNull();
    expect(await env.redis.keys('ev:ver:*')).toHaveLength(0);
    const { rows } = await env.pool.query(
      `SELECT evc."status", evc."failed_attempts", u."email_verified"
         FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id"
        WHERE u."email" = $1`,
      [email]
    );
    expect(rows).toEqual([{ status: 'PENDING', failed_attempts: 0, email_verified: false }]);

    const liveCookie = await signInCookie(email);
    const verified = await verifyOtp(body, liveCookie);
    expect(verified.status).toBe(200);
    expect(VerifyEmailOtpSuccessResponseSchema.parse(await verified.json())).toMatchObject({
      sessionMode: 'authenticated',
      user: { emailVerified: true },
    });
  });

  it('rejects authenticated resend if email changes after the session read and quota check', async () => {
    const oldEmail = 'old-auth-send-address@example.com';
    const newEmail = 'new-auth-send-address@example.com';
    expect((await registerCustomer(oldEmail)).status).toBe(200);
    const login = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'http://127.0.0.1:3000' },
      body: JSON.stringify({ email: oldEmail, password: 'chuyen tau cuoi he 2026', rememberMe: false }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    expect(cookie).not.toBe('');
    clock.advanceSeconds(61);

    async function send() {
      return fetch(`${baseUrl}/api/v1/identity/email-verification/send-authenticated`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Service-Key': INTERNAL_KEY, Cookie: cookie },
        body: '{}',
      });
    }

    afterRequestQuotaCheck = async () => {
      afterRequestQuotaCheck = undefined;
      await env.pool.query(
        `UPDATE "users" SET "email" = $2, "email_version" = 2 WHERE "email" = $1`,
        [oldEmail, newEmail]
      );
    };
    const rejected = await send();
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'EMAIL_VERIFICATION_REJECTED' } });
    expect(rejected.headers.get('set-cookie')).toBeNull();
    const { rows: beforeRetry } = await env.pool.query(
      `SELECT evc."email_snapshot", evc."email_version", evc."status"
         FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id"
        WHERE u."email" = $1`,
      [newEmail]
    );
    expect(beforeRetry).toEqual([{ email_snapshot: oldEmail, email_version: 1, status: 'PENDING' }]);

    const retried = await send();
    expect(retried.status).toBe(200);
    expect(AuthenticatedSendVerificationResponseSchema.parse(await retried.json()).sent).toBe(true);
    const { rows: afterRetry } = await env.pool.query(
      `SELECT evc."email_snapshot", evc."email_version", evc."status"
         FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id"
        WHERE u."email" = $1 ORDER BY evc."email_version"`,
      [newEmail]
    );
    expect(afterRetry).toEqual([
      { email_snapshot: oldEmail, email_version: 1, status: 'SUPERSEDED' },
      { email_snapshot: newEmail, email_version: 2, status: 'PENDING' },
    ]);
  });

  it('supports authenticated mode: keeps active session, refreshes emailVerified=true, and blocks cross-user mismatch', async () => {
    await registerCustomer('auth.cust@example.com');
    // Sign in via A-03
    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'http://127.0.0.1:3000',
      },
      body: JSON.stringify({
        email: 'auth.cust@example.com',
        password: 'chuyen tau cuoi he 2026',
        rememberMe: false,
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookieHeader = loginRes.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    expect(cookieHeader.length).toBeGreaterThan(0);

    // Immediately after A-01 registration, send-authenticated observes 60s cooldown (#15)
    const earlySendRes = await fetch(`${baseUrl}/api/v1/identity/email-verification/send-authenticated`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.105.1',
        'Cookie': cookieHeader,
      },
      body: JSON.stringify({}),
    });
    expect(earlySendRes.status).toBe(200);
    const earlySendBody = AuthenticatedSendVerificationResponseSchema.parse(await earlySendRes.json());
    expect(earlySendBody.sent).toBe(false);

    clock.advanceSeconds(61);

    // Send authenticated OTP after cooldown
    const sendRes = await fetch(`${baseUrl}/api/v1/identity/email-verification/send-authenticated`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.105.1',
        'Cookie': cookieHeader,
      },
      body: JSON.stringify({}),
    });
    expect(sendRes.status).toBe(200);
    const sendBody = AuthenticatedSendVerificationResponseSchema.parse(await sendRes.json());
    expect(sendBody.sent).toBe(true);

    const { otp } = await extractLatestClaimOtpForEmail('auth.cust@example.com');

    // Cross-account probe while logged in must return 403 USER_MISMATCH
    const mismatchRes = await verifyOtp({ email: 'other@example.com', otp }, cookieHeader, '198.51.105.2');
    expect(mismatchRes.status).toBe(403);

    // Valid OTP in authenticated session keeps session & refreshes emailVerified
    const okRes = await verifyOtp({ otp }, cookieHeader, '198.51.105.3');
    expect(okRes.status).toBe(200);
    const okBody = VerifyEmailOtpSuccessResponseSchema.parse(await okRes.json());
    expect(okBody.sessionMode).toBe('authenticated');
    expect(okBody.nextAction).toBe('continue');
    expect(okBody.user?.emailVerified).toBe(true);

    const sessionRes = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: cookieHeader },
    });
    const sessionJson = (await sessionRes.json()) as { user: { emailVerified: boolean } };
    expect(sessionJson.user.emailVerified).toBe(true);
  });

  it('enforces NFR-SEC-02 Option A audit durability vs collector outage and fail-closed limiter', async () => {
    await registerCustomer('audit-a@example.com');
    const { otp: otp1 } = await extractLatestClaimOtpForEmail('audit-a@example.com');

    // 1) Audit collector fails -> Identity source durable row STILL commits & verifies email!
    nextCollectorHook = async () => {
      throw new Error('Collector unreachable');
    };
    const okDuringCollectorDown = await verifyOtp({ email: 'audit-a@example.com', otp: otp1 });
    expect(okDuringCollectorDown.status).toBe(200);

    const auditRows = await env.pool.query<{
      delivery_status: string;
      original_occurred_at: Date;
      retention_expires_at: Date;
    }>(
      `SELECT "delivery_status", "original_occurred_at", "retention_expires_at" FROM "audit_outbox_events" WHERE "action" = 'EMAIL_VERIFIED'`
    );
    expect(auditRows.rows[0]!.delivery_status).toBe('FAILED');
    const diffDays =
      (new Date(auditRows.rows[0]!.retention_expires_at).getTime() -
        new Date(auditRows.rows[0]!.original_occurred_at).getTime()) /
      (24 * 60 * 60 * 1000);
    expect(diffDays).toBe(30);

    // 2) Mandatory source audit write fails -> transaction rolls back completely, emailVerified stays false
    await registerCustomer('audit-source-down@example.com');
    const { otp: otp2 } = await extractLatestClaimOtpForEmail('audit-source-down@example.com');
    nextCollectorHook = undefined;
    nextAuditWriterHook = async () => {
      throw new Error('Source audit storage failure');
    };
    const resSourceDown = await verifyOtp({ email: 'audit-source-down@example.com', otp: otp2 });
    expect(resSourceDown.status).toBe(503);
    const userRow = await env.pool.query<{ email_verified: boolean }>(
      `SELECT "email_verified" FROM "users" WHERE "email" = 'audit-source-down@example.com'`
    );
    expect(userRow.rows[0]!.email_verified).toBe(false);

    // 3) Security rejection when audit fails -> STILL increments failed_attempts & rejects!
    const badOtp2 = otp2 === '000000' ? '111111' : '000000';
    const rejRes = await verifyOtp({ email: 'audit-source-down@example.com', otp: badOtp2 });
    expect(rejRes.status).toBe(400);
    const chRow = await env.pool.query<{ failed_attempts: number }>(
      `SELECT evc."failed_attempts" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id" WHERE u."email" = 'audit-source-down@example.com'`
    );
    expect(chRow.rows[0]!.failed_attempts).toBe(1);

    // 4) Strict Redis fail-closed -> uniform 503 for real & non-existent email
    limiterShouldFailClosed = true;
    const fcReal = await verifyOtp({ email: 'audit-source-down@example.com', otp: otp2 });
    const fcFake = await verifyOtp({ email: 'nonexistent.fc@example.com', otp: otp2 });
    expect(fcReal.status).toBe(503);
    expect(fcFake.status).toBe(503);
    expect(await fcReal.json()).toEqual(await fcFake.json());
  });

  it('serves Claim Check over TLS with isolated X-Claim-Check-Key and blocks cross-key use (#3)', async () => {
    const httpsMod = await import('node:https');
    const { cert: tlsCertPem, key: tlsKeyPem } = createTestIdentityCertificate();

    await registerCustomer('tls-claim@example.com');
    const { claimId, otp } = await extractLatestClaimOtpForEmail('tls-claim@example.com');

    const tlsConfig = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'https://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-32-chars!!',
      OTP_HMAC_SECRET: 'test-otp-hmac-secret-minimum-32-chars!!',
      CLAIM_CHECK_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      IDENTITY_TRUSTED_WEB_ORIGINS: 'http://127.0.0.1:3000',
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
      INTERNAL_SERVICE_KEY: INTERNAL_KEY,
      CLAIM_CHECK_SERVICE_KEY: CLAIM_CHECK_KEY,
      IDENTITY_TLS_CERT_PEM: tlsCertPem,
      IDENTITY_TLS_KEY_PEM: tlsKeyPem,
      IDENTITY_TLS_CA_PEM: tlsCertPem,
    });

    const lim = createVerificationLimiter({ redis: env.redis, hmacSecret: tlsConfig.rateLimitHmacSecret, strictRedis: true });
    const handlers = createEmailVerificationHandlers({ config: tlsConfig, pool: env.pool, rateLimiter: lim, now: () => clock.now() });
    const tlsServer = createIdentityHttpServer({ config: tlsConfig, handlers });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()));
    const tlsPort = (tlsServer.address() as { port: number }).port;

    const tlsPost = (path: string, headers: Record<string, string>, payload: unknown) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const bodyStr = JSON.stringify(payload);
        const req = httpsMod.request(
          {
            hostname: '127.0.0.1',
            port: tlsPort,
            path,
            method: 'POST',
            ca: tlsCertPem,
            rejectUnauthorized: true,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(bodyStr),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.from(c)));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          }
        );
        req.on('error', reject);
        req.end(bodyStr);
      });

    try {
      const ok = await tlsPost(
        '/api/internal/claim-check/consume',
        { 'x-claim-check-key': CLAIM_CHECK_KEY, 'x-service-id': 'notification-service' },
        { claimId, attemptNumber: 1 }
      );
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ deliver: true, toEmail: 'tls-claim@example.com', otp });

      const missingServiceId = await tlsPost(
        '/api/internal/claim-check/consume',
        { 'x-claim-check-key': CLAIM_CHECK_KEY },
        { claimId, attemptNumber: 2 }
      );
      expect(missingServiceId.status).toBe(403);

      const crossBffToClaim = await tlsPost(
        '/api/internal/claim-check/consume',
        { 'x-internal-service-key': INTERNAL_KEY, 'x-service-id': 'notification-service' },
        { claimId, attemptNumber: 2 }
      );
      expect(crossBffToClaim.status).toBe(403);

      const crossClaimToBff = await tlsPost(
        '/api/v1/identity/email-verification/request',
        { 'x-claim-check-key': CLAIM_CHECK_KEY },
        { email: 'tls-claim@example.com' }
      );
      expect(crossClaimToBff.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it('preserves neutral 200 parity via SAVEPOINT on qualified DB write failure (#4) and sanitizes malicious X-Correlation-Id (#14)', async () => {
    await registerCustomer('sp-fail@example.com');
    clock.advanceSeconds(61);
    const cdKeysSp = await env.redis.keys('ev:req:cd:*');
    if (cdKeysSp.length > 0) await env.redis.del(...cdKeysSp);

    await env.pool.query(`
      CREATE OR REPLACE FUNCTION fail_sp_qualified_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW."email_snapshot" = 'sp-fail@example.com' THEN
          RAISE EXCEPTION 'SIMULATED_QUALIFIED_WRITE_FAILURE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_sp_qualified_insert
        BEFORE INSERT ON "email_verification_challenges"
        FOR EACH ROW EXECUTE FUNCTION fail_sp_qualified_insert();
    `);

    try {
      const rReal = await fetch(`${baseUrl}/api/v1/identity/email-verification/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': INTERNAL_KEY,
          'X-Original-Client-IP': '198.51.106.1',
          'X-Correlation-Id': 'bad<script>\tcorr-id',
        },
        body: JSON.stringify({ email: 'sp-fail@example.com' }),
      });
      const rFake = await publicRequestOtp('sp-missing@example.com', '198.51.106.2');
      expect(rReal.status).toBe(200);
      expect(rFake.status).toBe(200);
      expect(await rReal.text()).toBe(await rFake.text());

      expect(new Set([await processPublicRequest(), await processPublicRequest()])).toEqual(
        new Set(['RETRY_SCHEDULED', 'COMPLETED'])
      );
      // Savepoint rolled back superseded challenge & outbox insert for sp-fail
      const chRes = await env.pool.query<{ status: string }>(
        `SELECT evc."status" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id" WHERE u."email" = 'sp-fail@example.com'`
      );
      expect(chRes.rows).toHaveLength(1);
      expect(chRes.rows[0]!.status).toBe('PENDING');
    } finally {
      await env.pool.query(`DROP TRIGGER IF EXISTS trg_fail_sp_qualified_insert ON "email_verification_challenges"; DROP FUNCTION IF EXISTS fail_sp_qualified_insert();`);
    }
    clock.advanceSeconds(1);
    expect(await processPublicRequest()).toBe('COMPLETED');
    expect(await processPublicRequest()).toBe('EMPTY');

    // Valid safe correlation ID stays bounded and invalid ones never land in audit_outbox_events
    await registerCustomer('corr-check@example.com');
    const { otp } = await extractLatestClaimOtpForEmail('corr-check@example.com');
    const badCorrVerify = await fetch(`${baseUrl}/api/v1/identity/email-verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
        'X-Original-Client-IP': '198.51.106.3',
        'X-Correlation-Id': 'bad;sql\'"drop-table',
      },
      body: JSON.stringify({ email: 'corr-check@example.com', otp }),
    });
    expect(badCorrVerify.status).toBe(200);
    const auditRows = await env.pool.query<{ correlation_id: string }>(
      `SELECT "correlation_id" FROM "audit_outbox_events" WHERE "action" = 'EMAIL_VERIFIED'`
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]!.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([{ committed: false }, { committed: true }])(
    'contains deferred issuance failure or lost worker COMMIT ACK (DB committed: $committed)',
    async ({ committed }) => {
      const email = 'commit-outcome@example.com';
      expect((await registerCustomer(email)).status).toBe(200);
      clock.advanceSeconds(61);
      await env.redis.flushall();

      const immediateForward = vi.fn<AuditCollectorForwarder>();
      nextCollectorHook = immediateForward;
      let commitCalls = 0;
      nextAuditWriterHook = async (tx) => {
        if (!committed) {
          // DDL is rolled back with the transaction when the deferred trigger rejects COMMIT.
          await tx.query(`
            CREATE FUNCTION reject_verification_commit() RETURNS trigger AS $$
            BEGIN
              RAISE EXCEPTION 'Simulated deferred commit rejection';
            END;
            $$ LANGUAGE plpgsql;
            CREATE CONSTRAINT TRIGGER reject_verification_commit
              AFTER INSERT ON "email_verification_challenges"
              DEFERRABLE INITIALLY DEFERRED
              FOR EACH ROW EXECUTE FUNCTION reject_verification_commit();
          `);
        } else {
          const query = tx.query;
          const wrapped = vi.spyOn(tx, 'query');
          wrapped.mockImplementation((async (statement: unknown, ...args: unknown[]) => {
            if (statement === 'COMMIT') {
              wrapped.mockRestore();
              commitCalls++;
              await Reflect.apply(query, tx, [statement, ...args]);
              throw new Error('Simulated unavailable commit result');
            }
            return Reflect.apply(query, tx, [statement, ...args]);
          }) as typeof tx.query);
        }
        nextAuditWriterHook = undefined;
      };

      const result = await publicRequestOtp(email);
      if (committed) {
        await expect(processPublicRequest()).rejects.toThrow('Simulated unavailable commit result');
        expect(commitCalls).toBe(1);
      } else {
        expect(await processPublicRequest()).toBe('RETRY_SCHEDULED');
      }
      const neutral = await publicRequestOtp('commit-control@example.com');
      expect(await processPublicRequest()).toBe('COMPLETED');
      expect(await processPublicRequest()).toBe('EMPTY');
      expect(result.status).toBe(200);
      expect(result.status).toBe(neutral.status);
      expect(await result.text()).toBe(await neutral.text());
      expect(result.headers.get('set-cookie')).toBeNull();
      expect(result.headers.get('retry-after')).toBe(neutral.headers.get('retry-after'));
      expect(immediateForward).not.toHaveBeenCalled();

      const rows = await env.pool.query<{ status: string }>(
        `SELECT evc."status" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id"
          WHERE u."email" = $1 ORDER BY evc."issued_at"`,
        [email]
      );
      expect(rows.rows.map(({ status }) => status)).toEqual(
        committed ? ['SUPERSEDED', 'PENDING'] : ['PENDING']
      );
      const resendAudit = await env.pool.query<{ delivery_status: string }>(
        `SELECT "delivery_status" FROM "audit_outbox_events" WHERE "reason_code" = 'PUBLIC_RESEND_REQUEST'`
      );
      expect(resendAudit.rows).toEqual(
        committed ? [{ delivery_status: 'PENDING' }, { delivery_status: 'PENDING' }] : []
      );
      expect(await env.redis.keys('ev:req:cd:*')).toHaveLength(0);
      if (committed) {
        expect((await publicRequestOtp(email)).status).toBe(200);
        clock.advanceSeconds(61);
        expect(await processPublicRequest()).toBe('COMPLETED');
        expect(await processPublicRequest()).toBe('EMPTY');
        const count = await env.pool.query(`SELECT "id" FROM "audit_outbox_events" WHERE "reason_code" = 'PUBLIC_RESEND_REQUEST'`);
        expect(count.rows).toHaveLength(2);
      } else {
        clock.advanceSeconds(1);
        expect(await processPublicRequest()).toBe('COMPLETED');
        const count = await env.pool.query(`SELECT "id" FROM "audit_outbox_events" WHERE "reason_code" = 'PUBLIC_RESEND_REQUEST'`);
        expect(count.rows).toHaveLength(2);
      }
    }
  );

  it('persists the fifth failed OTP attempt when only its audit is rejected by a deferred constraint', async () => {
    const email = 'deferred-reject-audit@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    const { otp } = await extractLatestClaimOtpForEmail(email);
    const wrongOtp = otp === '000000' ? '000001' : '000000';
    const control = await verifyOtp({ email: 'deferred-reject-control@example.com', otp: wrongOtp });
    expect(control.status).toBe(400);
    await env.pool.query(
      `UPDATE "email_verification_challenges" SET "failed_attempts" = 4 WHERE "email_snapshot" = $1`,
      [email]
    );

    const immediateForward = vi.fn<AuditCollectorForwarder>();
    nextCollectorHook = immediateForward;
    nextAuditWriterHook = async (tx) => {
      await tx.query(`
        CREATE FUNCTION reject_failed_otp_audit() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'Simulated deferred audit rejection';
        END;
        $$ LANGUAGE plpgsql;
        CREATE CONSTRAINT TRIGGER reject_failed_otp_audit
          AFTER INSERT ON "audit_outbox_events"
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW WHEN (NEW."action" = 'OTP_REVOKED_MAX_ATTEMPTS')
          EXECUTE FUNCTION reject_failed_otp_audit();
      `);
    };

    const result = await verifyOtp({ email, otp: wrongOtp });
    expect(result.status).toBe(control.status);
    expect(await result.text()).toBe(await control.text());
    expect(result.headers.get('set-cookie')).toBeNull();
    expect(immediateForward).not.toHaveBeenCalled();
    const challenge = await env.pool.query(
      `SELECT "failed_attempts", "status", "revoked_at"
         FROM "email_verification_challenges" WHERE "email_snapshot" = $1`,
      [email]
    );
    expect(challenge.rows).toEqual([{ failed_attempts: 5, status: 'REVOKED', revoked_at: clock.now() }]);
    const rejectedAudit = await env.pool.query(
      `SELECT "id" FROM "audit_outbox_events" WHERE "action" = 'OTP_REVOKED_MAX_ATTEMPTS'`
    );
    expect(rejectedAudit.rows).toHaveLength(0);
  });

  it('fails closed when the failed OTP attempt itself cannot be committed', async () => {
    const email = 'deferred-attempt-failure@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    const { otp } = await extractLatestClaimOtpForEmail(email);
    const wrongOtp = otp === '000000' ? '000001' : '000000';
    const immediateForward = vi.fn<AuditCollectorForwarder>();
    nextCollectorHook = immediateForward;
    await env.pool.query(`
      CREATE FUNCTION reject_attempt_write() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated deferred attempt rejection';
      END;
      $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER reject_attempt_write
        AFTER UPDATE ON "email_verification_challenges"
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW."failed_attempts" = 1)
        EXECUTE FUNCTION reject_attempt_write();
    `);

    try {
      const result = await verifyOtp({ email, otp: wrongOtp });
      expect(result.status).toBe(503);
      expect(immediateForward).not.toHaveBeenCalled();
      const challenge = await env.pool.query(
        `SELECT "failed_attempts", "status" FROM "email_verification_challenges" WHERE "email_snapshot" = $1`,
        [email]
      );
      expect(challenge.rows).toEqual([{ failed_attempts: 0, status: 'PENDING' }]);
    } finally {
      await env.pool.query(`
        DROP TRIGGER reject_attempt_write ON "email_verification_challenges";
        DROP FUNCTION reject_attempt_write();
      `);
    }
  });

  it('fails closed on a common database receipt error with the Redis cooldown cache populated', async () => {
    const email = 'lookup-outage@example.com';
    expect((await registerCustomer(email)).status).toBe(200);
    expect(await env.redis.keys('ev:req:cd:*')).toHaveLength(1);

    const query = vi.spyOn(env.pool, 'query');
    try {
      query.mockRejectedValueOnce(new Error('Simulated pool outage'));
      const result = await publicRequestOtp(email);
      query.mockRejectedValueOnce(new Error('Simulated pool outage'));
      const control = await publicRequestOtp('lookup-outage-control@example.com');
      expect(result.status).toBe(503);
      expect(control.status).toBe(503);
      expect(await result.text()).toBe(await control.text());
    } finally {
      query.mockRestore();
    }
  });

  it.each(['email_verification_challenges', 'audit_outbox_events'] as const)(
    'rolls back A-01 and returns a system error when the A-02 write fails in %s',
    async (table) => {
      await env.pool.query(`CREATE UNIQUE INDEX test_a02_single_write ON "${table}" ((true))`);
      try {
        const first = await registerCustomer('existing-a02@example.com', '198.51.100.41');
        expect(first.status).toBe(200);
        const neutral = await first.json();
        const state = () => env.pool.query(`
          SELECT (SELECT count(*) FROM users) AS users,
                 (SELECT count(*) FROM accounts) AS accounts,
                 (SELECT count(*) FROM user_role_assignments) AS roles,
                 (SELECT count(*) FROM email_verification_challenges) AS challenges,
                 (SELECT count(*) FROM claim_check_payloads) AS claims,
                 (SELECT count(*) FROM outbox_events) AS events,
                 (SELECT count(*) FROM audit_outbox_events) AS audits
        `);
        const before = (await state()).rows;
        const failed = await registerCustomer('new-a02@example.com', '198.51.100.42');
        expect(failed.status).toBe(500);
        expect(failed.headers.getSetCookie()).toEqual([]);
        expect(RegisterSystemErrorResponseSchema.parse(await failed.json()).code).toBe('INTERNAL_ERROR');
        expect((await state()).rows).toEqual(before);

        const duplicate = await registerCustomer('existing-a02@example.com', '198.51.100.43');
        expect(duplicate.status).toBe(200);
        expect(await duplicate.json()).toEqual(neutral);
        expect((await state()).rows).toEqual(before);
      } finally {
        await env.pool.query('DROP INDEX test_a02_single_write');
      }
    }
  );

  it('starts registration OTP lifetime at issuance and mirrors the remaining cooldown after commit', async () => {
    const email = 'registration-issue-clock@example.com';
    const expectedIssuedAt = new Date(clock.nowMs() + 20_000);
    beforeRegistrationIssue = () => { clock.advanceSeconds(20); };
    duringRegistrationAudit = () => { clock.advanceSeconds(17); };
    expect((await registerCustomer(email)).status).toBe(200);

    const challenges = await env.pool.query<{ issued_at: Date; expires_at: Date }>(
      `SELECT "issued_at", "expires_at" FROM "email_verification_challenges" WHERE "email_snapshot" = $1`,
      [email]
    );
    expect(challenges.rows).toEqual([{
      issued_at: expectedIssuedAt,
      expires_at: new Date(expectedIssuedAt.getTime() + 15 * 60_000),
    }]);
    const keys = await env.redis.keys('ev:req:cd:*');
    expect(keys).toHaveLength(1);
    const ttl = await env.redis.pttl(keys[0]!);
    expect(ttl).toBeGreaterThan(40_000);
    expect(ttl).toBeLessThanOrEqual(43_000);
  });

  it('uses fresh database time when the collector acknowledges after audit expiry', async () => {
    const { relayPendingAuditEvents } = await import('../src/audit-relay.ts');
    await env.pool.query(
      `INSERT INTO "audit_outbox_events" ("id", "correlation_id", "actor_type", "action", "target_user_id", "outcome", "reason_code", "original_occurred_at", "retention_expires_at", "delivery_status")
       VALUES ('01945000-0000-7000-8000-000000000910', 'audit-ack-cutoff', 'SYSTEM', 'OTP_ISSUED', NULL, 'SUCCEEDED', 'ACK_CUTOFF_TEST', clock_timestamp() - interval '30 days' + interval '2 seconds', clock_timestamp() + interval '2 seconds', 'PENDING')`
    );

    const result = await relayPendingAuditEvents({
      pool: env.pool,
      transport: {
        async sendBatch([event]) {
          await env.pool.query(
            `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - clock_timestamp())) + 0.01)::double precision)`,
            [event!.retentionExpiresAt]
          );
        },
      },
    });
    expect(result.attemptedCount).toBe(1);
    expect(result.forwardedCount).toBe(0);
    const { rows } = await env.pool.query(`SELECT "delivery_status", "forwarded_at" FROM "audit_outbox_events" WHERE "reason_code" = 'ACK_CUTOFF_TEST'`);
    expect(rows).toEqual([{ delivery_status: 'PENDING', forwarded_at: null }]);
  });

  it('skips an audit event that expires between selecting a batch and sending it', async () => {
    const { relayPendingAuditEvents } = await import('../src/audit-relay.ts');
    const selectedAt = clock.now();
    const expiresAt = new Date(selectedAt.getTime() + 100);
    await env.pool.query(
      `INSERT INTO "audit_outbox_events" ("id", "correlation_id", "actor_type", "action", "outcome", "reason_code", "original_occurred_at", "retention_expires_at", "delivery_status")
       VALUES ('01945000-0000-7000-8000-000000000911', 'audit-send-cutoff', 'SYSTEM', 'OTP_ISSUED', 'SUCCEEDED', 'SEND_CUTOFF_TEST', $1::timestamptz - interval '30 days', $1, 'PENDING')`,
      [expiresAt]
    );

    const sendBatch = vi.fn();
    const result = await relayPendingAuditEvents({
      pool: env.pool,
      transport: { sendBatch },
      now: vi.fn().mockReturnValueOnce(selectedAt).mockReturnValue(expiresAt),
    });
    expect(sendBatch).not.toHaveBeenCalled();
    expect(result).toEqual({ attemptedCount: 0, forwardedCount: 0, failedCount: 0, skippedExpiredCount: 1 });
  });

  it('drains a bounded audit backlog, backs off on failure, and purges the original retention window', async () => {
    const { startAuditMaintenanceLoop } = await import('../src/audit-relay.ts');
    const initialNow = clock.now();
    const eventCount = 301;
    const day = 24 * 60 * 60 * 1000;
    await env.pool.query(
      `INSERT INTO "audit_outbox_events"
         ("id", "correlation_id", "actor_type", "action", "outcome", "reason_code", "original_occurred_at", "retention_expires_at")
       SELECT gen_random_uuid(), i::text, 'SYSTEM', 'OTP_ISSUED', 'SUCCEEDED', 'MAINTENANCE_TEST',
              $1::timestamptz - interval '30 days' + i * interval '1 second',
              $1::timestamptz + i * interval '1 second'
         FROM generate_series(0, $2::int) AS i`,
      [initialNow, eventCount]
    );

    const sentBatches: string[][] = [];
    type AuditTransport = import('../src/audit-relay.ts').AuditCollectorTransport;
    const sendBatch: AuditTransport['sendBatch'] = async (events) => {
      for (const event of events) {
        const expectedExpiry = initialNow.getTime() + Number(event.correlationId) * 1000;
        expect(Date.parse(event.retentionExpiresAt)).toBe(expectedExpiry);
        expect(Date.parse(event.originalOccurredAt)).toBe(expectedExpiry - 30 * day);
      }
      sentBatches.push(events.map((event) => event.correlationId));
      if (sentBatches.length === 2) throw new Error('Simulated collector outage');
    };

    const interval = vi.spyOn(globalThis, 'setInterval');
    const maintenance = startAuditMaintenanceLoop({ pool: env.pool, transport: { sendBatch }, now: clock.now });
    const tick = interval.mock.calls[0]![0];
    interval.mockRestore();
    try {
      await tick();
      await vi.waitFor(async () => {
        const { rows } = await env.pool.query(
          `SELECT "delivery_status", count(*)::int AS count
             FROM "audit_outbox_events" GROUP BY "delivery_status" ORDER BY "delivery_status"`
        );
        expect(rows).toEqual([
          { delivery_status: 'FAILED', count: 50 },
          { delivery_status: 'FORWARDED', count: 50 },
          { delivery_status: 'PENDING', count: 201 },
        ]);
      });
      expect(sentBatches.map((batch) => batch.length)).toEqual([50, 50]);

      await tick();
      expect(sentBatches.map((batch) => batch.length)).toEqual([50, 50, 50, 50, 50, 50, 50]);
      expect(sentBatches[2]).toEqual(sentBatches[1]);

      await tick();
      await tick();
      expect(sentBatches[7]).toEqual(['301']);
      expect(sentBatches).toHaveLength(8);
      const { rows } = await env.pool.query('SELECT count(*)::int AS count FROM "audit_outbox_events" WHERE "delivery_status" = \'FORWARDED\'');
      expect(rows).toEqual([{ count: eventCount }]);
    } finally {
      maintenance.stop();
    }
  });

  it('enforces durable NFR-SEC-02 audit relay & 30-day/Claim Check expiry purge (#9) and A-01 DB cooldown under missing Redis key (#15)', async () => {
    const httpMod = await import('node:http');
    const { createHttpAuditCollectorTransport, purgeExpiredAuditAndClaimChecks, relayPendingAuditEvents } = await import('../src/audit-relay.ts');

    await registerCustomer('relay-check@example.com');

    // Even if Redis keys are flushed right after A-01, authoritative DB issued_at cooldown prevents immediate reissue (#15)
    await env.redis.flushall();
    await publicRequestOtp('relay-check@example.com', '198.51.107.1');
    expect(await processPublicRequest()).toBe('COMPLETED');
    const chAfterImmediate = await env.pool.query<{ id: string }>(
      `SELECT evc."id" FROM "email_verification_challenges" evc JOIN "users" u ON u."id" = evc."user_id" WHERE u."email" = 'relay-check@example.com'`
    );
    expect(chAfterImmediate.rows).toHaveLength(1);

    // Clear test events from setup and keep controlled rows for durable audit relay (#9)
    await env.pool.query(
      `INSERT INTO "audit_outbox_events" ("id", "correlation_id", "actor_type", "action", "target_user_id", "outcome", "reason_code", "original_occurred_at", "retention_expires_at", "delivery_status")
       VALUES ('01945000-0000-7000-8000-000000000901', 'corr-expired-skip-0001', 'SYSTEM', 'OTP_ISSUED', NULL, 'SUCCEEDED', 'EXPIRED_TEST', '2026-10-01T00:00:00Z', '2026-10-31T00:00:00Z', 'PENDING')`
    );

    let failCollector = true;
    const receivedEvents: Array<Record<string, unknown>> = [];
    const collectorSrv = httpMod.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        if (failCollector) {
          res.statusCode = 500;
          res.end('down');
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { events: Array<Record<string, unknown>> };
        receivedEvents.push(...parsed.events);
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => collectorSrv.listen(0, '127.0.0.1', () => resolve()));
    const collectorPort = (collectorSrv.address() as { port: number }).port;
    const transport = createHttpAuditCollectorTransport(`http://127.0.0.1:${collectorPort}/audit`);

    try {
      const failRes = await relayPendingAuditEvents({ pool: env.pool, transport, now: () => clock.now() });
      expect(failRes.failedCount).toBeGreaterThanOrEqual(1);
      expect(failRes.forwardedCount).toBe(0);
      expect(failRes.skippedExpiredCount).toBe(1);

      failCollector = false;
      const okRes = await relayPendingAuditEvents({ pool: env.pool, transport, now: () => clock.now() });
      expect(okRes.forwardedCount).toBeGreaterThanOrEqual(1);
      expect(receivedEvents.some((e) => e.id === '01945000-0000-7000-8000-000000000901')).toBe(false);
      expect(receivedEvents[0]).toHaveProperty('originalOccurredAt');
      expect(receivedEvents[0]).toHaveProperty('retentionExpiresAt');

      const purgeRes = await purgeExpiredAuditAndClaimChecks({ pool: env.pool, now: () => clock.now() });
      expect(purgeRes.purgedAuditCount).toBeGreaterThanOrEqual(1);

      clock.advanceSeconds(31 * 24 * 60 * 60);
      const purgeAllRes = await purgeExpiredAuditAndClaimChecks({ pool: env.pool, now: () => clock.now() });
      expect(purgeAllRes.purgedClaimCheckCount).toBeGreaterThanOrEqual(1);
      const remainingAudit = await env.pool.query('SELECT count(*)::text AS c FROM "audit_outbox_events"');
      expect(Number(remainingAudit.rows[0]!.c)).toBe(0);
    } finally {
      await new Promise<void>((resolve) => collectorSrv.close(() => resolve()));
    }
  });

  it('PR-30-R03: preserves A-02 Claim Check payloads & pending public verification receipts when upgrading with distinct A-02 and A-04 encryption keys', async () => {
    const baseA02Key = 'base_a02_claim_check_encrypt_key_32_chars_ok';
    const distinctA04Key = 'new_a04_email_change_encrypt_key_32_chars_ok';
    const claimKey = 'upgrade-test-claim-check-key-min-32-chars!!';
    const internalKey = 'upgrade-test-internal-service-key-min-32!!';
    const webOrigin = 'http://127.0.0.1:3000';

    // 1. Base configuration (uses ONLY CLAIM_CHECK_ENCRYPTION_KEY for A-02)
    const baseConfig = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'upgrade-test-better-auth-secret-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'upgrade-test-rate-limit-hmac-secret-32c!!',
      OTP_HMAC_SECRET: 'upgrade-test-otp-hmac-secret-32-chars!!',
      CLAIM_CHECK_ENCRYPTION_KEY: baseA02Key,
      IDENTITY_TRUSTED_WEB_ORIGINS: webOrigin,
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
      INTERNAL_SERVICE_KEY: internalKey,
      CLAIM_CHECK_SERVICE_KEY: claimKey,
    });
    expect(baseConfig.claimCheckEncryptionKey).toBe(baseA02Key);

    const legacyEmail = 'a02-legacy-upgrade@example.com';
    const pendingReceiptEmail = 'a02-receipt-upgrade@example.com';
    const newA02Email = 'a02-new-after-upgrade@example.com';
    const a04UserEmail = 'a04-new-after-upgrade@example.com';
    const userPass = 'Correct#HorseBattery2026!';
    const passHash = await hashNewCustomerPassword(userPass);

    const userCreatedAt = new Date(clock.now().getTime() - 60_000);
    for (const email of [legacyEmail, pendingReceiptEmail, newA02Email, a04UserEmail]) {
      const uid = generateUUIDv7(userCreatedAt.getTime());
      const verified = email === a04UserEmail;
      await env.pool.query(
        `INSERT INTO "users" ("id", "name", "email", "email_verified", "status", "created_at", "updated_at")
         VALUES ($1, $2, $3, $4, 'ACTIVE', $5::timestamptz, $5::timestamptz)`,
        [uid, 'Upgrade Check User', email, verified, userCreatedAt]
      );
      await env.pool.query(
        `INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash")
         VALUES ($1, $2, 'credential', $3, $4)`,
        [generateUUIDv7(), uid, uid, passHash]
      );
      await env.pool.query(
        `INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id")
         VALUES ($1, $2, 'CUSTOMER', NULL)`,
        [generateUUIDv7(), uid]
      );
    }

    const baseIssuer = createPublicVerificationIssuer({ config: baseConfig, now: () => clock.now() });
    await enqueuePublicVerificationRequest(
      { pool: env.pool, encryptionKey: baseConfig.claimCheckEncryptionKey, now: () => clock.now() },
      legacyEmail
    );
    const legacyOutcome = await processNextPublicVerificationRequest({
      pool: env.pool,
      encryptionKey: baseConfig.claimCheckEncryptionKey,
      now: () => clock.now(),
      issue: baseIssuer,
    });
    expect(legacyOutcome).toBe('COMPLETED');

    const legacyClaimRes = await env.pool.query<{ claim_id: string; encrypted_payload: string }>(
      `SELECT ccp."claim_id", ccp."encrypted_payload"
         FROM "claim_check_payloads" ccp
         JOIN "users" u ON u."id" = ccp."user_id"
        WHERE u."email" = $1 AND ccp."purpose" = 'EMAIL_VERIFICATION'
        ORDER BY ccp."created_at" DESC LIMIT 1`,
      [legacyEmail]
    );
    expect(legacyClaimRes.rows).toHaveLength(1);
    const legacyClaimId = legacyClaimRes.rows[0]!.claim_id;
    const legacyDecryptedOnBase = decryptClaimCheckPayload(baseA02Key, legacyClaimRes.rows[0]!.encrypted_payload);
    expect(() => decryptClaimCheckPayload(distinctA04Key, legacyClaimRes.rows[0]!.encrypted_payload)).toThrow();

    // 2. Pending public verification receipt encrypted under base CLAIM_CHECK_ENCRYPTION_KEY
    await enqueuePublicVerificationRequest(
      { pool: env.pool, encryptionKey: baseConfig.claimCheckEncryptionKey, now: () => clock.now() },
      pendingReceiptEmail
    );

    // 3. Upgrade runtime with TWO distinct keys (CLAIM_CHECK_ENCRYPTION_KEY !== IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY)
    const upgradedConfig = loadIdentityConfig({
      NODE_ENV: 'test',
      IDENTITY_TEST_MODE: 'true',
      IDENTITY_PORT: '0',
      IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
      IDENTITY_DATABASE_URL: env.databaseUrl,
      IDENTITY_REDIS_URL: env.redisUrl,
      BETTER_AUTH_SECRET: 'upgrade-test-better-auth-secret-32-chars!!',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'upgrade-test-rate-limit-hmac-secret-32c!!',
      OTP_HMAC_SECRET: 'upgrade-test-otp-hmac-secret-32-chars!!',
      CLAIM_CHECK_ENCRYPTION_KEY: baseA02Key,
      IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: distinctA04Key,
      IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'upgrade-test-a04-internal-key-32-chars!!',
      IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'upgrade-test-email-quota-hmac-key-32ch!!',
      IDENTITY_MFA_RECOVERY_HMAC_KEY: 'upgrade-test-mfa-recovery-hmac-key-32ch!!',
      IDENTITY_INTERNAL_SERVICE_KEY: internalKey,
      INTERNAL_SERVICE_KEY: internalKey,
      CLAIM_CHECK_SERVICE_KEY: claimKey,
      IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true',
      IDENTITY_TRUSTED_WEB_ORIGINS: webOrigin,
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora://',
    });
    expect(upgradedConfig.claimCheckEncryptionKey).toBe(baseA02Key);
    expect(upgradedConfig.emailChangeClaimCheckEncryptionKey).toBe(distinctA04Key);

    const upgradedAuth = createIdentityAuthService({
      config: upgradedConfig,
      pool: env.pool,
      now: () => clock.now(),
    });
    const upgradedVerifLimiter = createVerificationLimiter({
      redis: env.redis,
      hmacSecret: upgradedConfig.rateLimitHmacSecret,
      strictRedis: true,
    });
    const upgradedVerifHandlers = createEmailVerificationHandlers({
      config: upgradedConfig,
      pool: env.pool,
      rateLimiter: upgradedVerifLimiter,
      now: () => clock.now(),
    });
    const upgradedClaimInternal = createClaimCheckInternalHandlers({
      config: upgradedConfig,
      pool: env.pool,
      now: () => clock.now(),
    });
    const upgradedComposedConsume = createComposedClaimCheckConsumeHandler({
      pool: env.pool,
      a02Consume: upgradedVerifHandlers.internalClaimCheckConsume,
      a04Consume: upgradedClaimInternal.consume,
    });
    const secRateLimiter = createRedisSecurityRateLimiter({
      redis: env.redis,
      hmacSecret: upgradedConfig.rateLimitHmacSecret,
    });
    const upgradedEmailChange = createEmailChangeHandlers({
      config: upgradedConfig,
      pool: env.pool,
      rateLimiter: secRateLimiter,
      now: () => clock.now(),
    });
    const upgradedIssuer = createPublicVerificationIssuer({
      config: upgradedConfig,
      now: () => clock.now(),
    });

    const upgradedSrv = createIdentityHttpServer({
      config: upgradedConfig,
      handlers: {
        ...upgradedAuth.handlers,
        ...upgradedVerifHandlers,
        claimCheckConsume: upgradedComposedConsume,
        emailChangeInitiate: upgradedEmailChange.initiate,
      },
    });
    await new Promise<void>((resolve) => upgradedSrv.listen(0, '127.0.0.1', () => resolve()));
    const upAddr = upgradedSrv.address() as { port: number };
    const upgradedBaseUrl = `http://127.0.0.1:${upAddr.port}`;

    try {
      // 4a. Legacy A-02 Claim Check still consumes & decrypts with baseA02Key within TTL
      const legacyConsumeRes = await fetch(`${upgradedBaseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': claimKey,
          'x-service-id': 'notification-service',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ claimId: legacyClaimId, attemptNumber: 1 }),
      });
      expect(legacyConsumeRes.status).toBe(200);
      const legacyBody = (await legacyConsumeRes.json()) as { deliver: boolean; toEmail: string; otp: string };
      expect(legacyBody.deliver).toBe(true);
      expect(legacyBody.toEmail).toBe(legacyEmail);
      expect(legacyBody.otp).toBe(legacyDecryptedOnBase.otp);

      // 4b. Legacy pending public verification receipt decrypts & completes within TTL
      const processedOutcome = await processNextPublicVerificationRequest({
        pool: env.pool,
        encryptionKey: upgradedConfig.claimCheckEncryptionKey,
        now: () => clock.now(),
        issue: upgradedIssuer,
      });
      expect(processedOutcome).toBe('COMPLETED');
      const receiptChallengeRes = await env.pool.query<{ id: string }>(
        `SELECT evc."id" FROM "email_verification_challenges" evc
           JOIN "users" u ON u."id" = evc."user_id"
          WHERE u."email" = $1`,
        [pendingReceiptEmail]
      );
      expect(receiptChallengeRes.rows).toHaveLength(1);

      // 5a. New A-02 payload uses CLAIM_CHECK_ENCRYPTION_KEY and consumes cleanly
      await enqueuePublicVerificationRequest(
        { pool: env.pool, encryptionKey: upgradedConfig.claimCheckEncryptionKey, now: () => clock.now() },
        newA02Email
      );
      const newA02Outcome = await processNextPublicVerificationRequest({
        pool: env.pool,
        encryptionKey: upgradedConfig.claimCheckEncryptionKey,
        now: () => clock.now(),
        issue: upgradedIssuer,
      });
      expect(newA02Outcome).toBe('COMPLETED');
      const newA02Claim = await env.pool.query<{ claim_id: string; encrypted_payload: string }>(
        `SELECT ccp."claim_id", ccp."encrypted_payload"
           FROM "claim_check_payloads" ccp
           JOIN "users" u ON u."id" = ccp."user_id"
          WHERE u."email" = $1 AND ccp."purpose" = 'EMAIL_VERIFICATION'`,
        [newA02Email]
      );
      expect(newA02Claim.rows).toHaveLength(1);
      expect(() => decryptClaimCheckPayload(distinctA04Key, newA02Claim.rows[0]!.encrypted_payload)).toThrow();
      const newA02Consume = await fetch(`${upgradedBaseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': claimKey,
          'x-service-id': 'notification-service',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ claimId: newA02Claim.rows[0]!.claim_id, attemptNumber: 1 }),
      });
      expect(newA02Consume.status).toBe(200);
      expect(((await newA02Consume.json()) as { deliver: boolean }).deliver).toBe(true);

      // 5b. New A-04 payload uses IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY (distinctA04Key) and cannot decrypt under baseA02Key
      const signInRes = await fetch(`${upgradedBaseUrl}/api/auth/sign-in/identifier`, {
        method: 'POST',
        headers: { Origin: webOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: a04UserEmail, password: userPass, rememberMe: false }),
      });
      expect(signInRes.status).toBe(200);
      const cookieHeader = (signInRes.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token=')) ?? '').split(';')[0]!;
      expect(cookieHeader).toContain('better-auth.session_token=');

      const initA04 = await fetch(`${upgradedBaseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: webOrigin, Cookie: cookieHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: userPass, newEmail: 'a04-renamed-upgrade@example.com' }),
      });
      expect(initA04.status).toBe(200);

      const a04Claim = await env.pool.query<{ claim_id: string; purpose: string; encrypted_payload: string }>(
        `SELECT ccp."claim_id", ccp."purpose", ccp."encrypted_payload"
           FROM "claim_check_payloads" ccp
           JOIN "users" u ON u."id" = ccp."user_id"
          WHERE u."email" = $1 AND ccp."purpose" = 'EMAIL_CHANGE_NEW'`,
        [a04UserEmail]
      );
      expect(a04Claim.rows).toHaveLength(1);
      expect(
        unsealClaimCheckPayload({
          encryptionKeySecret: baseA02Key,
          claimId: a04Claim.rows[0]!.claim_id,
          purpose: a04Claim.rows[0]!.purpose,
          ciphertext: a04Claim.rows[0]!.encrypted_payload,
        })
      ).toBeNull();
      const unsealedWithA04Key = unsealClaimCheckPayload<{ toEmail: string; otp: string }>({
        encryptionKeySecret: distinctA04Key,
        claimId: a04Claim.rows[0]!.claim_id,
        purpose: a04Claim.rows[0]!.purpose,
        ciphertext: a04Claim.rows[0]!.encrypted_payload,
      });
      expect(unsealedWithA04Key?.toEmail).toBe('a04-renamed-upgrade@example.com');
      expect(unsealedWithA04Key?.otp).toMatch(/^\d{6}$/);

      const a04Consume = await fetch(`${upgradedBaseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': upgradedConfig.claimCheckInternalKey,
          'x-service-id': 'notification-service',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          claimId: a04Claim.rows[0]!.claim_id,
          action: 'ACQUIRE',
          attemptNumber: 1,
          workerId: 'upgrade-v2-reader',
          acquisitionId: generateUUIDv7(),
        }),
      });
      expect(a04Consume.status).toBe(200);
      expect(((await a04Consume.json()) as { otp: string }).otp).toBe(unsealedWithA04Key!.otp);
    } finally {
      await new Promise<void>((resolve, reject) => upgradedSrv.close((e) => (e ? reject(e) : resolve())));
    }
  });
});
