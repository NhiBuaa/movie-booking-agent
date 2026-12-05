import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import { TEST_IDS } from '../fixtures/booking.ts';

describe('T013 — Booking Revocation Topology Fixture Smoke on A-05 Baseline', () => {
  let topology: BookingRevocationTopology;

  beforeAll(async () => {
    topology = await BookingRevocationTopology.start({
      replicaIds: ['core-replica-1', 'core-replica-2'],
    });
  }, 60_000);

  beforeEach(async () => {
    await topology.resetState();
  });

  afterAll(async () => {
    await topology?.stop();
  }, 30_000);

  it('boots Identity + multi-replica Core DB/guards, syncs HEALTHY heartbeat, measures clocks, and enforces SID logout revocation', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(2);
    const sid1 = customer.sessionIds[0]!;
    const sid2 = customer.sessionIds[1]!;

    await topology.emitHeartbeatAndSyncAll();

    const replica1 = topology.getReplica('core-replica-1');
    const replica2 = topology.getReplica('core-replica-2');

    // Both replicas permit verified CREATE_HOLD on healthy baseline
    const allow1 = await replica1.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(sid1),
      action: 'CREATE_HOLD',
      resourceOwnerUserId: customer.userId,
    });
    expect(allow1.allowed).toBe(true);

    const clocks = await topology.readDbClockSkew();
    expect(clocks.skewMs).toBeLessThan(5_000);

    // Revoke sid1 only via SESSION_SID_REVOKED message & check replica2 rejects sid1 while sid2 remains active
    await topology.revokeSessionViaCdc({
      userId: customer.userId,
      sessionId: sid1,
    });

    const denySid1 = await replica2.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(sid1),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    expect(denySid1).toMatchObject({
      allowed: false,
      httpStatus: 401,
      code: 'SESSION_REVOKED',
    });

    const allowSid2 = await replica2.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(sid2),
      action: 'CREATE_HOLD',
      resourceOwnerUserId: customer.userId,
    });
    expect(allowSid2.allowed).toBe(true);
    expect(TEST_IDS.showtimeActive64).toBe('st-test-64-active');
  });
});
