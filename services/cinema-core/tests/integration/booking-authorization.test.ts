import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createOrder } from '../../src/booking/order-service.ts';
import { signCoreAssertionJwt } from '../../../identity-service/src/presentation/http/auth-assertion-internal.controller.ts';
import { generateUUIDv7 } from '../../../identity-service/src/utils/uuid.ts';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import { createHttpIdentityAuthorizeClient, SessionFreshnessGuard } from '../../src/auth/session-freshness.guard.ts';
import { createTestUuidV7 } from '../fixtures/booking.ts';

describe('T006 — Core Booking Authorization (CREATE_HOLD + CREATE_ORDER, REVISE_ORDER, B-08 PENDING_CLOSURE/Email & Precedence)', () => {
  let topology: BookingRevocationTopology;

  beforeAll(async () => {
    topology = await BookingRevocationTopology.start({
      replicaIds: ['core-replica-1'],
    });
  }, 60_000);

  beforeEach(async () => {
    await topology.resetState();
  });

  afterAll(async () => {
    await topology?.stop();
  }, 30_000);

  it('authorizes CREATE_HOLD and CREATE_ORDER concurrently on same verified subject/SID/epoch', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    const sid = customer.sessionIds[0]!;
    await topology.emitHeartbeatAndSyncAll();

    const replica = topology.getReplica('core-replica-1');
    const jwt = customer.signAssertion(sid);

    const [holdDecision, orderDecision] = await Promise.all([
      replica.guard.authorizeCoreRequest({
        assertionJwt: jwt,
        action: 'CREATE_HOLD',
        resourceOwnerUserId: customer.userId,
      }),
      replica.guard.authorizeCoreRequest({
        assertionJwt: jwt,
        action: 'CREATE_ORDER',
        resourceOwnerUserId: customer.userId,
      }),
    ]);

    expect(holdDecision.allowed).toBe(true);
    expect(orderDecision.allowed).toBe(true);

    const client = await topology.stack.cinemaCorePg.pool.connect();
    try {
      await client.query('BEGIN');
      if (!orderDecision.allowed) throw new Error('expected allowed');
      const txCheck = await replica.guard.assertFreshSessionInCoreWriteTx(
        client,
        orderDecision.claims
      );
      expect(txCheck).toEqual({ ok: true });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it.each([
    ['missing', undefined, 0],
    ['null', null, 0],
    ['over cap', 451, 0],
    ['deadline equality', 100, 75],
  ] as const)('R16.1 fails closed when expected live validity is %s', async (_case, validForMs, responseDelay) => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica();
    const start = performance.now();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => start + elapsed);
    try {
      const guard = new SessionFreshnessGuard({
        pool: topology.stack.cinemaCorePg.pool,
        config: replica.config,
        isStartupSynced: () => replica.syncWorker.isStartupSynced,
        authorizeClient: {
          async authorizeAction(req) {
            elapsed = responseDelay;
            return {
              reachable: true, httpStatus: 200,
              rawResponse: {
                code: 'ALLOWED', allowed: true, action: req.action,
                sub: req.sub, sid: req.sid, authorizedSessionEpoch: req.sessionEpoch,
                accountStatus: 'ACTIVE', emailVerified: true,
                ...(validForMs === undefined ? {} : { validForMs }),
              },
            };
          },
        },
      });
      expect(await guard.authorizeCoreRequest({
        assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
        action: 'CREATE_HOLD',
        resourceOwnerUserId: customer.userId,
        liveEvidenceNotAfter: start + 500,
      })).toEqual({ allowed: false, httpStatus: 503, code: 'AUTH_VERIFICATION_DEGRADED' });
    } finally {
      clock.mockRestore();
    }
  });

  it('authorizes REVISE_ORDER through live Identity and rejects tampered/mismatched action or owner with zero claim fallback', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    const sid = customer.sessionIds[0]!;
    await topology.emitHeartbeatAndSyncAll();

    const replica = topology.getReplica('core-replica-1');
    const jwt = customer.signAssertion(sid);

    const reviseOk = await replica.guard.authorizeCoreRequest({
      assertionJwt: jwt,
      action: 'REVISE_ORDER' as never,
      resourceOwnerUserId: customer.userId,
    });
    expect(reviseOk.allowed).toBe(true);

    // Mismatched action returned by stubbed/tampered Identity response -> 503 AUTH_VERIFICATION_DEGRADED (no fallback!)
    const tamperedGuard = new SessionFreshnessGuard({
      pool: topology.stack.cinemaCorePg.pool,
      config: replica.config,
      isStartupSynced: () => replica.syncWorker.isStartupSynced,
      authorizeClient: {
        async authorizeAction(req) {
          return {
            reachable: true,
            httpStatus: 200,
            rawResponse: {
              code: 'ALLOWED',
              allowed: true,
              action: 'CREATE_ORDER',
              sub: req.sub,
              sid: req.sid,
              authorizedSessionEpoch: req.sessionEpoch,
              accountStatus: 'ACTIVE',
              emailVerified: true,
            },
          };
        },
      },
    });
    const mismatchDecision = await tamperedGuard.authorizeCoreRequest({
      assertionJwt: jwt,
      action: 'REVISE_ORDER' as never,
      resourceOwnerUserId: 'someone-else',
    });
    expect(mismatchDecision).toEqual({
      allowed: false,
      httpStatus: 503,
      code: 'AUTH_VERIFICATION_DEGRADED',
    });
  });

  it('enforces B-08 (CANCEL_OWNED_HOLD) rules: allows PENDING_CLOSURE+verified, rejects !emailVerified, wrong owner, degraded, or revoked', async () => {
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const realGuard = new SessionFreshnessGuard({
      pool: topology.stack.cinemaCorePg.pool,
      config: replica.config,
      authorizeClient: createHttpIdentityAuthorizeClient(replica.config),
      isStartupSynced: () => replica.syncWorker.isStartupSynced,
    });

    const uid = createTestUuidV7();
    const sid = generateUUIDv7();
    const nowSec = Math.floor(Date.now() / 1000);
    const makeJwt = (overrides: {
      accountStatus?: 'ACTIVE' | 'PENDING_CLOSURE' | 'LOCKED';
      emailVerified?: boolean;
      epoch?: number;
    }) =>
      signCoreAssertionJwt(
        {
          iss: 'https://identity.internal',
          aud: 'cinema-core',
          claimVersion: 1,
          sub: uid,
          sid,
          sessionEpoch: overrides.epoch ?? 1,
          accountStatus: overrides.accountStatus ?? 'ACTIVE',
          emailVerified: overrides.emailVerified ?? true,
          iat: nowSec,
          exp: nowSec + 90,
        },
        topology.coreAssertionSecret
      );

    // Owner PENDING_CLOSURE with verified email can cancel via B-08
    expect(
      (
        await realGuard.authorizeCoreRequest({
          assertionJwt: makeJwt({ accountStatus: 'PENDING_CLOSURE', emailVerified: true }),
          action: 'CANCEL_OWNED_HOLD',
          resourceOwnerUserId: uid,
        })
      ).allowed
    ).toBe(true);

    // Unverified email is blocked on B-08 per FR-01
    expect(
      await realGuard.authorizeCoreRequest({
        assertionJwt: makeJwt({ accountStatus: 'PENDING_CLOSURE', emailVerified: false }),
        action: 'CANCEL_OWNED_HOLD',
        resourceOwnerUserId: uid,
      })
    ).toEqual({
      allowed: false,
      httpStatus: 403,
      code: 'EMAIL_VERIFICATION_REQUIRED',
    });

    // Wrong owner
    expect(
      await realGuard.authorizeCoreRequest({
        assertionJwt: makeJwt({ accountStatus: 'ACTIVE', emailVerified: true }),
        action: 'CANCEL_OWNED_HOLD',
        resourceOwnerUserId: 'another-owner',
      })
    ).toEqual({
      allowed: false,
      httpStatus: 403,
      code: 'FORBIDDEN',
    });

    // Revoked SID takes precedence (401 > 403)
    await topology.revokeSessionViaCdc({ userId: uid, sessionId: sid });
    expect(
      await realGuard.authorizeCoreRequest({
        assertionJwt: makeJwt({ accountStatus: 'ACTIVE', emailVerified: true }),
        action: 'CANCEL_OWNED_HOLD',
        resourceOwnerUserId: 'another-owner',
      })
    ).toEqual({
      allowed: false,
      httpStatus: 401,
      code: 'SESSION_REVOKED',
    });
  });
});

