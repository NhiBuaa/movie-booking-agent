import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import {
  CommitEmailChangeResponseSchema,
  EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS,
  EMAIL_CHANGE_RETRY_DELAYS_SECONDS,
  GetCurrentEmailChangeResponseSchema,
  InitiateEmailChangeResponseSchema,
  InternalClaimCheckAuthorizeSendResponseSchema,
  InternalClaimCheckConsumeReadyEmailChangeOtpSchema,
  InternalClaimCheckV2BackoffErrorSchema,
  InternalClaimCheckV2DispatchCapReachedErrorSchema,
  InternalClaimCheckV2DispatchStartedNextTurnErrorSchema,
  ProfileErrorCode,
  VerifyEmailChangeOtpResponseSchema,
} from '@platform/contracts';
import {
  NotificationClaimCheckV2Harness,
  type ClaimCheckTransport,
  type FakeResendProvider,
  type FakeResendProviderResult,
} from '../../../packages/test-harness/src/notification-claim-check-v2-harness.ts';
import { createIdentityAuthService } from '../src/auth.ts';
import { sealClaimCheckPayload, createClaimCheckInternalHandlers } from '../src/claim-check-internal.ts';
import { loadIdentityConfig } from '../src/config.ts';
import { createIdentityDb } from '../src/db/client.ts';
import { createEmailChangeHandlers } from '../src/email-change.ts';
import { createRedisLoginLimiter } from '../src/login-limiter.ts';
import { createPasswordBlocklistService } from '../src/password-blocklist.ts';
import { createPasswordChangeHandler } from '../src/password-change.ts';
import { hashNewCustomerPassword } from '../src/password-hash.ts';
import { createProfileAccountHandlers } from '../src/profile-account.ts';
import { createLogoutCurrentHandler } from '../src/routes/logout-current.ts';
import { createRevocationsInternalHandlers } from '../src/routes/revocations-internal.ts';
import { createSessionTouchHandler } from '../src/routes/session-touch.ts';
import { createVerifyMfaHandler } from '../src/routes/verify-mfa.ts';
import { startConfiguredIdentityRuntime } from '../src/runtime.ts';
import { createRedisSecurityRateLimiter } from '../src/security-rate-limiter.ts';
import { createIdentityHttpServer } from '../src/server.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { encryptClaimCheckPayload } from '../src/verification-crypto.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

const WEB_ORIGIN = 'http://127.0.0.1:3000';

async function createSeededUser(
  env: IsolatedIdentityEnv,
  input: {
    email: string;
    name: string;
    password: string;
    status?: 'ACTIVE' | 'PENDING_CLOSURE';
  }
): Promise<string> {
  const userId = generateUUIDv7();
  const hash = await hashNewCustomerPassword(input.password);
  await env.pool.query(
    `INSERT INTO "users" ("id", "name", "email", "email_verified", "status")
     VALUES ($1, $2, $3, true, $4)`,
    [userId, input.name, input.email.toLowerCase(), input.status ?? 'ACTIVE']
  );
  await env.pool.query(
    `INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash")
     VALUES ($1, $2, 'credential', $3, $4)`,
    [generateUUIDv7(), userId, userId, hash]
  );
  await env.pool.query(
    `INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id")
     VALUES ($1, $2, 'CUSTOMER', NULL)`,
    [generateUUIDv7(), userId]
  );
  return userId;
}

function extractCookiePair(res: Response, namePrefix = 'better-auth.session_token='): string {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const match = cookies.find((c) => c.startsWith(namePrefix));
  return match ? (match.split(';')[0] ?? '') : '';
}

async function signInUser(baseUrl: string, email: string, password: string, clientIp?: string): Promise<string> {
  const headers: Record<string, string> = {
    Origin: WEB_ORIGIN,
    'Content-Type': 'application/json',
  };
  if (clientIp) {
    headers['X-Forwarded-For'] = clientIp;
  }
  const res = await fetch(`${baseUrl}/api/auth/sign-in/identifier`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ identifier: email, password, rememberMe: false }),
  });
  expect(res.status).toBe(200);
  const cookie = extractCookiePair(res);
  expect(cookie).toContain('better-auth.session_token=');
  return cookie;
}

function buildRuntimeEnv(env: IsolatedIdentityEnv): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    IDENTITY_TEST_MODE: 'true',
    IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
    IDENTITY_PORT: '0',
    IDENTITY_DATABASE_URL: env.databaseUrl,
    IDENTITY_REDIS_URL: env.redisUrl,
    BETTER_AUTH_SECRET: 'test-better-auth-secret-minimum-32-bytes',
    IDENTITY_RATE_LIMIT_HMAC_SECRET: 'test-rate-limit-hmac-secret-minimum-32b',
    IDENTITY_INTERNAL_SERVICE_KEY: 'test-internal-service-key-min-32-bytes',
    IDENTITY_CLAIM_CHECK_INTERNAL_KEY: 'test-claim-check-internal-key-32-bytes',
    CLAIM_CHECK_ENCRYPTION_KEY: 'test-a02-claim-check-aes256-encrypt-key-32b',
    IDENTITY_CLAIM_CHECK_ENCRYPTION_KEY: 'test-claim-check-aes256-encryption-key-32b',
    IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'test-email-quota-hmac-key-minimum-32-bytes',
    IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true',
    IDENTITY_TRUSTED_WEB_ORIGINS: WEB_ORIGIN,
    IDENTITY_TRUST_PROXY: 'true',
  };
}

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx] ?? 0;
}

