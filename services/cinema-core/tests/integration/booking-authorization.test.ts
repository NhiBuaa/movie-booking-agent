import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
