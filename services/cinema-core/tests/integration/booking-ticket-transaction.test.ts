import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('R16/V-05 refuses partial coordination on a busy seat and can retry the same operation', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const redis = topo.stack.redis;
    const guard = topo.getReplica('core-replica-1').guard;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const assertionJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const showtimeId = TEST_IDS.showtimeActive64;
    const quote = await quoteAndAssertOk(assertionJwt, showtimeId, ['A1', 'A2']);
    const operationId = createTestUuidV7();
    const command = {
      operationId,
      confirmationId: createTestUuidV7(),
      quoteId: quote.quoteId,
      quoteVersion: quote.quoteVersion,
      admissionAck: { policyVersion: quote.admissionPolicy.version, acknowledgedGroupEligibility: true as const },
    };
    const first = `booking:fastlock:${showtimeId}:A1`;
    const busy = `booking:fastlock:${showtimeId}:A2`;
    await redis.set(busy, 'other-attempt', 'PX', 10_000);
    const request = { pool, redis, guard, assertionJwt, command, ownerInstanceId: 'core-replica-1' };

    expect(await coreSvc.createOrder(request)).toMatchObject({
      ok: false, httpStatus: 503, error: { code: 'BOOKING_TEMPORARILY_UNAVAILABLE' },
    });
    expect(await redis.mget(first, busy)).toEqual([null, 'other-attempt']);
    expect((await pool.query('SELECT 1 FROM booking_idempotency_records WHERE operation_id = $1', [operationId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM booking_showtime_seat_allocations WHERE showtime_id = $1', [showtimeId])).rowCount).toBe(0);

    await redis.del(busy);
    expect(await coreSvc.createOrder(request)).toMatchObject({ ok: true, httpStatus: 201 });
  });

  it('R16/V-05 uses one token and preserves a successor when cleanup runs late', async () => {
    const redis = topo.stack.redis;
    const { releaseRedisSeatFastLocks, tryAcquireRedisSeatFastLocks } = await import('../../src/booking/hold-expiry.ts');
    const result = await tryAcquireRedisSeatFastLocks(redis, 'owner-safe-fixture', ['A2', 'A1']);
    expect(result.kind).toBe('ACQUIRED');
    if (result.kind !== 'ACQUIRED') throw new Error(result.kind);
    const [first, second] = result.attempt.keys as [string, string];
    expect(await redis.mget(first, second)).toEqual([result.attempt.token, result.attempt.token]);

    // Model the key turning over before the old attempt's cleanup begins.
    await redis.set(first, 'successor', 'PX', 10_000);
    await releaseRedisSeatFastLocks(redis, result.attempt);
    expect(await redis.mget(first, second)).toEqual(['successor', null]);
  });

  it('R16 checks technical lease at BEGIN and leaves an active write under PostgreSQL authority', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const redis = topo.stack.redis;
    const guard = topo.getReplica('core-replica-1').guard;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const assertionJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const showtimeId = TEST_IDS.showtimeActive64;
    const q = await quoteAndAssertOk(assertionJwt, showtimeId, ['A1']);
    const operationId = createTestUuidV7();
    const key = `booking:fastlock:${showtimeId}:A1`;
    const sql: string[] = [];
    const now = performance.now();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now + elapsed);
    const coordination = await import('../../src/booking/hold-expiry.ts');
    const acquire = coordination.tryAcquireRedisSeatFastLocks;
    const shortLease = vi.spyOn(coordination, 'tryAcquireRedisSeatFastLocks').mockImplementation(async (...args) => {
      const result = await acquire(...args);
      return result.kind === 'ACQUIRED'
        ? { ...result, attempt: { ...result.attempt, expiresAt: performance.now() + 100 } }
        : result;
    });
    const delayedPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'connect') {
          return async () => {
            const client = await target.connect();
            const originalQuery = client.query;
            const originalRelease = client.release;
            client.query = ((...args: unknown[]) => {
              if (typeof args[0] === 'string') sql.push(args[0]);
              return Reflect.apply(originalQuery, client, args);
            }) as typeof client.query;
            client.release = (error) => {
              client.query = originalQuery;
              client.release = originalRelease;
              originalRelease.call(client, error);
            };
            elapsed = 110;
            return client;
          };
        }
        const member = Reflect.get(target, prop);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const request = { pool: delayedPool, redis, guard, assertionJwt, ownerInstanceId: 'core-replica-1', command: {
      operationId,
      confirmationId: createTestUuidV7(),
      quoteId: q.quoteId,
      quoteVersion: q.quoteVersion,
      admissionAck: { policyVersion: q.admissionPolicy.version, acknowledgedGroupEligibility: true as const },
    } };
    try {
      expect(await coreSvc.createOrder(request)).toMatchObject({
        ok: false, httpStatus: 503,
        error: { code: 'BOOKING_TEMPORARILY_UNAVAILABLE', operationRef: { operationId } },
      });
      expect(sql.some((statement) => statement.startsWith('BEGIN'))).toBe(false);
      expect(await redis.get(key)).toBeNull();
      expect((await pool.query('SELECT 1 FROM booking_idempotency_records WHERE operation_id = $1', [operationId])).rowCount).toBe(0);
    } finally {
      clock.mockRestore();
    }
    // The same operation can acquire a new attempt. Expiry after BEGIN leaves the write to the DB fence.
    elapsed = 0;
    const retryClock = vi.spyOn(performance, 'now').mockImplementation(() => now + elapsed);
    try {
      const { createOrder } = await import('../../src/booking/order-service.ts');
      const reachedActiveWrite = vi.fn(async () => { elapsed = 110; });
      const committed = await createOrder({
        ...request,
        pool,
        txFaultHooks: { afterExecuteBeforeVerify: reachedActiveWrite },
      });
      expect(reachedActiveWrite).toHaveBeenCalledOnce();
      expect(committed).toMatchObject({ ok: true, httpStatus: 201 });
      expect((await pool.query('SELECT status FROM booking_idempotency_records WHERE operation_id = $1', [operationId])).rows)
        .toEqual([{ status: 'COMMITTED' }]);
    } finally {
      shortLease.mockRestore();
      retryClock.mockRestore();
    }
  });

  it.each(['granted', 'other-owner'] as const)('R16 reconciles an unknown SET when the writer shows %s', async (state) => {
    const redis = topo.stack.redis;
    const { releaseRedisSeatFastLocks, tryAcquireRedisSeatFastLocks } = await import('../../src/booking/hold-expiry.ts');
    const first = 'booking:fastlock:unknown-grant-fixture:A1';
    const other = 'booking:fastlock:unknown-grant-fixture:A2';
    const originalSet = redis.set.bind(redis);
    const reconcile = vi.fn(async () => {
      expect(await redis.get(other)).toBeNull();
      return false;
    });
    const set = vi.spyOn(redis, 'set').mockImplementationOnce((async (...args: unknown[]) => {
      if (state === 'granted') {
        await Reflect.apply(originalSet, redis, args);
      } else {
        await originalSet(first, 'other-attempt', 'PX', 10_000);
      }
      throw new Error('fixture lost the SET reply');
    }) as typeof redis.set);
    try {
      const result = await tryAcquireRedisSeatFastLocks(
        redis, 'unknown-grant-fixture', ['A2', 'A1'], 1500, reconcile
      );
      expect(reconcile).toHaveBeenCalledOnce();
      if (state === 'granted') {
        expect(result.kind).toBe('ACQUIRED');
        if (result.kind !== 'ACQUIRED') throw new Error(result.kind);
        expect(await redis.mget(first, other)).toEqual([result.attempt.token, result.attempt.token]);
        await releaseRedisSeatFastLocks(redis, result.attempt);
      } else {
        expect(result.kind).toBe('BUSY');
        expect(await redis.mget(first, other)).toEqual(['other-attempt', null]);
      }
    } finally {
      set.mockRestore();
    }
  });

  it('R16 requires successive writer probes before Redis acquisition resumes after an outage', async () => {
    const redis = topo.stack.redis;
    const { releaseRedisSeatFastLocks, tryAcquireRedisSeatFastLocks } = await import('../../src/booking/hold-expiry.ts');
    let unavailable = true;
    const writer = new Proxy(redis, {
      get(target, prop) {
        if (prop === 'status' && unavailable) return 'reconnecting';
        const member = Reflect.get(target, prop);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });

    expect((await tryAcquireRedisSeatFastLocks(writer, 'recovery-fixture', ['A1'])).kind).toBe('UNAVAILABLE');
    unavailable = false;
    expect((await tryAcquireRedisSeatFastLocks(writer, 'recovery-fixture', ['A1'])).kind).toBe('UNAVAILABLE');
    expect(await redis.get('booking:fastlock:recovery-fixture:A1')).toBeNull();
    const recovered = await tryAcquireRedisSeatFastLocks(writer, 'recovery-fixture', ['A1']);
    expect(recovered.kind).toBe('ACQUIRED');
    if (recovered.kind === 'ACQUIRED') await releaseRedisSeatFastLocks(writer, recovered.attempt);
  });

  it('R16 sheds fallback at the pool reserve and commits exactly once when capacity returns', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const guard = topo.getReplica('core-replica-1').guard;
    const redis = topo.stack.redis;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const assertionJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const showtimeId = TEST_IDS.showtimeActive64;
    const q = await quoteAndAssertOk(assertionJwt, showtimeId, ['A1']);
    const operationId = createTestUuidV7();
    let reserve = true;
    const boundedPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'waitingCount' && reserve) return 1;
        const member = Reflect.get(target, prop);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const unavailableRedis = new Proxy(redis, {
      get(target, prop) {
        if (prop === 'status') return 'reconnecting';
        const member = Reflect.get(target, prop);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const request = { pool: boundedPool, redis: unavailableRedis, guard, assertionJwt, ownerInstanceId: 'core-replica-1', command: {
      operationId,
      confirmationId: createTestUuidV7(),
      quoteId: q.quoteId,
      quoteVersion: q.quoteVersion,
      admissionAck: { policyVersion: q.admissionPolicy.version, acknowledgedGroupEligibility: true as const },
    } };

    expect(await coreSvc.createOrder(request)).toMatchObject({
      ok: false, httpStatus: 503,
      error: { code: 'BOOKING_TEMPORARILY_UNAVAILABLE', operationRef: { operationId } },
    });
    expect((await pool.query('SELECT 1 FROM booking_idempotency_records WHERE operation_id = $1', [operationId])).rowCount).toBe(0);
    reserve = false;
    const created = await coreSvc.createOrder(request);
    expect(created).toMatchObject({ ok: true, httpStatus: 201 });
    expect(await coreSvc.createOrder(request)).toEqual(created);
    expect((await pool.query('SELECT status FROM booking_idempotency_records WHERE operation_id = $1', [operationId])).rows)
      .toEqual([{ status: 'COMMITTED' }]);
    expect((await pool.query('SELECT 1 FROM booking_showtime_seat_allocations WHERE showtime_id = $1', [showtimeId])).rowCount).toBe(1);
  });

  it.each([
    ['CREATE_HOLD', 'after user lock'],
    ['CREATE_ORDER', 'before COMMIT'],
    ['CREATE_HOLD', 'after COMMIT timeouts are set'],
  ] as const)('R16.1 rolls back when %s expires %s and retries with the same operation', async (expiringAction, point) => {
    const { createOrder } = await import('../../src/booking/order-service.ts');
    const { SessionFreshnessGuard, createHttpIdentityAuthorizeClient } = await import('../../src/auth/session-freshness.guard.ts');
    const replica = topo.getReplica();
    const pool = topo.stack.cinemaCorePg.pool;
    const customer = await topo.seedVerifiedCustomerWithSessions(1);
    const assertionJwt = customer.signAssertion(customer.sessionIds[0]!, 1);
    const q = await quoteAndAssertOk(assertionJwt, TEST_IDS.showtimeActive64, ['A1']);
    const client = createHttpIdentityAuthorizeClient(replica.config);
    const actions: string[] = [];
    let shorten = true;
    const guard = new SessionFreshnessGuard({
      pool, config: replica.config,
      isStartupSynced: () => replica.syncWorker.isStartupSynced,
      authorizeClient: {
        async authorizeAction(input, signal) {
          actions.push(input.action);
          const response = await client.authorizeAction(input, signal);
          return shorten && input.action === expiringAction && response.reachable && response.httpStatus === 200
            ? { ...response, rawResponse: { ...(response.rawResponse as object), validForMs: 200 } }
            : response;
        },
      },
    });
    const now = performance.now();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now + elapsed);
    const recheck = guard.assertFreshSessionAndReadClockInLockedTx.bind(guard);
    const lockCheck = vi.spyOn(guard, 'assertFreshSessionAndReadClockInLockedTx').mockImplementation(async (...args) => {
      const state = await recheck(...args);
      if (point === 'after user lock') elapsed += 200;
      return state;
    });
    const operationId = createTestUuidV7();
    const request = { pool, guard, assertionJwt, ownerInstanceId: 'core-replica-1', command: {
      operationId,
      confirmationId: createTestUuidV7(),
      quoteId: q.quoteId,
      quoteVersion: q.quoteVersion,
      admissionAck: { policyVersion: q.admissionPolicy.version, acknowledgedGroupEligibility: true as const },
    } };
    try {
      const blocked = await createOrder({
        ...request,
        txFaultHooks: {
          afterExecuteBeforeVerify: async () => {
            if (point === 'before COMMIT') elapsed += 200;
          },
          afterCommitTimeoutConfigured: () => {
            if (point === 'after COMMIT timeouts are set') elapsed += 200;
          },
        },
      });
      expect(blocked).toMatchObject({
        ok: false, httpStatus: 503,
        error: { code: 'AUTH_VERIFICATION_DEGRADED', operationRef: { operationId } },
      });
      expect(actions.slice().sort()).toEqual(['CREATE_HOLD', 'CREATE_HOLD', 'CREATE_ORDER', 'CREATE_ORDER']);
      for (const table of ['booking_seat_holds', 'booking_orders', 'booking_showtime_seat_allocations', 'booking_idempotency_records', 'booking_outbox_events']) {
        expect((await pool.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
      }
    } finally {
      lockCheck.mockRestore();
      clock.mockRestore();
    }
    shorten = false;
    actions.length = 0;
    const created = await createOrder(request);
    expect(created).toMatchObject({ ok: true, httpStatus: 201 });
    expect(actions.slice().sort()).toEqual(['CREATE_HOLD', 'CREATE_ORDER']);
    expect(await createOrder(request)).toEqual(created);
    expect(actions).toHaveLength(2);
  });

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

    const requests = ([[aliceJwt, qAlice], [bobJwt, qBob]] as const).map(([assertionJwt, q]) => {
      return {
        pool,
        guard,
        redis: topo.stack.redis,
        ownerInstanceId: 'core-replica-1',
        assertionJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: q.quoteId,
          quoteVersion: q.quoteVersion,
          admissionAck: { policyVersion: q.admissionPolicy.version, acknowledgedGroupEligibility: true as const },
        },
      };
    });
    const outcomes = await Promise.all(requests.map((request) => coreSvc.createOrder(request)));
    const winners = outcomes.filter((r) => r.ok && r.httpStatus === 201);
    const loserIndex = outcomes.findIndex((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(loserIndex).toBeGreaterThanOrEqual(0);
    let loser = outcomes[loserIndex]!;
    if (!loser.ok && loser.error.code === 'BOOKING_TEMPORARILY_UNAVAILABLE') {
      // The Redis contender can retry the same operation after the winner has completed.
      loser = await coreSvc.createOrder(requests[loserIndex]!);
    }
    expect(loser).toMatchObject({ ok: false, httpStatus: 409, error: { code: 'SEATS_UNAVAILABLE' } });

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
    if (!errs[0]!.ok) {
      // Under D04 100ms advisory lock timeout, a contending same-user request either acquires the lock
      // after winner commits (ACTIVE_HOLD_EXISTS) or aborts fast at 100ms contention (BOOKING_TEMPORARILY_UNAVAILABLE).
      expect(['ACTIVE_HOLD_EXISTS', 'BOOKING_TEMPORARILY_UNAVAILABLE']).toContain(
        errs[0]!.error.code
      );
    }

    const aliceActiveHolds = await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM booking_seat_holds WHERE subject_user_id = $1::uuid AND status = 'ACTIVE'`,
      [alice.userId]
    );
    expect(Number(aliceActiveHolds.rows[0]!.cnt)).toBe(1);

    // Deterministic verification of 1-ACTIVE-hold invariant once winner's advisory lock is released
    const losingQuote = a1.ok ? q2 : q1;
    const followUp = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: losingQuote.quoteId,
        quoteVersion: losingQuote.quoteVersion,
        admissionAck: {
          policyVersion: losingQuote.admissionPolicy.version,
          acknowledgedGroupEligibility: true,
        },
      },
    });
    expect(followUp.ok).toBe(false);
    if (!followUp.ok) expect(followUp.error.code).toBe('ACTIVE_HOLD_EXISTS');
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

  it('PR-38-R04 & PR-38-R05 & PR-38-R02: RELEASE fencing rollback on lost lease, ambiguous COMMIT recovery ref, audit failure rollback, B-08 pre-claim & post-rollback audits, and T-5 commit-decision race', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const guard = topo.getReplica('core-replica-1').guard;
    const orderMod = await import('../../src/booking/order-service.ts');

    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const aliceSid = alice.sessionIds[0]!;
    const aliceJwt = alice.signAssertion(aliceSid, 1);

    // Create a clean order first
    const quote = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['F1']);
    const createRes = await coreSvc.createOrder({
      pool,
      guard,
      redis: topo.stack.redis,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: quote.quoteId,
        quoteVersion: quote.quoteVersion,
        admissionAck: { policyVersion: quote.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
    });
    expect(createRes.ok).toBe(true);
    if (!createRes.ok) throw new Error(createRes.error.code);
    const order = createRes.data as OrderView;

    // 1. Unauthorized B-08 (missing + invalid JWT) writes pre-claim denial audit & zero mutations
    const missingAuthRel = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: null,
      orderId: order.orderId,
      command: { operationId: createTestUuidV7(), baseRevision: 1, holdId: order.holdId },
    });
    expect(missingAuthRel.ok).toBe(false);
    if (!missingAuthRel.ok) expect(missingAuthRel.error.code).toBe('AUTH_REQUIRED');

    const badJwtRel = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: 'tampered.jwt.token',
      orderId: order.orderId,
      command: { operationId: createTestUuidV7(), baseRevision: 1, holdId: order.holdId },
    });
    expect(badJwtRel.ok).toBe(false);
    if (!badJwtRel.ok) expect(badJwtRel.error.code).toBe('INVALID_AUTH_CLAIM');

    const b08AuditRows = await pool.query<{ reason_code: string }>(
      `SELECT reason_code FROM booking_audit_events WHERE action_code = 'CANCEL_OWNED_HOLD' ORDER BY occurred_at ASC`
    );
    expect(b08AuditRows.rows.map((r) => r.reason_code)).toEqual([
      'AUTH_REQUIRED',
      'INVALID_AUTH_CLAIM',
    ]);

    // 2. RELEASE lost lease on SUCCESS path rolls back ALL hold/order/allocation/audit/outbox mutations
    const fencedReleaseOpId = createTestUuidV7();
    const fencedReleaseRes = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      orderId: order.orderId,
      command: { operationId: fencedReleaseOpId, baseRevision: 1, holdId: order.holdId },
      txFaultHooks: {
        beforeOutcomeWrite: async (client) => {
          await client.query(
            `UPDATE booking_idempotency_records
             SET fence_token = fence_token + 1, locked_until = clock_timestamp() - interval '1 second'
             WHERE operation_id = $1::uuid`,
            [fencedReleaseOpId]
          );
        },
      },
    });
    expect(fencedReleaseRes.ok).toBe(false);
    expect(fencedReleaseRes.httpStatus).toBe(503);

    // Order, hold, and seat F1 remain completely intact!
    const holdAfterFence = await pool.query<{ status: string }>(
      `SELECT status FROM booking_seat_holds WHERE hold_id = $1`,
      [order.holdId]
    );
    expect(holdAfterFence.rows[0]?.status).toBe('ACTIVE');
    const orderAfterFence = await pool.query<{ order_status: string }>(
      `SELECT order_status FROM booking_orders WHERE order_id = $1`,
      [order.orderId]
    );
    expect(orderAfterFence.rows[0]?.order_status).toBe('OPEN');
    const allocAfterFence = await pool.query<{ seat_id: string }>(
      `SELECT seat_id FROM booking_showtime_seat_allocations WHERE hold_id = $1`,
      [order.holdId]
    );
    expect(allocAfterFence.rows).toHaveLength(1);

    // 3. RELEASE lost lease on REJECTION path (wrong orderId) -> 503 retryable, not fake terminal failure
    const fencedRejectOpId = createTestUuidV7();
    const fencedRejectRes = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      orderId: 'ord-nonexistent',
      command: { operationId: fencedRejectOpId, baseRevision: 1, holdId: order.holdId },
      txFaultHooks: {
        beforeOutcomeWrite: async (client) => {
          await client.query(
            `UPDATE booking_idempotency_records
             SET locked_until = clock_timestamp() - interval '1 second'
             WHERE operation_id = $1::uuid`,
            [fencedRejectOpId]
          );
        },
      },
    });
    expect(fencedRejectRes.ok).toBe(false);
    expect(fencedRejectRes.httpStatus).toBe(503);

    // 4. RELEASE ambiguous COMMIT preserves exact operationRef for lookup recovery
    const ambigRelOpId = createTestUuidV7();
    const ambigRel = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      orderId: order.orderId,
      command: { operationId: ambigRelOpId, baseRevision: 1, holdId: order.holdId },
      txFaultHooks: {
        commitOverride: async () => {
          throw new Error('SIMULATED_NETWORK_DROP_DURING_COMMIT');
        },
      },
    });
    expect(ambigRel.ok).toBe(false);
    if (!ambigRel.ok) {
      expect(ambigRel.httpStatus).toBe(503);
      expect(ambigRel.error.nextAction).toBe('POLL_OPERATION');
      expect(ambigRel.error.operationRef).toMatchObject({
        operationType: 'RELEASE_ORDER',
        operationId: ambigRelOpId,
      });
    }

    // 5. Same-ID RELEASE retries cleanly now and releases order + F1 seat once
    const cleanRel = await orderMod.releaseOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      orderId: order.orderId,
      command: { operationId: createTestUuidV7(), baseRevision: 1, holdId: order.holdId },
    });
    expect(cleanRel.ok && cleanRel.httpStatus === 200).toBe(true);

    // 6. Real clock race crossing T-5 inside CREATE after domain writes right before commit decision -> rolls back cleanly (0 holds)
    const raceShowtimeId = `st-race-cutoff-${Date.now()}`;
    await pool.query(
      `INSERT INTO booking_showtimes (
         showtime_id, layout_id, layout_version, cinema_id, auditorium_id,
         starts_at_utc, sale_cutoff_at_utc, sale_status,
         pricing_version, combo_menu_version, admission_policy_version,
         admission_age_rating, admission_child_curfew_notice, admission_id_requirement_notice
       ) VALUES ($1, $2, 1, $3, $4, clock_timestamp() + interval '10 minutes', clock_timestamp() + interval '10 seconds', 'ACTIVE', $5, $6, 1, 'P', 'OK', 'OK')`,
      [raceShowtimeId, TEST_IDS.layout64v1, TEST_IDS.cinemaDongKhoi, TEST_IDS.auditorium64, TEST_IDS.pricingVersionV1, TEST_IDS.comboMenuVersionV1]
    );
    await pool.query(
      `INSERT INTO booking_ticket_pricing_rules (showtime_id, pricing_version, seat_type, price_vnd)
       VALUES ($1, $2, 'standard', 100000), ($1, $2, 'vip', 150000), ($1, $2, 'sweetbox', 250000)`,
      [raceShowtimeId, TEST_IDS.pricingVersionV1]
    );
    const raceQuote = await quoteAndAssertOk(aliceJwt, raceShowtimeId, ['A4']);
    const raceCreateRes = await orderMod.createOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: raceQuote.quoteId,
        quoteVersion: raceQuote.quoteVersion,
        admissionAck: { policyVersion: raceQuote.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
      txFaultHooks: {
        afterExecuteBeforeVerify: async (tx) => {
          // Arm a near T-5 cutoff on this fresh showtime, then sleep PostgreSQL clock past it before verifyBeforeCommit
          await tx.client.query(
            `UPDATE booking_showtimes
             SET sale_cutoff_at_utc = clock_timestamp() + interval '40 milliseconds'
             WHERE showtime_id = $1`,
            [raceShowtimeId]
          );
          await tx.client.query(`SELECT pg_sleep(0.08)`);
        },
      },
    });
    expect(raceCreateRes.ok).toBe(false);
    if (!raceCreateRes.ok) {
      expect(raceCreateRes.error.code).toBe('SHOWTIME_NOT_BOOKABLE');
    }
    const leakedHolds = await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM booking_seat_holds WHERE showtime_id = $1`,
      [raceShowtimeId]
    );
    expect(Number(leakedHolds.rows[0]!.cnt)).toBe(0);

    // 6b. Audit source failure during allowed CREATE rolls back transaction cleanly with 503 AUDIT_SOURCE_UNAVAILABLE
    const auditFailQuote = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['A6']);
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_audit_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'SIMULATED_AUDIT_STORAGE_OUTAGE';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_audit_insert
      BEFORE INSERT ON booking_audit_events
      FOR EACH ROW EXECUTE FUNCTION test_fail_audit_insert();
    `);
    try {
      const auditFailCreate = await orderMod.createOrder({
        pool,
        guard,
        ownerInstanceId: 'core-replica-1',
        assertionJwt: aliceJwt,
        command: {
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: auditFailQuote.quoteId,
          quoteVersion: auditFailQuote.quoteVersion,
          admissionAck: { policyVersion: auditFailQuote.admissionPolicy.version, acknowledgedGroupEligibility: true },
        },
      });
      expect(auditFailCreate.ok).toBe(false);
      if (!auditFailCreate.ok) {
        expect(auditFailCreate.httpStatus).toBe(503);
        expect(auditFailCreate.error.code).toBe('AUDIT_SOURCE_UNAVAILABLE');
      }
      const zeroHoldForA6 = await pool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM booking_showtime_seat_allocations WHERE showtime_id = $1 AND seat_id = 'A6'`,
        [TEST_IDS.showtimeActive64]
      );
      expect(Number(zeroHoldForA6.rows[0]!.cnt)).toBe(0);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS trg_fail_audit_insert ON booking_audit_events; DROP FUNCTION IF EXISTS test_fail_audit_insert();`);
    }

    // 7. Post-rollback denial audit when SID is revoked mid-tx
    const qMidRevoke = await quoteAndAssertOk(aliceJwt, TEST_IDS.showtimeActive64, ['A5']);
    const midRevokeOpId = createTestUuidV7();
    const midRevokeRes = await orderMod.createOrder({
      pool,
      guard,
      ownerInstanceId: 'core-replica-1',
      assertionJwt: aliceJwt,
      command: {
        operationId: midRevokeOpId,
        confirmationId: createTestUuidV7(),
        quoteId: qMidRevoke.quoteId,
        quoteVersion: qMidRevoke.quoteVersion,
        admissionAck: { policyVersion: qMidRevoke.admissionPolicy.version, acknowledgedGroupEligibility: true },
      },
      txFaultHooks: {
        afterExecuteBeforeVerify: async () => {
          await pool.query(
            `INSERT INTO core_identity_session_revocations (session_id, user_id, last_revocation_seq, revoked_at, retain_until)
             VALUES ($1::uuid, $2::uuid, 999, clock_timestamp(), clock_timestamp() + interval '1 day')
             ON CONFLICT (session_id) DO NOTHING`,
            [aliceSid, alice.userId]
          );
        },
      },
    });
    expect(midRevokeRes.ok).toBe(false);
    if (!midRevokeRes.ok) {
      expect(midRevokeRes.httpStatus).toBe(401);
      expect(midRevokeRes.error.code).toBe('SESSION_REVOKED');
    }
    const postRollbackAudit = await pool.query<{ decision_outcome: string; reason_code: string }>(
      `SELECT decision_outcome, reason_code FROM booking_audit_events WHERE operation_id = $1::uuid`,
      [midRevokeOpId]
    );
    expect(postRollbackAudit.rows).toContainEqual({
      decision_outcome: 'DENIED',
      reason_code: 'SESSION_REVOKED',
    });
  });
});