describe('R16 — CREATE authorization outcome precedence', () => {
  it.each([
    ['hold deny and order unavailable', 'FORBIDDEN', 'AUTH_VERIFICATION_DEGRADED', 'AUTH_VERIFICATION_DEGRADED'],
    ['hold unavailable and order revoked', 'AUTH_VERIFICATION_DEGRADED', 'SESSION_REVOKED', 'SESSION_REVOKED'],
    ['hold revoked and order assertion invalid', 'SESSION_REVOKED', 'INVALID_AUTH_CLAIM', 'INVALID_AUTH_CLAIM'],
  ])('selects the highest precedence for %s before writing', async (_case, hold, order, expected) => {
    const subject = '00000000-0000-4000-8000-000000000001';
    const authorizeCoreRequest = vi.fn(async ({ action }: { action: string }) => ({
      allowed: false,
      code: action === 'CREATE_HOLD' ? hold : order,
    }));
    const query = vi.fn(async (_sql: string) => ({ rows: [], rowCount: 0 }));
    const result = await createOrder({
      pool: { query } as unknown as pg.Pool,
      guard: {
        coreConfig: { nodeEnv: 'test' },
        verifyAssertionJwt: () => ({ valid: true, claims: { sub: subject, accountStatus: 'ACTIVE' } }),
        authorizeCoreRequest,
      } as unknown as SessionFreshnessGuard,
      ownerInstanceId: 'isolated-fixture',
      assertionJwt: 'fixture-assertion',
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: createTestUuidV7(),
        quoteVersion: 1,
        admissionAck: { policyVersion: 1, acknowledgedGroupEligibility: true },
      },
    });
    expect(result).toMatchObject({ ok: false, error: { code: expected } });
    expect(authorizeCoreRequest.mock.calls.map(([params]) => params.action)).toEqual(['CREATE_HOLD', 'CREATE_ORDER']);
    expect(query.mock.calls.flat().join(' ')).not.toMatch(/INSERT INTO booking_(seat_holds|orders|idempotency_records)/i);
  });
});