function makeLiveHttpClaimCheckTransport(options: {
  baseUrl: string;
  claimCheckKey: string;
  serviceId?: string;
}): {
  transport: ClaimCheckTransport;
  lastConsumeBodies: unknown[];
  authorizeSendBodies: unknown[];
} {
  const lastConsumeBodies: unknown[] = [];
  const authorizeSendBodies: unknown[] = [];

  const postInternal = async (path: string, payload: unknown) => {
    const res = await fetch(`${options.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-claim-check-key': options.claimCheckKey,
        'x-service-id': options.serviceId ?? 'notification-service',
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as unknown;
    return { status: res.status, body };
  };

  return {
    lastConsumeBodies,
    authorizeSendBodies,
    transport: {
      async consume(payload) {
        const res = await postInternal('/api/internal/claim-check/consume', payload);
        lastConsumeBodies.push(res.body);
        return res;
      },
      async authorizeSend(payload) {
        const res = await postInternal('/api/internal/claim-check/authorize-send', payload);
        authorizeSendBodies.push(res.body);
        return res;
      },
      async release(payload) {
        return postInternal('/api/internal/claim-check/release', payload);
      },
      async turnOutcome(payload) {
        return postInternal('/api/internal/claim-check/turn-outcome', payload);
      },
    },
  };
}

describe('T027 & T028: Email Change Endpoints & Notification Claim Check v2 Live HTTP E2E', () => {
  let env: IsolatedIdentityEnv;

  beforeAll(async () => {
    env = await startIsolatedIdentityEnvironment();
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  beforeEach(async () => {
    await env.resetDb();
  });

  it('enforces GET /current SP-03=A, H4-A timing parity (<=50ms), neutral SP-01=A, N5+H4-A quotas without OLD slot leak, B supersede, cancel, and M3 23505 savepoint', async () => {
    let fakeNow = new Date('2026-12-01T10:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), () => fakeNow);

    try {
      const password = 'Strong#Password2026!';
      const aliceId = await createSeededUser(env, { email: 'alice@example.com', name: 'Alice', password });
      await createSeededUser(env, { email: 'taken@example.com', name: 'Taken', password });
      await createSeededUser(env, { email: 'userd@example.com', name: 'UserD', password });
      await createSeededUser(env, { email: 'usere@example.com', name: 'UserE', password });

      // 1. H4-A timing parity check (existing target email vs unused target email): p95 diff <= 50ms
      const exCookies: string[] = [];
      const unCookies: string[] = [];
      const existingTargets: string[] = [];
      const pairCount = 12;
      for (let u = 0; u < pairCount; u++) {
        const probeEx = `probe-ex-${u}@example.com`;
        const probeUn = `probe-un-${u}@example.com`;
        const targetEx = `taken-probe-${u}@example.com`;
        await createSeededUser(env, { email: probeEx, name: `ProbeEx${u}`, password });
        await createSeededUser(env, { email: probeUn, name: `ProbeUn${u}`, password });
        await createSeededUser(env, { email: targetEx, name: `TargetEx${u}`, password });
        exCookies.push(await signInUser(runtime.baseUrl, probeEx, password, `10.0.1.${10 + u}`));
        unCookies.push(await signInUser(runtime.baseUrl, probeUn, password, `10.0.2.${10 + u}`));
        existingTargets.push(targetEx);
      }

      const existingDurations: number[] = [];
      const unusedDurations: number[] = [];
      // Batch 0 warms up JIT, PG pool, prepared statements & Argon2 threads; Batches 1..5 stay within 30m idle TTL (20.3m) and yield 60 balanced samples/side.
      for (let batch = 0; batch < 6; batch++) {
        if (batch > 0) {
          fakeNow = new Date(fakeNow.getTime() + (batch % 3 === 0 ? 16 * 60_000 : 65_000));
        }
        for (let u = 0; u < pairCount; u++) {
          const isWarmup = batch === 0;
          const idx = batch * pairCount + u;

          const callEx = async () => {
            const t0 = performance.now();
            const rEx = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
              method: 'POST',
              headers: {
                Origin: WEB_ORIGIN,
                Cookie: exCookies[u]!,
                'Content-Type': 'application/json',
                'X-Forwarded-For': `10.0.1.${10 + u}`,
              },
              body: JSON.stringify({ currentPassword: password, newEmail: existingTargets[u]! }),
            });
            const dt = performance.now() - t0;
            expect(rEx.status).toBe(200);
            const body = InitiateEmailChangeResponseSchema.parse(await rEx.json());
            return { dt, message: body.message };
          };

          const callUn = async () => {
            const t1 = performance.now();
            const rUn = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
              method: 'POST',
              headers: {
                Origin: WEB_ORIGIN,
                Cookie: unCookies[u]!,
                'Content-Type': 'application/json',
                'X-Forwarded-For': `10.0.2.${10 + u}`,
              },
              body: JSON.stringify({ currentPassword: password, newEmail: `brand-new-${idx}@example.com` }),
            });
            const dt = performance.now() - t1;
            expect(rUn.status).toBe(200);
            const body = InitiateEmailChangeResponseSchema.parse(await rUn.json());
            return { dt, message: body.message };
          };

          // Alternate existing-first / unused-first across iterations to avoid ordering bias.
          const [resEx, resUn] = (batch + u) % 2 === 0
            ? [await callEx(), await callUn()]
            : await (async () => {
                const uRes = await callUn();
                const eRes = await callEx();
                return [eRes, uRes] as const;
              })();

          // SP-01=A: both responses are identical neutral 200 without leaking existence!
          expect(resEx.message).toBe(resUn.message);

          if (!isWarmup) {
            existingDurations.push(resEx.dt);
            unusedDurations.push(resUn.dt);
          }
        }
      }
      expect(existingDurations.length).toBe(60);
      expect(Math.abs(p95(existingDurations) - p95(unusedDurations))).toBeLessThanOrEqual(50);

      // 2. H4-A recipient quota (3 intents / 15m / normalized email) + ZERO OLD slot leak on rejected initiate
      const cookieD = await signInUser(runtime.baseUrl, 'userd@example.com', password, '10.0.3.1');
      const cookieE = await signInUser(runtime.baseUrl, 'usere@example.com', password, '10.0.3.2');
      const hotTarget = 'hot-target@example.com';

      const d1 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieD, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.3.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: hotTarget }),
      });
      expect(d1.status).toBe(200);

      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const d2 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieD, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.3.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'HOT-TARGET@example.com' }),
      });
      expect(d2.status).toBe(200);

      const e1 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieE, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.3.2' },
        body: JSON.stringify({ currentPassword: password, newEmail: hotTarget }),
      });
      expect(e1.status).toBe(200);

      // Now hot-target@example.com has 3 intents. Alice initiates toward hot-target -> 429 WITHOUT inserting alice@example.com OLD slot!
      const cookieAliceA = await signInUser(runtime.baseUrl, 'alice@example.com', password, '10.0.4.1');
      const cookieAliceB = await signInUser(runtime.baseUrl, 'alice@example.com', password, '10.0.4.2');
      const rejectedHot = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: hotTarget }),
      });
      expect(rejectedHot.status).toBe(429);
      expect(((await rejectedHot.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED);
      expect(rejectedHot.headers.get('retry-after')).toBeTruthy();

      const aliceHmac = crypto
        .createHmac('sha256', runtime.config.emailQuotaHmacKey)
        .update('ec-recipient:alice@example.com')
        .digest('hex');
      const aliceLedgerBefore = await env.pool.query(
        'SELECT COUNT(*)::int AS cnt FROM "email_change_recipient_intent_ledger" WHERE "recipient_email_hmac" = $1',
        [aliceHmac]
      );
      expect(Number(aliceLedgerBefore.rows[0]?.cnt)).toBe(0);

      // 3. GET /current single SQL clock_timestamp + SP-03=A + 60s cooldown + B supersede + N5 3/15m quota
      const initReq1 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'alice-new-1@example.com' }),
      });
      expect(initReq1.status).toBe(200);
      const req1 = InitiateEmailChangeResponseSchema.parse(await initReq1.json());
      expect(req1.request.maskedCurrentEmail).not.toBe('alice@example.com');
      expect(req1.request.maskedNewEmail).not.toBe('alice-new-1@example.com');

      const curARes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/current`, {
        headers: { Cookie: cookieAliceA },
      });
      expect(curARes.status).toBe(200);
      const curA = GetCurrentEmailChangeResponseSchema.parse(await curARes.json());
      expect(curA.pendingRequest?.requestId).toBe(req1.request.requestId);
      expect(curA.pendingRequest?.belongsToCurrentSession).toBe(true);

      const curBRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/current`, {
        headers: { Cookie: cookieAliceB },
      });
      expect(curBRes.status).toBe(200);
      const curB = GetCurrentEmailChangeResponseSchema.parse(await curBRes.json());
      expect(curB.pendingRequest).toBeNull();

      // Immediate initiate hits 60s cooldown
      const cdRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'alice-new-2@example.com' }),
      });
      expect(cdRes.status).toBe(429);
      expect(((await cdRes.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_COOLDOWN);

      // Advance +65s, Session B initiates req2 -> supersedes req1 & shifts session ownership to B
      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const initReq2 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceB, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.2' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'alice-new-2@example.com' }),
      });
      expect(initReq2.status).toBe(200);
      const req2 = InitiateEmailChangeResponseSchema.parse(await initReq2.json());

      const supersededRow = await env.pool.query<{ status: string }>(
        'SELECT "status" FROM "email_change_requests" WHERE "id" = $1',
        [req1.request.requestId]
      );
      expect(supersededRow.rows[0]?.status).toBe('SUPERSEDED');

      const curAAfterB = GetCurrentEmailChangeResponseSchema.parse(
        await (await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/current`, { headers: { Cookie: cookieAliceA } })).json()
      );
      expect(curAAfterB.pendingRequest).toBeNull();

      // Session A cannot cancel Session B's request (SP-03=A + AUD-03)
      const cancelWrong = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/cancel`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: req2.request.requestId }),
      });
      expect(cancelWrong.status).toBe(403);
      expect(((await cancelWrong.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH);

      // Session B cancels req2 cleanly
      const cancelOk = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/cancel`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: req2.request.requestId }),
      });
      expect(cancelOk.status).toBe(200);

      // Advance +65s, initiate req3 -> hits N5 limit (3/15m) on 4th
      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const initReq3 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'alice-new-3@example.com' }),
      });
      expect(initReq3.status).toBe(200);

      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const initReq4 = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'alice-new-4@example.com' }),
      });
      expect(initReq4.status).toBe(429);
      expect(((await initReq4.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_QUOTA_EXCEEDED);

      // 4. Advance +16m so N5 resets, test M3 SAVEPOINT sp_email_commit on PG 23505 (target = taken@example.com)
      fakeNow = new Date(fakeNow.getTime() + 16 * 60_000);
      const initTaken = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'taken@example.com' }),
      });
      expect(initTaken.status).toBe(200);
      const reqTaken = InitiateEmailChangeResponseSchema.parse(await initTaken.json());

      // Extract claim IDs from outbox_events and unseal OTPs over live HTTP /consume
      const { transport } = makeLiveHttpClaimCheckTransport({
        baseUrl: runtime.baseUrl,
        claimCheckKey: runtime.config.claimCheckInternalKey,
      });
      const outboxRows = await env.pool.query<{ aggregate_type: string; payload: { claimId: string; purpose: string } }>(
        `SELECT "aggregate_type", "payload" FROM "outbox_events"
          WHERE "aggregate_id" = $1 AND "event_type" = 'EMAIL_CHANGE_OTP_DISPATCH'
            AND "payload"->>'requestId' = $2`,
        [aliceId, reqTaken.request.requestId]
      );
      expect(outboxRows.rows).toHaveLength(2);
      expect(outboxRows.rows.every((r) => r.aggregate_type === 'notification')).toBe(true);

      const otps: Record<'OLD' | 'NEW', string> = { OLD: '', NEW: '' };
      for (const row of outboxRows.rows) {
        const res = await transport.consume({
          claimId: row.payload.claimId,
          action: 'ACQUIRE',
          attemptNumber: 1,
          workerId: 'test-reader',
          acquisitionId: generateUUIDv7(),
        });
        expect(res.status).toBe(200);
        const parsedConsume = InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse(res.body);
        otps[row.payload.purpose === 'EMAIL_CHANGE_OLD' ? 'OLD' : 'NEW'] = parsedConsume.otp;
      }

      // Verify both OTPs -> readyToCommit = true
      const vOld = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqTaken.request.requestId, side: 'OLD', otpCode: otps.OLD }),
      });
      expect(vOld.status).toBe(200);
      const vNew = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqTaken.request.requestId, side: 'NEW', otpCode: otps.NEW }),
      });
      expect(vNew.status).toBe(200);
      expect(VerifyEmailChangeOtpResponseSchema.parse(await vNew.json()).request.readyToCommit).toBe(true);

      // Commit -> hits 23505 savepoint -> 409 EMAIL_CHANGE_TARGET_CONFLICT + closes request CANCELLED + audit row committed!
      const commitConflict = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieAliceA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqTaken.request.requestId }),
      });
      expect(commitConflict.status).toBe(409);
      expect(((await commitConflict.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_TARGET_CONFLICT);

      const closedRow = await env.pool.query<{ status: string }>(
        'SELECT "status" FROM "email_change_requests" WHERE "id" = $1',
        [reqTaken.request.requestId]
      );
      expect(closedRow.rows[0]?.status).toBe('CANCELLED');

      const userEmailStill = await env.pool.query<{ email: string }>('SELECT "email" FROM "users" WHERE "id" = $1', [aliceId]);
      expect(userEmailStill.rows[0]?.email).toBe('alice@example.com');

      const m3Audit = await env.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "audit_outbox_events"
          WHERE "target_user_id" = $1 AND "reason_code" = 'EMAIL_CHANGE_TARGET_CONFLICT'`,
        [aliceId]
      );
      expect(Number(m3Audit.rows[0]?.count)).toBeGreaterThanOrEqual(1);
    } finally {
      await runtime.close();
    }
  }, 120_000);

  it('verifies verify-otp OLD->NEW, NEW->OLD, concurrent OLD||NEW, idempotent replay, 5/code & 15/60m quotas, BR-33, R4a expiry, AUD-03, H1, and C1', async () => {
    let fakeNow = new Date('2026-12-01T11:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), () => fakeNow);

    try {
      const password = 'Strong#Password2026!';
      const userId = await createSeededUser(env, { email: 'vflow@example.com', name: 'VFlow', password });
      const user2Id = await createSeededUser(env, { email: 'quota-otp@example.com', name: 'QuotaOtp', password });

      const cookieA = await signInUser(runtime.baseUrl, 'vflow@example.com', password, '10.1.0.1');
      const cookieB = await signInUser(runtime.baseUrl, 'vflow@example.com', password, '10.1.0.2');

      // Seed A-02 EMAIL_VERIFICATION & A-05 PASSWORD_RESET records for H1 revocation assertion on commit
      const oldVerifA02 = generateUUIDv7(fakeNow.getTime());
      const oldResetVerif = generateUUIDv7(fakeNow.getTime());
      const oldResetGrantId = generateUUIDv7(fakeNow.getTime());
      await env.pool.query(
        `INSERT INTO "verifications" ("id", "identifier", "value", "user_id", "purpose", "target_email", "target_email_version", "otp_hmac_key_id", "otp_hmac", "attempt_count", "max_attempts", "status", "issued_at", "issued_credential_version", "expires_at", "created_at", "updated_at")
         VALUES
           ($1, $2, 'CLAIM_CHECK', $5, 'EMAIL_VERIFICATION', 'vflow@example.com', 1, NULL, NULL, 0, 5, 'PENDING', $7::timestamptz, 1, $6::timestamptz, $7::timestamptz, $7::timestamptz),
           ($3, $4, 'reset-v1', $5, 'PASSWORD_RESET', 'vflow@example.com', 1, 'otp-k1', $8, 0, 5, 'PENDING', $7::timestamptz, 1, $6::timestamptz, $7::timestamptz, $7::timestamptz)`,
        [
          oldVerifA02,
          `a02:${oldVerifA02}`,
          oldResetVerif,
          `a05:${oldResetVerif}`,
          userId,
          new Date(fakeNow.getTime() + 900_000),
          fakeNow,
          'b'.repeat(64),
        ]
      );
      await env.pool.query(
        `INSERT INTO "password_recovery_reset_grants" (
           "id", "otp_verification_id", "user_id", "target_email", "target_email_version",
           "source_credential_version", "grant_token_hash", "status", "issued_at", "expires_at", "created_at", "updated_at"
         )
         VALUES ($1, $2, $3, 'vflow@example.com', 1, 1, $4, 'ACTIVE', $5::timestamptz, $6::timestamptz, $5::timestamptz, $5::timestamptz)`,
        [
          oldResetGrantId,
          oldResetVerif,
          userId,
          crypto.createHash('sha256').update('h1-reset-grant').digest('hex'),
          fakeNow,
          new Date(fakeNow.getTime() + 900_000),
        ]
      );

      const { transport } = makeLiveHttpClaimCheckTransport({
        baseUrl: runtime.baseUrl,
        claimCheckKey: runtime.config.claimCheckInternalKey,
      });

      const readOtpsForRequest = async (uid: string, requestId: string) => {
        const rows = await env.pool.query<{ payload: { claimId: string; purpose: string } }>(
          `SELECT "payload" FROM "outbox_events"
            WHERE "aggregate_id" = $1 AND "event_type" = 'EMAIL_CHANGE_OTP_DISPATCH' AND "payload"->>'requestId' = $2`,
          [uid, requestId]
        );
        const result: { OLD: string; NEW: string } = { OLD: '', NEW: '' };
        for (const r of rows.rows) {
          const consumed = await transport.consume({
            claimId: r.payload.claimId,
            action: 'ACQUIRE',
            attemptNumber: 1,
            workerId: `otp-extractor-${uid}`,
            acquisitionId: generateUUIDv7(),
          });
          expect(consumed.status).toBe(200);
          const parsed = InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse(consumed.body);
          if (r.payload.purpose === 'EMAIL_CHANGE_OLD') {
            result.OLD = parsed.otp;
          } else {
            result.NEW = parsed.otp;
          }
        }
        expect(result.OLD).toMatch(/^\d{6}$/);
        expect(result.NEW).toMatch(/^\d{6}$/);
        expect(result.OLD).not.toBe(result.NEW);
        return result;
      };

      // Flow 1: NEW -> OLD order + SP-03=A + idempotent replay + cancel
      const r1 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'vflow-1@example.com' }),
          })
        ).json()
      );
      const otps1 = await readOtpsForRequest(userId, r1.request.requestId);

      // Session B verify -> 403 + AUD-03
      const sessBVerify = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: r1.request.requestId, side: 'NEW', otpCode: otps1.NEW }),
      });
      expect(sessBVerify.status).toBe(403);
      expect(((await sessBVerify.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH);

      const v1New = VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: r1.request.requestId, side: 'NEW', otpCode: otps1.NEW }),
          })
        ).json()
      );
      expect(v1New.request.newVerified).toBe(true);
      expect(v1New.request.oldVerified).toBe(false);
      expect(v1New.request.readyToCommit).toBe(false);

      const v1NewReplay = VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: r1.request.requestId, side: 'NEW', otpCode: otps1.NEW }),
          })
        ).json()
      );
      expect(v1NewReplay.idempotentSideReplay).toBe(true);

      const v1Old = VerifyEmailChangeOtpResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: r1.request.requestId, side: 'OLD', otpCode: otps1.OLD }),
          })
        ).json()
      );
      expect(v1Old.request.readyToCommit).toBe(true);

      await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/cancel`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: r1.request.requestId }),
      });

      // Flow 2: Concurrent OLD || NEW verification + C1 preserving Session A & revoking Session B + H1 + Layer 10 + Notice Claim Check
      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const r2 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'vflow-final@example.com' }),
          })
        ).json()
      );
      const otps2 = await readOtpsForRequest(userId, r2.request.requestId);

      const [conOld, conNew] = await Promise.all([
        fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: r2.request.requestId, side: 'OLD', otpCode: otps2.OLD }),
        }),
        fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: r2.request.requestId, side: 'NEW', otpCode: otps2.NEW }),
        }),
      ]);
      expect(conOld.status).toBe(200);
      expect(conNew.status).toBe(200);

      const curReady = GetCurrentEmailChangeResponseSchema.parse(
        await (await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/current`, { headers: { Cookie: cookieA } })).json()
      );
      expect(curReady.pendingRequest?.oldVerified).toBe(true);
      expect(curReady.pendingRequest?.newVerified).toBe(true);
      expect(curReady.pendingRequest?.readyToCommit).toBe(true);

      const commitRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: r2.request.requestId }),
      });
      expect(commitRes.status).toBe(200);
      const committed = CommitEmailChangeResponseSchema.parse(await commitRes.json());
      expect(committed.newEmail).toBe('vflow-final@example.com');
      expect(committed.currentSessionPreserved).toBe(true);
      expect(committed.otherSessionsRevoked).toBe(true);
      expect(committed.idempotentReplay).toBe(false);

      // Idempotent commit replay on Session A
      const commitReplay = CommitEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: r2.request.requestId }),
          })
        ).json()
      );
      expect(commitReplay.idempotentReplay).toBe(true);

      // Session A remains valid on /api/v1/identity/profile, Session B gets 401!
      const profA = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, { headers: { Cookie: cookieA } });
      expect(profA.status).toBe(200);
      expect(((await profA.json()) as { email: string }).email).toBe('vflow-final@example.com');

      const profB = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, { headers: { Cookie: cookieB } });
      expect(profB.status).toBe(401);

      // H1: prior A-02 verification + A-05 password_recovery_reset_grants are REVOKED
      const h1Verif = await env.pool.query<{ status: string }>('SELECT "status" FROM "verifications" WHERE "id" = $1', [oldVerifA02]);
      expect(h1Verif.rows[0]?.status).toBe('REVOKED');
      const h1Grant = await env.pool.query<{ status: string }>(
        'SELECT "status" FROM "password_recovery_reset_grants" WHERE "id" = $1',
        [oldResetGrantId]
      );
      expect(h1Grant.rows[0]?.status).toBe('REVOKED');

      // Layer 10 SESSION_SID_REVOKED outbox + EMAIL_CHANGE_CONFIRMED_NOTICE outbox
      const revOutbox = await env.pool.query<{ payload: { eventType: string; data: { reason: string; userId: string } } }>(
        `SELECT "payload" FROM "outbox_events"
          WHERE "event_type" = 'SESSION_SID_REVOKED' AND "payload"->'data'->>'userId' = $1`,
        [userId]
      );
      expect(revOutbox.rows.length).toBe(1);
      expect(revOutbox.rows[0]?.payload.data.reason).toBe('EMAIL_CHANGE');

      const noticeOutbox = await env.pool.query<{ aggregate_type: string; payload: { purpose: string } }>(
        `SELECT "aggregate_type", "payload" FROM "outbox_events" WHERE "aggregate_id" = $1 AND "event_type" = 'EMAIL_CHANGE_NOTICE_DISPATCH'`,
        [userId]
      );
      expect(noticeOutbox.rows.length).toBe(1);
      expect(noticeOutbox.rows[0]?.aggregate_type).toBe('notification');
      expect(noticeOutbox.rows[0]?.payload.purpose).toBe('EMAIL_CHANGE_CONFIRMED_NOTICE');

      // Flow 3: 5/code lock, 15/60m Redis OTP fail budget + AUD-03 + R4a expiration + BR-33
      let cookieU2 = await signInUser(runtime.baseUrl, 'quota-otp@example.com', password, '10.2.0.1');

      // R4a expiration test
      const reqExp = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.2.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'u2-exp@example.com' }),
          })
        ).json()
      );
      fakeNow = new Date(fakeNow.getTime() + 15 * 60_000 + 1000);
      const expiredVerifyRes = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqExp.request.requestId, side: 'OLD', otpCode: '000000' }),
      });
      expect(expiredVerifyRes.status).toBe(410);
      expect(((await expiredVerifyRes.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_REQUEST_EXPIRED);

      // Reset N5 15m window (+16m exceeds 30m idle timeout so obtain fresh session cookieU2) and test 5/code lock + 15/60m budget
      fakeNow = new Date(fakeNow.getTime() + 16 * 60_000);
      cookieU2 = await signInUser(runtime.baseUrl, 'quota-otp@example.com', password, '10.2.0.1');
      const reqLock = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.2.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'u2-lock-1@example.com' }),
          })
        ).json()
      );
      for (let attempt = 1; attempt <= 5; attempt++) {
        const res = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqLock.request.requestId, side: 'OLD', otpCode: '000000' }),
        });
        expect(res.status).toBe(attempt < 5 ? 400 : 429);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe(
          attempt < 5 ? ProfileErrorCode.EMAIL_CHANGE_OTP_INVALID_OR_EXPIRED : ProfileErrorCode.EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED
        );
      }

      // Accumulate remaining failures on NEW side (5 -> 10 total)
      for (let attempt = 1; attempt <= 5; attempt++) {
        await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: reqLock.request.requestId, side: 'NEW', otpCode: '000000' }),
        });
      }

      // Advance +65s, initiate reqReady2: fail 4 times OLD (14 total), then succeed OLD + NEW -> readyToCommit: true!
      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const reqReady2 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.2.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'u2-br33@example.com' }),
          })
        ).json()
      );
      const otpsReady2 = await readOtpsForRequest(user2Id, reqReady2.request.requestId);
      for (let a = 1; a <= 4; a++) {
        const wrong = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
          method: 'POST',
          headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: reqReady2.request.requestId,
            side: 'OLD',
            otpCode: otpsReady2.OLD === '000000' ? '000001' : '000000',
          }),
        });
        expect(wrong.status).toBe(400);
      }
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqReady2.request.requestId, side: 'OLD', otpCode: otpsReady2.OLD }),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: reqReady2.request.requestId, side: 'NEW', otpCode: otpsReady2.NEW }),
          })
        ).status
      ).toBe(200);

      // Push Redis OTP failure budget to 15/15 -> verify-otp MUST deny with 429 EMAIL_CHANGE_OTP_BUDGET_EXCEEDED,
      // while BR-33 POST /commit MUST STILL SUCCEED!
      const redisDirect = new Redis(env.redisUrl, { maxRetriesPerRequest: 2 });
      try {
        const directLimiter = createRedisSecurityRateLimiter({
          redis: redisDirect,
          hmacSecret: runtime.config.rateLimitHmacSecret,
        });
        await directLimiter.recordOtpFailure(user2Id, fakeNow);
      } finally {
        await redisDirect.quit();
      }

      const blockedVerify = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/verify-otp`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqReady2.request.requestId, side: 'OLD', otpCode: otpsReady2.OLD }),
      });
      expect(blockedVerify.status).toBe(429);
      expect(((await blockedVerify.json()) as { code: string }).code).toBe(ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED);

      const br33Commit = await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/commit`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookieU2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: reqReady2.request.requestId }),
      });
      expect(br33Commit.status).toBe(200);
      expect(CommitEmailChangeResponseSchema.parse(await br33Commit.json()).newEmail).toBe('u2-br33@example.com');

      const auditCodes = await env.pool.query<{ reason_code: string }>(
        'SELECT DISTINCT "reason_code" FROM "audit_outbox_events" WHERE "target_user_id" IN ($1, $2)',
        [userId, user2Id]
      );
      const codesSet = new Set(auditCodes.rows.map((r) => r.reason_code));
      expect(codesSet.has(ProfileErrorCode.EMAIL_CHANGE_SESSION_MISMATCH)).toBe(true);
      expect(codesSet.has(ProfileErrorCode.EMAIL_CHANGE_OTP_ATTEMPTS_EXCEEDED)).toBe(true);
      expect(codesSet.has(ProfileErrorCode.EMAIL_CHANGE_OTP_BUDGET_EXCEEDED)).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('enforces H3 dual-OTP uniqueness (retry up to 8, 503 rollback on exhaustion)', async () => {
    const config = loadIdentityConfig(buildRuntimeEnv(env));
    const { pool } = createIdentityDb(config.databaseUrl);
    const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
    const fakeNow = new Date('2026-12-01T12:00:00.000Z');
    const limiter = createRedisLoginLimiter({ redis, hmacSecret: config.rateLimitHmacSecret, maxConcurrency: 2 });
    const rateLimiter = createRedisSecurityRateLimiter({ redis, hmacSecret: config.rateLimitHmacSecret });

    let otpSeq: string[] = [];
    let otpIdx = 0;
    const otpGenerator = () => {
      const val = otpSeq[otpIdx] ?? '999999';
      otpIdx++;
      return val;
    };

    const authService = createIdentityAuthService({
      config,
      pool,
      now: () => fakeNow,
      limiter,
      customRoutes: {
        sessionTouch: createSessionTouchHandler({ config, pool, now: () => fakeNow }),
        logoutCurrent: createLogoutCurrentHandler({ config, pool, now: () => fakeNow }),
      },
    });
    const profileAccount = createProfileAccountHandlers({ config, pool, rateLimiter, now: () => fakeNow });
    const emailChange = createEmailChangeHandlers({ config, pool, rateLimiter, now: () => fakeNow, otpGenerator });
    const claimCheck = createClaimCheckInternalHandlers({ config, pool, now: () => fakeNow });
    const revocations = createRevocationsInternalHandlers({ pool, now: () => fakeNow });
    const verifyMfa = createVerifyMfaHandler({ config, pool, now: () => fakeNow });
    const profilePassword = createPasswordChangeHandler({
      config,
      pool,
      rateLimiter,
      blocklist: createPasswordBlocklistService(),
      now: () => fakeNow,
    });

    const server = createIdentityHttpServer({
      config,
      handlers: {
        ...authService.handlers,
        verifyMfa,
        profileGet: profileAccount.profileGet,
        profilePatch: profileAccount.profilePatch,
        profilePassword,
        emailChangeCurrent: emailChange.current,
        emailChangeInitiate: emailChange.initiate,
        emailChangeVerifyOtp: emailChange.verifyOtp,
        emailChangeCancel: emailChange.cancel,
        emailChangeCommit: emailChange.commit,
        claimCheckConsume: claimCheck.consume,
        claimCheckAuthorizeSend: claimCheck.authorizeSend,
        claimCheckRelease: claimCheck.release,
        claimCheckTurnOutcome: claimCheck.turnOutcome,
        revocationsWatermark: revocations.watermark,
        revocationsSince: revocations.since,
        revocationsAck: revocations.ack,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const password = 'Strong#Password2026!';
      const uid = await createSeededUser(env, { email: 'h3user@example.com', name: 'H3', password });
      const cookie = await signInUser(baseUrl, 'h3user@example.com', password);

      // Sequence ['111111', '111111', '222222'] retries duplicate and yields 111111 vs 222222
      otpSeq = ['111111', '111111', '222222'];
      otpIdx = 0;
      const okRes = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'h3-ok@example.com' }),
      });
      expect(okRes.status).toBe(200);
      expect(otpIdx).toBe(3);

      // Exhaustion >= 8 duplicates returns 503 and creates zero extra rows
      const beforeCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM "email_change_requests" WHERE "user_id" = $1', [uid]);
      otpSeq = Array(10).fill('999999') as string[];
      otpIdx = 0;
      const failRes = await fetch(`${baseUrl}/api/v1/identity/profile/email-change/initiate`, {
        method: 'POST',
        headers: { Origin: WEB_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newEmail: 'h3-fail@example.com' }),
      });
      expect(failRes.status).toBe(503);
      const afterCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM "email_change_requests" WHERE "user_id" = $1', [uid]);
      expect(afterCount.rows[0]?.cnt).toBe(beforeCount.rows[0]?.cnt);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled([pool.end(), redis.quit()]);
    }
  });

  it('executes NotificationClaimCheckV2Harness E2E over live HTTP (v1/v2 boundaries, lease TAKE_OVER, pre-send guard, lost-ACK, <=5 attempts + backoff, webhook correlation)', async () => {
    let fakeNow = new Date('2026-12-01T13:00:00.000Z');
    const runtime = await startConfiguredIdentityRuntime(buildRuntimeEnv(env), () => fakeNow);

    try {
      const password = 'Strong#Password2026!';
      const uid = await createSeededUser(env, { email: 'claimv2@example.com', name: 'ClaimV2', password });
      const cookie = await signInUser(runtime.baseUrl, 'claimv2@example.com', password, '10.3.0.1');

      // 1. Auth guard on /api/internal/claim-check/consume
      const unauth = await fetch(`${runtime.baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-service-id': 'notification-service' },
        body: JSON.stringify({ claimId: generateUUIDv7(), workerId: 'w1', consumerId: 'c1', deliveryAttempt: 1 }),
      });
      expect(unauth.status).toBe(401);

      const wrongService = await fetch(`${runtime.baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-claim-check-key': runtime.config.claimCheckInternalKey,
          'x-service-id': 'cinema-core',
        },
        body: JSON.stringify({ claimId: generateUUIDv7(), workerId: 'w1', consumerId: 'c1', deliveryAttempt: 1 }),
      });
      expect(wrongService.status).toBe(403);

      const { transport } = makeLiveHttpClaimCheckTransport({
        baseUrl: runtime.baseUrl,
        claimCheckKey: runtime.config.claimCheckInternalKey,
      });

      // 2. A-02 v1 backward compatibility & v1/v2 mismatch error
      const v1VerifId = generateUUIDv7(fakeNow.getTime());
      const v1ClaimId = generateUUIDv7(fakeNow.getTime());
      const v1Exp = new Date(fakeNow.getTime() + 900_000);
      await env.pool.query(
        `INSERT INTO "verifications" ("id", "identifier", "value", "user_id", "purpose", "target_email", "target_email_version", "status", "expires_at", "created_at", "updated_at")
         VALUES ($1, $2, 'CLAIM_CHECK', $3, 'EMAIL_VERIFICATION', 'claimv2@example.com', 1, 'PENDING', $4::timestamptz, $5::timestamptz, $5::timestamptz)`,
        [v1VerifId, `a02:${v1VerifId}`, uid, v1Exp, fakeNow]
      );
      await env.pool.query(
        `INSERT INTO "email_verification_challenges" ("id", "user_id", "purpose", "email_snapshot", "email_version", "otp_hmac", "status", "issued_at", "expires_at")
         VALUES ($1, $2, 'EMAIL_VERIFICATION', 'claimv2@example.com', 1, $3, 'PENDING', $4::timestamptz, $5::timestamptz)`,
        [v1VerifId, uid, '0'.repeat(64), fakeNow, v1Exp]
      );
      const sealedV1 = sealClaimCheckPayload({
        encryptionKeySecret: runtime.config.claimCheckEncryptionKey,
        claimId: v1ClaimId,
        purpose: 'EMAIL_VERIFICATION',
        payload: { toEmail: 'claimv2@example.com', otp: '654321', expiresAt: v1Exp.toISOString() },
      });
      await env.pool.query(
        `INSERT INTO "claim_check_payloads" ("claim_id", "challenge_id", "user_id", "purpose", "status", "encrypted_payload", "expires_at", "created_at")
         VALUES ($1, $2, $3, 'EMAIL_VERIFICATION', 'ACTIVE', $4, $5::timestamptz, $6::timestamptz)`,
        [v1ClaimId, v1VerifId, uid, sealedV1, v1Exp, fakeNow]
      );

      let providerCalls = 0;
      const providerOk: FakeResendProvider = {
        async send() {
          providerCalls++;
          return {
            outcome: 'SUCCEEDED',
            providerMessageId: `msg_${providerCalls}`,
            outcomeCode: 'OK',
          };
        },
      };

      const harness1 = new NotificationClaimCheckV2Harness({
        workerId: 'worker-1',
        transport,
        provider: providerOk,
        monoClock: () => fakeNow.getTime(),
      });

      const v1OutboxEvent = {
        schemaVersion: 1,
        eventId: generateUUIDv7(fakeNow.getTime()),
        claimId: v1ClaimId,
        purpose: 'EMAIL_VERIFICATION',
        emailVersion: 1,
        issuedAt: fakeNow.toISOString(),
        expiresAt: v1Exp.toISOString(),
      };
      const v1Result = await harness1.processOutboxEvent(v1OutboxEvent);
      expect(v1Result.protocol).toBe('v1');
      expect(v1Result.providerCallsMade).toBe(1);

      const badProto = await transport.consume({
        claimId: v1ClaimId,
        action: 'ACQUIRE',
        attemptNumber: 1,
        workerId: 'worker-1',
        acquisitionId: generateUUIDv7(),
      });
      expect(badProto.status).toBe(400);
      expect(((await badProto) as { body: { code: string } }).body.code).toBe('PROTOCOL_VERSION_MISMATCH');

      // 3. Initiate A-04 dual OTP -> happy path delivery + webhook correlation
      const r1 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.3.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'claimv2-next@example.com' }),
          })
        ).json()
      );
      const outbox1 = await env.pool.query<{ payload: { claimId: string } & Record<string, unknown> }>(
        `SELECT "payload" FROM "outbox_events"
          WHERE "aggregate_id" = $1 AND "event_type" = 'EMAIL_CHANGE_OTP_DISPATCH' AND "payload"->>'requestId' = $2
          ORDER BY "id" ASC`,
        [uid, r1.request.requestId]
      );
      expect(outbox1.rows).toHaveLength(2);

      const evOld = outbox1.rows[0]!.payload;
      const evNew = outbox1.rows[1]!.payload;

      const dispatchIdOld = generateUUIDv7(fakeNow.getTime());
      const resOld = await harness1.processOutboxEvent(evOld, {
        attemptNumber: 1,
        action: 'ACQUIRE',
        acquisitionId: generateUUIDv7(),
        dispatchAttemptId: dispatchIdOld,
        localLease: { owned: true, remainingLocalLeaseMs: 25_000 },
      });
      expect(resOld.protocol).toBe('v2');
      expect(resOld.providerCallsMade).toBe(1);
      expect(resOld.recordedTurnStatus).toBe('SUCCEEDED');

      // Webhook correlation + duplicate suppression
      const wh1 = harness1.handleVerifiedWebhook({
        eventId: 'evt-wh-1',
        type: 'email.delivered',
        providerMessageId: (resOld.providerResult as { providerMessageId: string }).providerMessageId,
      });
      expect(wh1.correlated).toBe(true);
      expect(wh1.duplicateIgnored).toBe(false);
      expect(wh1.resultingStatus).toBe('SUCCEEDED');

      const whDup = harness1.handleVerifiedWebhook({
        eventId: 'evt-wh-1',
        type: 'email.delivered',
        providerMessageId: (resOld.providerResult as { providerMessageId: string }).providerMessageId,
      });
      expect(whDup.duplicateIgnored).toBe(true);

      // 4. Pre-send guard checks:
      //    (a) localLease owned=true but remainingLocalLeaseMs too small -> 0 provider calls + turnOutcome RETRYABLE_FAILED (providerCallInitiated=false)
      //    (b) localLease owned=false -> 0 provider calls + 0 turnOutcome call (leaves IN_FLIGHT for takeover)
      const callsBeforeGuard = providerCalls;
      const resBudgetExhausted = await harness1.processOutboxEvent(evNew, {
        attemptNumber: 1,
        action: 'ACQUIRE',
        acquisitionId: generateUUIDv7(),
        localLease: { owned: true, remainingLocalLeaseMs: 200 },
      });
      expect(resBudgetExhausted.providerCallsMade).toBe(0);
      expect(resBudgetExhausted.guardDecision?.canCallProvider).toBe(false);
      expect(resBudgetExhausted.recordedTurnStatus).toBe('RETRYABLE_FAILED');
      expect(providerCalls).toBe(callsBeforeGuard);

      const guardTurnRow = await env.pool.query<{ status: string; provider_call_initiated: boolean | null }>(
        'SELECT "status", "provider_call_initiated" FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = 1',
        [evNew.claimId]
      );
      expect(guardTurnRow.rows[0]?.provider_call_initiated).toBe(false);
      expect(guardTurnRow.rows[0]?.status).toBe('RETRYABLE_FAILED');

      fakeNow = new Date(fakeNow.getTime() + 15_000);
      const resLocalLeaseLost = await harness1.processOutboxEvent(evNew, {
        attemptNumber: 2,
        action: 'ACQUIRE',
        acquisitionId: generateUUIDv7(),
        localLease: { owned: false, remainingLocalLeaseMs: 0 },
      });
      expect(resLocalLeaseLost.providerCallsMade).toBe(0);
      expect(resLocalLeaseLost.guardDecision?.canCallProvider).toBe(false);
      expect(resLocalLeaseLost.recordedTurnStatus).toBeUndefined();
      expect(providerCalls).toBe(callsBeforeGuard);

      // Now advance +65s, initiate req2, test manual ACQUIRE -> /release -> TAKE_OVER clearing released_at=NULL
      fakeNow = new Date(fakeNow.getTime() + 65_000);
      const r2 = InitiateEmailChangeResponseSchema.parse(
        await (
          await fetch(`${runtime.baseUrl}/api/v1/identity/profile/email-change/initiate`, {
            method: 'POST',
            headers: { Origin: WEB_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json', 'X-Forwarded-For': '10.3.0.1' },
            body: JSON.stringify({ currentPassword: password, newEmail: 'claimv2-takeover@example.com' }),
          })
        ).json()
      );
      const outbox2 = await env.pool.query<{ payload: { claimId: string } & Record<string, unknown> }>(
        `SELECT "payload" FROM "outbox_events"
          WHERE "aggregate_id" = $1 AND "event_type" = 'EMAIL_CHANGE_OTP_DISPATCH' AND "payload"->>'requestId' = $2
          ORDER BY "id" ASC`,
        [uid, r2.request.requestId]
      );
      const claimReleaseId = outbox2.rows[0]!.payload.claimId;
      const claimCapId = outbox2.rows[1]!.payload.claimId;
      const evCap = outbox2.rows[1]!.payload;

      const acqW1 = await transport.consume({
        claimId: claimReleaseId,
        action: 'ACQUIRE',
        attemptNumber: 1,
        workerId: 'worker-1',
        acquisitionId: generateUUIDv7(),
      });
      expect(acqW1.status).toBe(200);
      const readyW1 = InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse(acqW1.body);

      const relRes = await harness1.releaseLease({
        claimId: claimReleaseId,
        attemptNumber: 1,
        leaseEpoch: readyW1.leaseEpoch,
        leaseToken: readyW1.leaseToken,
      });
      expect(relRes.released).toBe(true);

      const staleReplayAfterRelease = await transport.consume({
        claimId: claimReleaseId,
        action: 'REPLAY_LEASE',
        attemptNumber: 1,
        workerId: 'worker-1',
        leaseEpoch: readyW1.leaseEpoch,
        leaseToken: readyW1.leaseToken,
      });
      expect(staleReplayAfterRelease.status).toBe(409);

      const takeOverW2 = await transport.consume({
        claimId: claimReleaseId,
        action: 'TAKE_OVER',
        attemptNumber: 1,
        workerId: 'worker-2',
        acquisitionId: generateUUIDv7(),
      });
      expect(takeOverW2.status).toBe(200);
      const readyW2 = InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse(takeOverW2.body);
      expect(readyW2.leaseEpoch).toBe(2);

      const clearedReleasedAt = await env.pool.query<{ released_at: Date | null; lease_epoch: number }>(
        'SELECT "released_at", "lease_epoch" FROM "claim_check_delivery_turns" WHERE "claim_id" = $1 AND "attempt_number" = 1',
        [claimReleaseId]
      );
      expect(clearedReleasedAt.rows[0]?.released_at).toBeNull();
      expect(clearedReleasedAt.rows[0]?.lease_epoch).toBe(2);

      // Active REPLAY_LEASE succeeds for Worker 2, plus lost-ACK /authorize-send idempotent reconciliation!
      const activeReplay = await transport.consume({
        claimId: claimReleaseId,
        action: 'REPLAY_LEASE',
        attemptNumber: 1,
        workerId: 'worker-2',
        leaseEpoch: 2,
        leaseToken: readyW2.leaseToken,
      });
      expect(activeReplay.status).toBe(200);

      const lostAckDispatchId = generateUUIDv7(fakeNow.getTime());
      const auth1 = InternalClaimCheckAuthorizeSendResponseSchema.parse(
        (
          await transport.authorizeSend({
            claimId: claimReleaseId,
            attemptNumber: 1,
            workerId: 'worker-2',
            leaseEpoch: 2,
            leaseToken: readyW2.leaseToken,
            dispatchAttemptId: lostAckDispatchId,
          })
        ).body
      );
      expect(auth1.authorizedToSend).toBe(true);

      const authLostAckReplay = InternalClaimCheckAuthorizeSendResponseSchema.parse(
        (
          await transport.authorizeSend({
            claimId: claimReleaseId,
            attemptNumber: 1,
            workerId: 'worker-2',
            leaseEpoch: 2,
            leaseToken: readyW2.leaseToken,
            dispatchAttemptId: lostAckDispatchId,
          })
        ).body
      );
      expect(authLostAckReplay.authorizedToSend).toBe(false);
      expect(authLostAckReplay.alreadyDispatched).toBe(true);
      if (authLostAckReplay.alreadyDispatched) {
        expect(authLostAckReplay.reasonCode).toBe('DISPATCH_ALREADY_AUTHORIZED');
      }

      // 5. Attempt 1..5 cap + sequential backoff [15, 45, 120, 240]s + TURN_DISPATCH_ALREADY_STARTED (k<5) vs TURN_DISPATCH_CAP_REACHED_UNCONFIRMED (k=5)
      let capProviderCalls = 0;
      const retryableProvider: FakeResendProvider = {
        async send(): Promise<FakeResendProviderResult> {
          capProviderCalls++;
          return { outcome: 'RETRYABLE_FAILED', outcomeCode: 'RESEND_429' };
        },
      };
      const capHarness = new NotificationClaimCheckV2Harness({
        workerId: 'cap-worker-1',
        transport,
        provider: retryableProvider,
        monoClock: () => fakeNow.getTime(),
      });

      // Turn 1: Acquire & Authorize without turn-outcome -> simulate interruption -> Worker 2 TAKE_OVER triggers R2b TURN_DISPATCH_ALREADY_STARTED (+15s)
      const acqCap1 = InternalClaimCheckConsumeReadyEmailChangeOtpSchema.parse(
        (
          await transport.consume({
            claimId: claimCapId,
            action: 'ACQUIRE',
            attemptNumber: 1,
            workerId: 'cap-worker-1',
            acquisitionId: generateUUIDv7(),
          })
        ).body
      );
      const authCap1 = await transport.authorizeSend({
        claimId: claimCapId,
        attemptNumber: 1,
        workerId: 'cap-worker-1',
        leaseEpoch: acqCap1.leaseEpoch,
        leaseToken: acqCap1.leaseToken,
        dispatchAttemptId: generateUUIDv7(fakeNow.getTime()),
      });
      expect(authCap1.status).toBe(200);
      capProviderCalls++; // provider was called once during turn 1 before crash

      // Expire Turn 1 lease (+35s) -> TAKE_OVER sees dispatch_started_at IS NOT NULL -> 409 TURN_DISPATCH_ALREADY_STARTED next=2
      fakeNow = new Date(fakeNow.getTime() + 35_000);
      const takeOverStarted = await transport.consume({
        claimId: claimCapId,
        action: 'TAKE_OVER',
        attemptNumber: 1,
        workerId: 'cap-worker-2',
        acquisitionId: generateUUIDv7(),
      });
      expect(takeOverStarted.status).toBe(409);
      const startedErr = InternalClaimCheckV2DispatchStartedNextTurnErrorSchema.parse(takeOverStarted.body);
      expect(startedErr.code).toBe('TURN_DISPATCH_ALREADY_STARTED');
      expect(startedErr.nextAttemptNumber).toBe(2);

      // Too early for Attempt 2 -> 409 RETRY_BACKOFF_NOT_ELIGIBLE
      const tooEarly = await transport.consume({
        claimId: claimCapId,
        action: 'ACQUIRE',
        attemptNumber: 2,
        workerId: 'cap-worker-1',
        acquisitionId: generateUUIDv7(),
      });
      expect(tooEarly.status).toBe(409);
      expect(InternalClaimCheckV2BackoffErrorSchema.parse(tooEarly.body).code).toBe('RETRY_BACKOFF_NOT_ELIGIBLE');

      // Sequential retries across turns 2..5 obeying EMAIL_CHANGE_RETRY_DELAYS_SECONDS = [15, 45, 120, 240]
      expect(EMAIL_CHANGE_RETRY_DELAYS_SECONDS).toEqual([15, 45, 120, 240]);
      for (let attempt = 2; attempt <= EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS; attempt++) {
        const delaySec = EMAIL_CHANGE_RETRY_DELAYS_SECONDS[attempt - 2]!;
        fakeNow = new Date(fakeNow.getTime() + delaySec * 1000);
        const turnRes = await capHarness.processOutboxEvent(evCap, {
          attemptNumber: attempt,
          action: 'ACQUIRE',
          acquisitionId: generateUUIDv7(),
          localLease: { owned: true, remainingLocalLeaseMs: 25_000 },
        });
        expect(turnRes.providerCallsMade).toBe(1);
        expect(turnRes.recordedTurnStatus).toBe('RETRYABLE_FAILED');
      }
      expect(capProviderCalls).toBe(EMAIL_CHANGE_DELIVERY_MAX_ATTEMPTS);

      // Attempt 6 OR TAKE_OVER on Turn 5 returns 409 TURN_DISPATCH_CAP_REACHED_UNCONFIRMED (reconciliationOnly = true)
      fakeNow = new Date(fakeNow.getTime() + 300_000);
      const cap6 = await transport.consume({
        claimId: claimCapId,
        action: 'ACQUIRE',
        attemptNumber: 6,
        workerId: 'cap-worker-1',
        acquisitionId: generateUUIDv7(),
      });
      expect(cap6.status).toBe(409);
      const cap6Err = InternalClaimCheckV2DispatchCapReachedErrorSchema.parse(cap6.body);
      expect(cap6Err.code).toBe('TURN_DISPATCH_CAP_REACHED_UNCONFIRMED');
      expect(cap6Err.reconciliationOnly).toBe(true);

      const cap5TakeOver = await transport.consume({
        claimId: claimCapId,
        action: 'TAKE_OVER',
        attemptNumber: 5,
        workerId: 'cap-worker-2',
        acquisitionId: generateUUIDv7(),
      });
      expect(cap5TakeOver.status).toBe(409);
      expect(InternalClaimCheckV2DispatchCapReachedErrorSchema.parse(cap5TakeOver.body).code).toBe(
        'TURN_DISPATCH_CAP_REACHED_UNCONFIRMED'
      );
      expect(capProviderCalls).toBeLessThanOrEqual(5);
    } finally {
      await runtime.close();
    }
  });

  it('PR-30-R02: fails closed with 503 SERVICE_UNAVAILABLE and zero v2 outbox rows by default while preserving A-02 v1 & profile', async () => {
    const fakeNow = new Date('2026-12-01T15:00:00.000Z');
    const disabledEnv = buildRuntimeEnv(env);
    delete disabledEnv.IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED;
    const runtime = await startConfiguredIdentityRuntime(disabledEnv, () => fakeNow);

    try {
      expect(runtime.config.emailChangeWriterV2Enabled).toBe(false);

      const password = 'SafeDefaultGuard#2026!';
      const userId = await createSeededUser(env, {
        email: 'failclosed-ec@example.com',
        name: 'Fail Closed User',
        password,
      });
      const cookie = await signInUser(runtime.baseUrl, 'failclosed-ec@example.com', password, '10.9.0.1');

      // Profile read/update continues working cleanly
      const profGet = await fetch(`${runtime.baseUrl}/api/v1/identity/profile`, {
        headers: { Cookie: cookie, 'X-Forwarded-For': '10.9.0.1' },
      });
      expect(profGet.status).toBe(200);
      const profBody = (await profGet.json()) as { pendingEmailChange: unknown };
      expect(profBody.pendingEmailChange).toBeNull();

      // Direct calls across all A-04 email-change endpoints fail closed with 503
      const blockedRequests: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [
        { path: '/api/v1/identity/profile/email-change/current', method: 'GET' },
        {
          path: '/api/v1/identity/profile/email-change/initiate',
          method: 'POST',
          body: { currentPassword: password, newEmail: 'should-not-emit@example.com' },
        },
        {
          path: '/api/v1/identity/profile/email-change/verify-otp',
          method: 'POST',
          body: { requestId: '01955000-0000-7000-8000-000000000001', side: 'OLD', otpCode: '123456' },
        },
        {
          path: '/api/v1/identity/profile/email-change/cancel',
          method: 'POST',
          body: { requestId: '01955000-0000-7000-8000-000000000001' },
        },
        {
          path: '/api/v1/identity/profile/email-change/commit',
          method: 'POST',
          body: { requestId: '01955000-0000-7000-8000-000000000001' },
        },
      ];
      for (const reqSpec of blockedRequests) {
        const res = await fetch(`${runtime.baseUrl}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: {
            Origin: WEB_ORIGIN,
            Cookie: cookie,
            'X-Forwarded-For': '10.9.0.1',
            ...(reqSpec.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: reqSpec.body ? JSON.stringify(reqSpec.body) : undefined,
        });
        expect(res.status).toBe(503);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe(ProfileErrorCode.SERVICE_UNAVAILABLE);
      }

      const ecCount = await env.pool.query<{ c: string }>(
        'SELECT count(*)::text AS c FROM "email_change_requests" WHERE "user_id" = $1',
        [userId]
      );
      expect(Number(ecCount.rows[0]!.c)).toBe(0);

      const v2OutboxCount = await env.pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM "outbox_events"
          WHERE "aggregate_id" = $1
             OR "event_type" IN ('EMAIL_CHANGE_OTP_DISPATCH', 'EMAIL_CHANGE_NOTICE_DISPATCH')`,
        [userId]
      );
      expect(Number(v2OutboxCount.rows[0]!.c)).toBe(0);

      // A-02 v1 Claim Check path remains completely operational while A-04 writer is locked off
      const a02UserId = generateUUIDv7(fakeNow.getTime());
      await env.pool.query(
        `INSERT INTO "users" ("id", "name", "email", "email_verified", "status")
         VALUES ($1, 'A02 Active Unverified', 'a02-still-works@example.com', false, 'ACTIVE')`,
        [a02UserId]
      );
      const v1ClaimId = generateUUIDv7(fakeNow.getTime());
      const v1VerifId = generateUUIDv7(fakeNow.getTime());
      const v1Exp = new Date(fakeNow.getTime() + 900_000);
      await env.pool.query(
        `INSERT INTO "verifications" ("id", "identifier", "value", "user_id", "purpose", "target_email", "target_email_version", "status", "expires_at", "created_at", "updated_at")
         VALUES ($1, $2, 'CLAIM_CHECK', $3, 'EMAIL_VERIFICATION', 'a02-still-works@example.com', 1, 'PENDING', $4::timestamptz, $5::timestamptz, $5::timestamptz)`,
        [v1VerifId, `a02:${v1VerifId}`, a02UserId, v1Exp, fakeNow]
      );
      await env.pool.query(
        `INSERT INTO "email_verification_challenges" ("id", "user_id", "purpose", "email_snapshot", "email_version", "otp_hmac", "status", "issued_at", "expires_at")
         VALUES ($1, $2, 'EMAIL_VERIFICATION', 'a02-still-works@example.com', 1, $3, 'PENDING', $4::timestamptz, $5::timestamptz)`,
        [v1VerifId, a02UserId, '0'.repeat(64), fakeNow, v1Exp]
      );
      const sealedV1 = encryptClaimCheckPayload(runtime.config.claimCheckEncryptionKey, {
        userId: a02UserId,
        emailVersion: 1,
        toEmail: 'a02-still-works@example.com',
        otp: '112233',
        expiresAt: v1Exp.toISOString(),
      });
      await env.pool.query(
        `INSERT INTO "claim_check_payloads" ("claim_id", "challenge_id", "user_id", "purpose", "status", "encrypted_payload", "expires_at", "created_at")
         VALUES ($1, $2, $3, 'EMAIL_VERIFICATION', 'ACTIVE', $4, $5::timestamptz, $6::timestamptz)`,
        [v1ClaimId, v1VerifId, a02UserId, sealedV1, v1Exp, fakeNow]
      );
      const a02ConsumeRes = await fetch(`${runtime.baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'x-claim-check-key': runtime.config.claimCheckInternalKey,
          'x-service-id': 'notification-service',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ claimId: v1ClaimId, attemptNumber: 1 }),
      });
      expect(a02ConsumeRes.status).toBe(200);
      expect(((await a02ConsumeRes.json()) as { otp: string }).otp).toBe('112233');
    } finally {
      await runtime.close();
    }
  });
});
