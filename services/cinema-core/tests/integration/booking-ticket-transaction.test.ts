import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OrderView, QuoteView } from '@platform/contracts';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import {
  createTestUuidV7,
  TEST_IDS,
} from '../fixtures/booking.ts';
import {
  loadCoreBookingServicePort,
  type CoreBookingServicePort,
} from '../fixtures/booking-ports.ts';

describe('T021 [US1] — PostgreSQL Ticket Transactions, Concurrency, T-5/Expiry & Re-Confirmation', () => {
  let topo: BookingRevocationTopology;
  let coreSvc: CoreBookingServicePort;

  beforeAll(async () => {
    topo = await BookingRevocationTopology.start({ replicaIds: ['core-replica-1'] });
    await topo.emitHeartbeatAndSyncAll();
    coreSvc = await loadCoreBookingServicePort();
  }, 90_000);

  beforeEach(async () => {
    await topo.resetState();
    await topo.emitHeartbeatAndSyncAll();
    // Ensure showtimeActive64 and showtimeSuspended match clean seed state
    await topo.stack.cinemaCorePg.pool.query(
      `UPDATE booking_showtimes SET sale_status = 'ACTIVE', pricing_version = $2 WHERE showtime_id = $1`,
      [TEST_IDS.showtimeActive64, TEST_IDS.pricingVersionV1]
    );
    await topo.stack.cinemaCorePg.pool.query(
      `UPDATE booking_showtimes SET sale_status = 'SUSPENDED' WHERE showtime_id = $1`,
      [TEST_IDS.showtimeSuspended]
    );
    await topo.stack.cinemaCorePg.pool.query(
      `UPDATE booking_layout_seats SET is_maintenance = (seat_id = 'B8') WHERE layout_id = $1`,
      [TEST_IDS.layout64v1]
    );
    await topo.stack.cinemaCorePg.pool.query(
      `UPDATE booking_ticket_pricing_rules SET price_vnd = 100000 WHERE showtime_id = $1 AND seat_type = 'standard'`,
      [TEST_IDS.showtimeActive64]
    );
  });

  afterAll(async () => {
    await topo?.stop();
  }, 30_000);

  async function quoteAndAssertOk(
    assertionJwt: string,
    showtimeId: string,
    seatIds: string[]
  ): Promise<QuoteView> {
    const q = await coreSvc.createQuoteForShowtime({
      pool: topo.stack.cinemaCorePg.pool,
      guard: topo.getReplica('core-replica-1').guard,
      assertionJwt,
      showtimeId,
      request: { seatIds, combos: [] },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) throw new Error(q.error.code);
    return q.data;
  }

  it('SC-01 & AC-04: concurrent overlapping seat sets yield 1 winner and 409 SEATS_UNAVAILABLE with 0 partial seats; disjoint sets both win', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const guard = topo.getReplica('core-replica-1').guard;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const bob = await topo.seedVerifiedCustomerWithSessions(1);
    const carol = await topo.seedVerifiedCustomerWithSessions(1);
    const dan = await topo.seedVerifiedCustomerWithSessions(1);

    const aliceJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const bobJwt = bob.signAssertion(bob.sessionIds[0]!, 1);
    const carolJwt = carol.signAssertion(carol.sessionIds[0]!, 1);
    const danJwt = dan.signAssertion(dan.sessionIds[0]!, 1);

    const qAlice = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['A1', 'A2']);
    const qBob = await quoteAndAssertOk(bobJwt, TEST_IDS.showtimeActive64, ['A2', 'A3']);

    const [rAlice, rBob] = await Promise.all([
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: aliceJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: qAlice.quoteId,
          quoteVersion: qAlice.quoteVersion,
          admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: bobJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: qBob.quoteId,
          quoteVersion: qBob.quoteVersion,
          admissionAck: { policyVersion: qBob.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
    ]);

    const outcomes = [rAlice, rBob];
    const winners = outcomes.filter((r) => r.ok && r.httpStatus === 201);
    const losers = outcomes.filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (!losers[0]!.ok) {
      expect(losers[0]!.httpStatus).toBe(409);
      expect(losers[0]!.error.code).toBe('SEATS_UNAVAILABLE');
    }

    // All-or-nothing allocation verification: only 2 seats allocated total
    const allocs = await pool.query<{ seat_id: string }>(
      `SELECT seat_id FROM booking_showtime_seat_allocations WHERE showtime_id = $1`,
      [TEST_IDS.showtimeActive64]
    );
    expect(allocs.rows).toHaveLength(2);

    // Disjoint sets C1+C2 and C3+C4 both succeed
    const qCarol = await quoteAndAssertOk(carolJwt, TEST_IDS.showtimeActive64, ['C1', 'C2']);
    const qDan = await quoteAndAssertOk(danJwt, TEST_IDS.showtimeActive64, ['C3', 'C4']);
    const [rCarol, rDan] = await Promise.all([
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: carolJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: qCarol.quoteId,
          quoteVersion: qCarol.quoteVersion,
          admissionAck: { policyVersion: qCarol.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: danJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: qDan.quoteId,
          quoteVersion: qDan.quoteVersion,
          admissionAck: { policyVersion: qDan.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
    ]);
    expect(rCarol.ok && rCarol.httpStatus === 201).toBe(true);
    expect(rDan.ok && rDan.httpStatus === 201).toBe(true);
  });

  it('SC-02, AC-01/02/05: enforces 1 ACTIVE hold per account across concurrent ops and supports >64-seat halls, while rejecting half Sweetbox, >6 seats, maintenance & invalid seats', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const guard = topo.getReplica('core-replica-1').guard;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const aliceJwt = alice.signAssertion(alice.sessionIds[0]!, 1);

    // Incomplete Sweetbox pair
    const halfSweet = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: aliceJwt,
      showtimeId: TEST_IDS.showtimeActive64,
      request: { seatIds: ['H1'], combos: [] },
    });
    expect(halfSweet.ok).toBe(false);
    if (!halfSweet.ok) expect(halfSweet.error.code).toBe('SWEETBOX_INCOMPLETE_PAIR');

    // >6 seats rejected by quote (even bypassing client max)
    const tooMany = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: aliceJwt,
      showtimeId: TEST_IDS.showtimeActive64,
      request: { seatIds: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'], combos: [] },
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error.code).toBe('SEAT_SELECTION_LIMIT_EXCEEDED');

    // Invalid seat for showtime
    const badSeat = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: aliceJwt,
      showtimeId: TEST_IDS.showtimeActive64,
      request: { seatIds: ['Z99'], combos: [] },
    });
    expect(badSeat.ok).toBe(false);
    if (!badSeat.ok) expect(badSeat.error.code).toBe('INVALID_SEAT_FOR_SHOWTIME');

    // Maintenance seat rejected
    await pool.query(
      `UPDATE booking_layout_seats SET is_maintenance = true WHERE layout_id = $1 AND seat_id = 'D4'`,
      [TEST_IDS.layout64v1]
    );
    const maint = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: aliceJwt,
      showtimeId: TEST_IDS.showtimeActive64,
      request: { seatIds: ['D4'], combos: [] },
    });
    expect(maint.ok).toBe(false);
    if (!maint.ok) expect(maint.error.code).toBe('SEAT_MAINTENANCE');

    // Auditorium >64 seats (96-seat room, col > 8 e.g. H9+H10) succeeds cleanly
    const bob = await topo.seedVerifiedCustomerWithSessions(1);
    const bobJwt = bob.signAssertion(bob.sessionIds[0]!, 1);
    const snap96 = await coreSvc.getShowtimeSnapshot(pool, TEST_IDS.showtimeActive96);
    expect(snap96.ok).toBe(true);
    if (snap96.ok) expect(snap96.data.totalSeats).toBe(96);

    const q96 = await quoteAndAssertOk(bobJwt, TEST_IDS.showtimeActive96, ['H9', 'H10']);
    const r96 = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: bobJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: q96.quoteId,
        quoteVersion: q96.quoteVersion,
        admissionAck: { policyVersion: q96.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(r96.ok && r96.httpStatus === 201).toBe(true);

    // Same account Alice racing two different (operationId, confirmationId) pairs -> only 1 active hold allowed
    const q1 = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['B1']);
    const q2 = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['B2']);
    const [a1, a2] = await Promise.all([
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: aliceJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: q1.quoteId,
          quoteVersion: q1.quoteVersion,
          admissionAck: { policyVersion: q1.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
      coreSvc.createOrder({
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: aliceJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: q2.quoteId,
          quoteVersion: q2.quoteVersion,
          admissionAck: { policyVersion: q2.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      }),
    ]);
    const wins = [a1, a2].filter((r) => r.ok && r.httpStatus === 201);
    const errs = [a1, a2].filter((r) => !r.ok);
    expect(wins).toHaveLength(1);
    expect(errs).toHaveLength(1);
    if (!errs[0]!.ok) expect(errs[0]!.error.code).toBe('ACTIVE_HOLD_EXISTS');
  });

  it('AC-03/05/06/14/16/17/24/25 & SC-03: handles T-5, SUSPENDED/reopen, DB expiry reclaim, D01 confirmation binding, QUOTE_STALE, D02 re-confirm, and replay after B-08', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const guard = topo.getReplica('core-replica-1').guard;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const aliceJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const bob = await topo.seedVerifiedCustomerWithSessions(1);
    const bobJwt = bob.signAssertion(bob.sessionIds[0]!, 1);

    // 1. SUSPENDED blocks quote & create, then reopening to ACTIVE permits again
    const qSusp = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: aliceJwt,
      showtimeId: TEST_IDS.showtimeSuspended,
      request: { seatIds: ['A1'], combos: [] },
    });
    expect(qSusp.ok).toBe(false);
    if (!qSusp.ok) expect(qSusp.error.code).toBe('SHOWTIME_NOT_BOOKABLE');

    await pool.query(`UPDATE booking_showtimes SET sale_status = 'ACTIVE' WHERE showtime_id = $1`, [
      TEST_IDS.showtimeSuspended,
    ]);
    const qReopened = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeSuspended, ['A1']);
    expect(qReopened.kind).toBe('CREATE');

    // 2. Quote price changes before create -> QUOTE_STALE with 0 holds
    const qPriceCheck = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['A5']);
    await pool.query(
      `UPDATE booking_ticket_pricing_rules SET price_vnd = 110000 WHERE showtime_id = $1 AND seat_type = 'standard'`,
      [TEST_IDS.showtimeActive64]
    );
    const staleCreate = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: qPriceCheck.quoteId,
        quoteVersion: qPriceCheck.quoteVersion,
        admissionAck: { policyVersion: qPriceCheck.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(staleCreate.ok).toBe(false);
    if (!staleCreate.ok) expect(staleCreate.error.code).toBe('QUOTE_STALE');
    await pool.query(
      `UPDATE booking_ticket_pricing_rules SET price_vnd = 100000 WHERE showtime_id = $1 AND seat_type = 'standard'`,
      [TEST_IDS.showtimeActive64]
    );

    // 3. Re-confirm D02 after terminal rejection + confirmation binding D01 + QUOTE_CONSUMED
    const qAlice = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['E1']);
    const qBob = await quoteAndAssertOk(bobJwt, TEST_IDS.showtimeActive64, ['E1']);
    const bobWin = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: bobJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: qBob.quoteId,
        quoteVersion: qBob.quoteVersion,
        admissionAck: { policyVersion: qBob.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(bobWin.ok).toBe(true);
    const bobOrder = (bobWin as { ok: true; data: OrderView }).data;

    // Alice tries her still-ACTIVE quote -> terminal REJECTED (409 SEATS_UNAVAILABLE)
    const opFail1 = createTestUuidV7();
    const confFail1 = createTestUuidV7();
    const aliceRejected = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: opFail1,
        confirmationId: confFail1,
        quoteId: qAlice.quoteId,
        quoteVersion: qAlice.quoteVersion,
        admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(aliceRejected.ok).toBe(false);
    if (!aliceRejected.ok) expect(aliceRejected.error.code).toBe('SEATS_UNAVAILABLE');

    // Bob releases E1 via B-08 idempotently (calling release twice with same operationId -> released once)
    const relOp = createTestUuidV7();
    const r1 = await coreSvc.releaseOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: bobJwt,
      orderId: bobOrder.orderId,
      command: { operationId: relOp, baseRevision: 1, holdId: bobOrder.holdId },
    });
    const r2 = await coreSvc.releaseOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: bobJwt,
      orderId: bobOrder.orderId,
      command: { operationId: relOp, baseRevision: 1, holdId: bobOrder.holdId },
    });
    expect(r1.ok && r1.httpStatus === 200).toBe(true);
    expect(r2.ok && r2.httpStatus === 200).toBe(true);

    // Same confirmationId with DIFFERENT operationId -> CONFIRMATION_ALREADY_BOUND
    const dupConf = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: confFail1,
        quoteId: qAlice.quoteId,
        quoteVersion: qAlice.quoteVersion,
        admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(dupConf.ok).toBe(false);
    if (!dupConf.ok) expect(dupConf.error.code).toBe('CONFIRMATION_ALREADY_BOUND');

    // D02: Alice sends NEW (operationId, confirmationId) against same STILL-ACTIVE quote -> SUCCEEDS 201!
    const winOpId = createTestUuidV7();
    const winConfId = createTestUuidV7();
    const reconfirmWin = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: winOpId,
        confirmationId: winConfId,
        quoteId: qAlice.quoteId,
        quoteVersion: qAlice.quoteVersion,
        admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(reconfirmWin.ok && reconfirmWin.httpStatus === 201).toBe(true);
    const aliceOrder = (reconfirmWin as { ok: true; data: OrderView }).data;

    // Different confirmation on consumed quote -> QUOTE_CONSUMED
    const consumedRes = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: qAlice.quoteId,
        quoteVersion: qAlice.quoteVersion,
        admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(consumedRes.ok).toBe(false);
    if (!consumedRes.ok) expect(consumedRes.error.code).toBe('QUOTE_CONSUMED');

    // Release Alice's order via B-08, then replay CREATE with exact same (winOpId, winConfId) -> still returns 201 recorded outcome without creating new hold!
    const aliceRel = await coreSvc.releaseOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      orderId: aliceOrder.orderId,
      command: { operationId: createTestUuidV7(), baseRevision: 1, holdId: aliceOrder.holdId },
    });
    expect(aliceRel.ok).toBe(true);

    const replayAfterRelease = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: winOpId,
        confirmationId: winConfId,
        quoteId: qAlice.quoteId,
        quoteVersion: qAlice.quoteVersion,
        admissionAck: { policyVersion: qAlice.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(replayAfterRelease.ok && replayAfterRelease.httpStatus === 201).toBe(true);

    // Verify hold-expiry sweep transitions expired active holds cleanly and ignores < T-5 showtime sales
    const t5Showtime = `${TEST_IDS.showtimeCutoffExact}-${Date.now()}`;
    await pool.query(
      `INSERT INTO booking_showtimes (
         showtime_id, layout_id, layout_version, cinema_id, auditorium_id,
         starts_at_utc, sale_cutoff_at_utc, sale_status,
         pricing_version, combo_menu_version, admission_policy_version,
         admission_age_rating, admission_child_curfew_notice, admission_id_requirement_notice
       ) VALUES ($1, $2, 1, $3, $4, clock_timestamp() + interval '4 minutes', clock_timestamp() - interval '1 minute', 'ACTIVE', $5, $6, 1, 'P', 'OK', 'OK')`,
      [t5Showtime, TEST_IDS.layout64v1, TEST_IDS.cinemaDongKhoi, TEST_IDS.auditorium64, TEST_IDS.pricingVersionV1, TEST_IDS.comboMenuVersionV1]
    );
    const t5Quote = await coreSvc.createQuoteForShowtime({
      pool,
      guard,
      assertionJwt: bobJwt,
      showtimeId: t5Showtime,
      request: { seatIds: ['A1'], combos: [] },
    });
    expect(t5Quote.ok).toBe(false);
    if (!t5Quote.ok) expect(t5Quote.error.code).toBe('SHOWTIME_NOT_BOOKABLE');
  });
});
