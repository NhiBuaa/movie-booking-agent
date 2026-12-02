import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import { BookingTransactionError, runBookingWriteTransaction } from '../../src/booking/transaction.ts';
import { acquireUserRevocationAdvisoryLock } from '../../src/auth/advisory-lock.ts';

describe('T016 — Core Read Committed Booking Write Transaction Budget & Fail-Closed Guards', () => {
  let topology: BookingRevocationTopology;

  beforeAll(async () => {
    topology = await BookingRevocationTopology.start({ replicaIds: ['core-replica-1'] });
  }, 60_000);

  afterAll(async () => {
    await topology?.stop();
  }, 30_000);

  it('aborts with 503 BOOKING_TEMPORARILY_UNAVAILABLE on 100ms lock timeout when advisory lock is held past budget', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();

    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    const blockerClient = await topology.stack.cinemaCorePg.pool.connect();
    try {
      await blockerClient.query('BEGIN');
      await acquireUserRevocationAdvisoryLock(blockerClient, customer.userId);

      await expect(
        runBookingWriteTransaction({
          pool: topology.stack.cinemaCorePg.pool,
          guard: replica.guard,
          claims: auth.claims,
          budget: { totalBudgetMs: 250, commitTailReserveMs: 50, maxLockTimeoutMs: 60 },
          execute: async () => 'unreachable',
        })
      ).rejects.toMatchObject({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      });

      await blockerClient.query('ROLLBACK');
    } finally {
      blockerClient.release();
    }
  });

  it('aborts with 401 SESSION_REVOKED inside transaction after lock wait if revocation arrived', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    await topology.revokeSessionViaCdc({
      userId: customer.userId,
      sessionId: customer.sessionIds[0]!,
    });

    try {
      await runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        execute: async () => 'should-not-run',
      });
      expect.fail('Expected BookingTransactionError SESSION_REVOKED');
    } catch (err) {
      expect(err).toBeInstanceOf(BookingTransactionError);
      expect((err as BookingTransactionError).httpStatus).toBe(401);
      expect((err as BookingTransactionError).code).toBe('SESSION_REVOKED');
    }
  });
});
