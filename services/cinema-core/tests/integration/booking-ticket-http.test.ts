import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ActiveHoldLookupResponseSchema,
  BookingApiErrorSchema,
  BookingSnapshotSchema,
  BookingSseEventSchema,
  OperationViewSchema,
  OrderViewSchema,
  QuoteViewSchema,
  ReleaseOrderResponseSchema,
} from '@platform/contracts';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import {
  createTestUuidV7,
  TEST_IDS,
} from '../fixtures/booking.ts';
import {
  loadCoreHttpRuntimePort,
  type StartedCoreHttpRuntimePort,
} from '../fixtures/booking-ports.ts';

describe('T020 [US1] — Core HTTP Contracts, Snapshot, Sweetbox, SSE Invalidation & Ownership Isolation', () => {
  let topo: BookingRevocationTopology;
  let coreHttp: StartedCoreHttpRuntimePort;

  beforeAll(async () => {
    topo = await BookingRevocationTopology.start({ replicaIds: ['core-replica-1'] });
    await topo.emitHeartbeatAndSyncAll();
    const replica = topo.getReplica('core-replica-1');
    const starter = await loadCoreHttpRuntimePort();
    coreHttp = await starter.startCinemaCoreHttpRuntime({
      config: replica.config,
      pool: topo.stack.cinemaCorePg.pool,
      redis: topo.stack.redis,
      guard: replica.guard,
      syncWorker: replica.syncWorker,
      consumer: replica.consumer,
      bindHost: '127.0.0.1',
      port: 0,
    });
  }, 90_000);

  beforeEach(async () => {
    await topo.resetState();
    await topo.emitHeartbeatAndSyncAll();
  });

  afterAll(async () => {
    await coreHttp?.close();
    await topo?.stop();
  }, 30_000);

  it('FR-01/02 & AC-01: returns authoritative BookingSnapshot with Sweetbox pair single price, admission policy, and 0 PII', async () => {
    const res = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/snapshot`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const snapshot = BookingSnapshotSchema.parse(body);

    expect(snapshot.showtimeId).toBe(TEST_IDS.showtimeActive64);
    expect(snapshot.totalSeats).toBe(64);
    expect(snapshot.availableSeats).toBe(63); // B8 is maintenance in LAYOUT_FIXTURE_64
    expect(snapshot.seats.find((s) => s.seatId === 'B8')?.status).toBe('MAINTENANCE');
    expect(snapshot.admissionPolicy.ageRating).toBe('T18');
    expect(snapshot.admissionPolicy.acknowledgmentRequiredText.length).toBeGreaterThan(0);

    // Sweetbox pair H7+H8 shares ONE pricing unit & single displayPriceVnd
    const h7 = snapshot.seats.find((s) => s.seatId === 'H7');
    const h8 = snapshot.seats.find((s) => s.seatId === 'H8');
    expect(h7?.seatType).toBe('sweetbox');
    expect(h8?.seatType).toBe('sweetbox');
    expect(h7?.pairId).toBeTruthy();
    expect(h7?.pairId).toBe(h8?.pairId);
    expect(h7?.pricingUnitId).toBe(h8?.pricingUnitId);

    const sweetUnit = snapshot.seatPricingUnits.find((u) => u.unitId === h7?.pricingUnitId);
    expect(sweetUnit?.kind).toBe('SWEETBOX_PAIR');
    expect(sweetUnit?.seatIds).toEqual(['H7', 'H8']);
    expect(sweetUnit?.displayPriceVnd).toBe('250000');

    // No subjectUserId / orderId leaked on public snapshot
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('subjectUserId');
    expect(serialized).not.toContain('orderId');

    const missing = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/nonexistent-showtime/snapshot`);
    expect(missing.status).toBe(404);
    expect(BookingApiErrorSchema.parse(await missing.json()).code).toBe('SHOWTIME_NOT_FOUND');
  });

  it('AC-03/05/06/15 & FR-03–06/10: quotes without hold, creates 300s order, streams SSE invalidation, isolates Bob, and keeps CREATE operation history after B-08 release', async () => {
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const aliceJwt = alice.signAssertion(alice.sessionIds[0]!, 1);
    const bob = await topo.seedVerifiedCustomerWithSessions(1);
    const bobJwt = bob.signAssertion(bob.sessionIds[0]!, 1);

    // 1. Open SSE stream BEFORE creating order (ADR-0029 minimal invalidation only)
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/events`, {
      signal: sseAbort.signal,
      headers: { Accept: 'text/event-stream' },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const sseReader = sseRes.body!.getReader();
    const receivedEvents: unknown[] = [];
    const pumpSse = (async () => {
      const dec = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            for (const line of frame.split('\n')) {
              if (line.startsWith('data:')) {
                receivedEvents.push(JSON.parse(line.slice(5).trim()));
              }
            }
          }
        }
      } catch {
        // Expected on AbortController abort
      }
    })();

    // 2. Request CREATE quote for Sweetbox pair H7+H8 + A1 (3 physical seats -> 2 lines)
    const quoteRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/quotes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceJwt}`,
      },
      body: JSON.stringify({
        seatIds: ['H7', 'H8', 'A1'],
        combos: [],
      }),
    });
    expect(quoteRes.status).toBe(200);
    const quote = QuoteViewSchema.parse(await quoteRes.json());
    expect(quote.kind).toBe('CREATE');
    expect(quote.status).toBe('ACTIVE');
    expect(quote.lines).toHaveLength(2);
    expect(quote.seatIds).toEqual(['A1', 'H7', 'H8']);
    expect(quote.totalPayableVnd).toBe('350000'); // 100000 + 250000

    // Quote must create ZERO holds and ZERO orders
    const holdCntAfterQuote = await topo.stack.cinemaCorePg.pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM booking_seat_holds`
    );
    expect(Number(holdCntAfterQuote.rows[0]!.cnt)).toBe(0);

    // 3. Create pending order via POST /api/v1/booking/orders
    const createOpId = createTestUuidV7();
    const confirmId = createTestUuidV7();
    const createRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceJwt}`,
      },
      body: JSON.stringify({
        operationId: createOpId,
        confirmationId: confirmId,
        quoteId: quote.quoteId,
        quoteVersion: quote.quoteVersion,
        admissionAck: {
          policyVersion: quote.admissionPolicy.version,
          acknowledgedGroupEligibility: true,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const order = OrderViewSchema.parse(await createRes.json());
    expect(order.orderStatus).toBe('OPEN');
    expect(order.holdStatus).toBe('ACTIVE');
    expect(order.currentRevision).toBe(1);
    expect(order.purchaseGeneration).toBe(1);
    expect(order.totalPayableVnd).toBe('350000');
    expect(order.confirmedAdmissionGroupAck).toBe(true);
    expect(order.lines).toHaveLength(2);

    // Wait briefly for SSE invalidation delivery
    await new Promise((r) => setTimeout(r, 350));
    sseAbort.abort();
    await pumpSse;

    expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
    const firstSse = BookingSseEventSchema.parse(receivedEvents[0]);
    expect(firstSse.showtimeId).toBe(TEST_IDS.showtimeActive64);
    expect(firstSse.eventType).toBe('SHOWTIME_SNAPSHOT_INVALIDATED');

    // Fallback snapshot read shows H7, H8, A1 as HELD (63 - 3 = 60 available)
    const snapHeldRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/snapshot`);
    const snapHeld = BookingSnapshotSchema.parse(await snapHeldRes.json());
    expect(snapHeld.availableSeats).toBe(60);
    expect(snapHeld.seats.find((s) => s.seatId === 'H7')?.status).toBe('HELD');
    expect(snapHeld.seats.find((s) => s.seatId === 'A1')?.status).toBe('HELD');

    // 4. Read order & active hold for Alice vs 404 isolation for Bob
    const readOrderRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}`, {
      headers: { authorization: `Bearer ${aliceJwt}` },
    });
    expect(readOrderRes.status).toBe(200);
    expect(OrderViewSchema.parse(await readOrderRes.json()).orderId).toBe(order.orderId);

    const activeHoldRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/me/active-hold`, {
      headers: { authorization: `Bearer ${aliceJwt}` },
    });
    expect(activeHoldRes.status).toBe(200);
    const activeHold = ActiveHoldLookupResponseSchema.parse(await activeHoldRes.json());
    expect(activeHold.hasActiveHold).toBe(true);
    expect(activeHold.order?.orderId).toBe(order.orderId);

    const bobReadRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}`, {
      headers: { authorization: `Bearer ${bobJwt}` },
    });
    expect(bobReadRes.status).toBe(404);
    expect(BookingApiErrorSchema.parse(await bobReadRes.json()).code).toBe('ORDER_NOT_FOUND');

    const bobOpRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/operations/CREATE_ORDER/${createOpId}`, {
      headers: { authorization: `Bearer ${bobJwt}` },
    });
    expect(bobOpRes.status).toBe(404);

    // 5. Release via B-08 -> historical CREATE operation keeps SUCCEEDED outcome while order shows RELEASED
    const releaseOpId = createTestUuidV7();
    const relRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/release`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceJwt}`,
      },
      body: JSON.stringify({
        operationId: releaseOpId,
        baseRevision: order.currentRevision,
        holdId: order.holdId,
        reason: 'USER_CANCELLED',
      }),
    });
    expect(relRes.status).toBe(200);
    const relBody = ReleaseOrderResponseSchema.parse(await relRes.json());
    expect(relBody.holdStatus).toBe('RELEASED');
    expect(relBody.orderStatus).toBe('RELEASED');

    const opLookupRes = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/operations/CREATE_ORDER/${createOpId}`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(opLookupRes.status).toBe(200);
    const opView = OperationViewSchema.parse(await opLookupRes.json());
    expect(opView.state).toBe('SUCCEEDED');
    expect(opView.httpStatus).toBe(201);
    expect(opView.orderRevision).toBe(1);
    expect(opView.currentOrderRef?.orderId).toBe(order.orderId);

    const afterRelActive = ActiveHoldLookupResponseSchema.parse(
      await (
        await fetch(`${coreHttp.baseUrl}/api/v1/booking/me/active-hold`, {
          headers: { authorization: `Bearer ${aliceJwt}` },
        })
      ).json()
    );
    expect(afterRelActive.hasActiveHold).toBe(false);
  });

  it('PR-38-R01 & PR-38-R02: enforces A-05 purchase-readiness auth/precedence, PENDING_CLOSURE blocking vs B-08 allowance, and T-5 vs T deadlines', async () => {
    const pool = topo.stack.cinemaCorePg.pool;
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const bob = await topo.seedVerifiedCustomerWithSessions(1);
    const aliceSid = alice.sessionIds[0]!;
    const bobSid = bob.sessionIds[0]!;
    const aliceJwt = alice.signAssertion(aliceSid, 1);
    const bobJwt = bob.signAssertion(bobSid, 1);

    // Seed showtime whose T-5 cutoff has ALREADY PASSED while showtime start T is 4 minutes away
    const windowShowtimeId = `st-t5-t-window-${Date.now()}`;
    await pool.query(
      `INSERT INTO booking_showtimes (
         showtime_id, layout_id, layout_version, cinema_id, auditorium_id,
         starts_at_utc, sale_cutoff_at_utc, sale_status,
         pricing_version, combo_menu_version, admission_policy_version,
         admission_age_rating, admission_child_curfew_notice, admission_id_requirement_notice
       ) VALUES (
         $1, $2, 1, $3, $4,
         clock_timestamp() + interval '5 minutes',
         clock_timestamp() + interval '2 minutes',
         'ACTIVE', $5, $6, 1, 'T13', 'Notice', 'ID Notice'
       )`,
      [
        windowShowtimeId,
        TEST_IDS.layout64v1,
        TEST_IDS.cinemaDongKhoi,
        TEST_IDS.auditorium64,
        TEST_IDS.pricingVersionV1,
        TEST_IDS.comboMenuVersionV1,
      ]
    );
    await pool.query(
      `INSERT INTO booking_ticket_pricing_rules (showtime_id, pricing_version, seat_type, price_vnd)
       VALUES ($1, $2, 'standard', 100000)`,
      [windowShowtimeId, TEST_IDS.pricingVersionV1]
    );

    const qRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${windowShowtimeId}/quotes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceJwt}` },
      body: JSON.stringify({ seatIds: ['D1'], combos: [] }),
    });
    expect(qRes.status).toBe(200);
    const q = QuoteViewSchema.parse(await qRes.json());

    const createRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceJwt}` },
      body: JSON.stringify({
        operationId: createTestUuidV7(),
        confirmationId: createTestUuidV7(),
        quoteId: q.quoteId,
        quoteVersion: q.quoteVersion,
        admissionAck: { policyVersion: q.admissionPolicy.version, acknowledgedGroupEligibility: true },
      }),
    });
    expect(createRes.status).toBe(201);
    const order = OrderViewSchema.parse(await createRes.json());
    const originalExpiresMs = Date.parse(order.holdExpiresAt);
    const serverCreatedMs = Date.parse(order.serverTime);
    expect(originalExpiresMs - serverCreatedMs).toBeGreaterThanOrEqual(299_000);
    expect(originalExpiresMs - serverCreatedMs).toBeLessThanOrEqual(301_000);

    // Move T-5 into past while T (starts_at_utc) remains 4 minutes in future
    await pool.query(
      `UPDATE booking_showtimes SET sale_cutoff_at_utc = clock_timestamp() - interval '5 seconds' WHERE showtime_id = $1`,
      [windowShowtimeId]
    );

    // Between [T-5, T): valid customer readiness MUST be ready: true! (New quote/create blocked at T-5)
    const afterT5Quote = await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${windowShowtimeId}/quotes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bobJwt}` },
      body: JSON.stringify({ seatIds: ['D2'], combos: [] }),
    });
    expect(afterT5Quote.status).toBe(409);

    const readinessBetween = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness?expectedRevision=1&expectedPurchaseGeneration=1`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(readinessBetween.status).toBe(200);
    expect(readinessBetween.headers.get('cache-control')).toContain('private');
    expect(readinessBetween.headers.get('cache-control')).toContain('no-store');
    expect(await readinessBetween.json()).toMatchObject({
      ready: true,
      blockingReason: null,
      orderId: order.orderId,
    });

    // Query malformed params -> 400 INVALID_INPUT with private, no-store
    const badQuery = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness?expectedRevision=0`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(badQuery.status).toBe(400);
    expect(badQuery.headers.get('cache-control')).toContain('private');

    // Wrong owner Bob (healthy) -> 404 ORDER_NOT_FOUND
    const wrongOwner = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${bobJwt}` } }
    );
    expect(wrongOwner.status).toBe(404);

    // Invalid assertion -> 401 INVALID_AUTH_CLAIM + audit recorded
    const invalidAuth = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: 'Bearer invalid.jwt.value' } }
    );
    expect(invalidAuth.status).toBe(401);
    expect(BookingApiErrorSchema.parse(await invalidAuth.json()).code).toBe('INVALID_AUTH_CLAIM');

    // Degraded projection even on wrong owner Bob -> 503 AUTH_VERIFICATION_DEGRADED (H4 precedence!)
    await pool.query(
      `UPDATE core_revocation_sync_state SET sync_health = 'DEGRADED_SYNCING' WHERE singleton_id = 1`
    );
    const degradedWrongOwner = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${bobJwt}` } }
    );
    expect(degradedWrongOwner.status).toBe(503);
    await topo.emitHeartbeatAndSyncAll();

    // Revoked SID -> 401 SESSION_REVOKED
    await topo.revokeSessionViaCdc({ userId: bob.userId, sessionId: bobSid });
    const revokedSidRes = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${bobJwt}` } }
    );
    expect(revokedSidRes.status).toBe(401);
    expect(BookingApiErrorSchema.parse(await revokedSidRes.json()).code).toBe('SESSION_REVOKED');

    // Advance showtime past T (starts_at_utc) -> readiness MUST return ready: false SHOWTIME_NOT_BOOKABLE!
    await pool.query(
      `UPDATE booking_showtimes SET starts_at_utc = clock_timestamp() - interval '1 second' WHERE showtime_id = $1`,
      [windowShowtimeId]
    );
    const afterStartRes = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(afterStartRes.status).toBe(200);
    expect(await afterStartRes.json()).toMatchObject({
      ready: false,
      blockingReason: 'SHOWTIME_NOT_BOOKABLE',
    });
    // Restore future T, test SUSPENDED/reopen
    await pool.query(
      `UPDATE booking_showtimes SET starts_at_utc = clock_timestamp() + interval '4 minutes', sale_status = 'SUSPENDED' WHERE showtime_id = $1`,
      [windowShowtimeId]
    );
    const suspRes = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(await suspRes.json()).toMatchObject({ ready: false, blockingReason: 'SHOWTIME_NOT_BOOKABLE' });
    await pool.query(`UPDATE booking_showtimes SET sale_status = 'ACTIVE' WHERE showtime_id = $1`, [windowShowtimeId]);

    // Transition Alice to PENDING_CLOSURE in live Identity DB -> blocked from purchase readiness (403 ACCOUNT_PENDING_CLOSURE)
    // YET Alice can STILL read her existing order (200) and cancel via B-08 (200 RELEASED)!
    await topo.stack.identityPg.pool.query(
      `UPDATE users SET status = 'PENDING_CLOSURE' WHERE id = $1::uuid`,
      [alice.userId]
    );
    const pendingClosureReadiness = await fetch(
      `${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/purchase-readiness`,
      { headers: { authorization: `Bearer ${aliceJwt}` } }
    );
    expect(pendingClosureReadiness.status).toBe(403);
    expect(BookingApiErrorSchema.parse(await pendingClosureReadiness.json()).code).toBe(
      'ACCOUNT_PENDING_CLOSURE'
    );

    const pendingViewRes = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}`, {
      headers: { authorization: `Bearer ${aliceJwt}` },
    });
    expect(pendingViewRes.status).toBe(200);

    const pendingB08Res = await fetch(`${coreHttp.baseUrl}/api/v1/booking/orders/${order.orderId}/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceJwt}` },
      body: JSON.stringify({
        operationId: createTestUuidV7(),
        baseRevision: 1,
        holdId: order.holdId,
        reason: 'USER_CANCELLED',
      }),
    });
    expect(pendingB08Res.status).toBe(200);
  });

  it('PR-38-R06: preserves unpublished outbox on Redis outage, replays across restart & multiple replicas via ADR-0029 bridge + snapshot fallback', async () => {
    await coreHttp.pollingRelay?.stop();
    try {
      const {
        BookingKafkaOutboxBridge,
        BookingSeatEventBus,
        flushOutboxInvalidations,
      } = await import('../../src/booking/seat-events.ts');
      const pool = topo.stack.cinemaCorePg.pool;
      const replica = topo.getReplica('core-replica-1');

      // 1. Start a second independent replica HTTP runtime with Redis Pub/Sub active in DEBEZIUM_KAFKA mode
      const starter = await loadCoreHttpRuntimePort();
      const replica2 = await starter.startCinemaCoreHttpRuntime({
        config: { ...replica.config, nodeEnv: 'development', bookingOutboxRelayMode: 'DEBEZIUM_KAFKA' },
        pool,
        redis: topo.stack.redis,
        guard: replica.guard,
        bindHost: '127.0.0.1',
        port: 0,
      });

      const alice = await topo.seedVerifiedCustomerWithSessions(1);
      const aliceJwt = alice.signAssertion(alice.sessionIds[0]!, 1);

      const sseAbort2 = new AbortController();
      const sseRes2 = await fetch(
        `${replica2.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/events`,
        { signal: sseAbort2.signal, headers: { Accept: 'text/event-stream' } }
      );
      expect(sseRes2.status).toBe(200);
      const reader2 = sseRes2.body!.getReader();
      const replica2Events: unknown[] = [];
      const pump2 = (async () => {
        const dec = new TextDecoder();
        let buf = '';
        try {
          while (true) {
            const { done, value } = await reader2.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const frames = buf.split('\n\n');
            buf = frames.pop() ?? '';
            for (const frame of frames) {
              for (const line of frame.split('\n')) {
                if (line.startsWith('data:')) {
                  replica2Events.push(JSON.parse(line.slice(5).trim()));
                }
              }
            }
          }
        } catch {
          // Expected on abort
        }
      })();

      // Create order D5 in DEBEZIUM_KAFKA mode -> handler must NOT flush or mark published_at directly
      const q = await (
        await fetch(`${replica2.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/quotes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceJwt}` },
          body: JSON.stringify({ seatIds: ['D5'], combos: [] }),
        })
      ).json();
      const qParsed = QuoteViewSchema.parse(q);
      const cRes = await fetch(`${replica2.baseUrl}/api/v1/booking/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceJwt}` },
        body: JSON.stringify({
          operationId: createTestUuidV7(),
          confirmationId: createTestUuidV7(),
          quoteId: qParsed.quoteId,
          quoteVersion: qParsed.quoteVersion,
          admissionAck: { policyVersion: qParsed.admissionPolicy.version, acknowledgedGroupEligibility: true },
        }),
      });
      expect(cRes.status).toBe(201);

      const outboxBefore = await pool.query<{ event_id: string; payload_json: unknown; published_at: Date | null }>(
        `SELECT event_id::text, payload_json, published_at FROM booking_outbox_events WHERE aggregate_id = $1`,
        [TEST_IDS.showtimeActive64]
      );
      const unpubRow = outboxBefore.rows.find((r) => r.published_at === null);
      expect(unpubRow).toBeTruthy();

      const failingRedis = {
        async publish() {
          throw new Error('ECONNREFUSED_REDIS_OUTAGE');
        },
      } as unknown as import('ioredis').Redis;
      const failingBus = new BookingSeatEventBus(failingRedis);
      const failedBridge = new BookingKafkaOutboxBridge(failingBus);

      // Kafka bridge refuses to ack/commit when Redis is down
      await expect(
        failedBridge.handleKafkaMessage({ value: JSON.stringify(unpubRow!.payload_json) })
      ).rejects.toThrow(/OUTBOX_BRIDGE_DELIVERY_FAILED/);

      // Outbox flush under Redis outage leaves published_at IS NULL for durable recovery
      const failedFlush = await flushOutboxInvalidations(pool, failingBus);
      expect(failedFlush.failed).toBeGreaterThanOrEqual(1);
      const stillUnpub = await pool.query<{ published_at: Date | null }>(
        `SELECT published_at FROM booking_outbox_events WHERE event_id = $1::uuid`,
        [unpubRow!.event_id]
      );
      expect(stillUnpub.rows[0]?.published_at).toBeNull();

      // Simulate process restart after commit + Redis recovery: fresh runtime replica with polling relay automatically replays missed outbox & fans out to replica2 SSE!
      const replicaRestarted = await starter.startCinemaCoreHttpRuntime({
        config: { ...replica.config, nodeEnv: 'test' },
        pool,
        redis: topo.stack.redis,
        guard: replica.guard,
        outboxRelayMode: 'ISOLATED_POLLING_RELAY',
        outboxPollIntervalMs: 30,
        bindHost: '127.0.0.1',
        port: 0,
      });
      try {
        await expect
          .poll(async () => {
            const check = await pool.query<{ published_at: Date | null }>(
              `SELECT published_at FROM booking_outbox_events WHERE event_id = $1::uuid`,
              [unpubRow!.event_id]
            );
            return check.rows[0]?.published_at !== null;
          }, { timeout: 3_000 })
          .toBe(true);
      } finally {
        await replicaRestarted.close();
      }

      await new Promise((r) => setTimeout(r, 250));
      sseAbort2.abort();
      await pump2;
      await replica2.close();

      expect(replica2Events.length).toBeGreaterThanOrEqual(1);
      expect(BookingSseEventSchema.parse(replica2Events[0]).showtimeId).toBe(TEST_IDS.showtimeActive64);

      // Authoritative PG snapshot reflects D5 HELD regardless of cache/SSE state
      const snap = BookingSnapshotSchema.parse(
        await (await fetch(`${coreHttp.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/snapshot`)).json()
      );
      expect(snap.seats.find((s) => s.seatId === 'D5')?.status).toBe('HELD');
    } finally {
      coreHttp.pollingRelay?.start();
    }
  });

  it('PR-38-R09 (Negative): fails closed in NODE_ENV=production with CORE_BOOKING_PUBLIC_ENABLED=true and JWKS when runtime only provides HS256 verifier', async () => {
    const replica = topo.getReplica('core-replica-1');
    const starter = await loadCoreHttpRuntimePort();
    const { SessionFreshnessGuard, createHttpIdentityAuthorizeClient } = await import(
      '../../src/auth/session-freshness.guard.ts'
    );

    const jwksProdConfig = {
      ...replica.config,
      nodeEnv: 'production' as const,
      coreBookingPublicEnabled: true,
      coreAssertionVerificationMode: 'JWKS' as const,
      kafkaBrokers: ['127.0.0.1:9092'],
    };

    const guardConfiguredForJwks = new SessionFreshnessGuard({
      pool: topo.stack.cinemaCorePg.pool,
      config: jwksProdConfig,
      authorizeClient: createHttpIdentityAuthorizeClient({
        identityInternalBaseUrl: topo.identityRuntime.baseUrl,
        internalServiceKey: topo.coreServiceKey,
      }),
      isStartupSynced: () => true,
    });

    expect(guardConfiguredForJwks.implementedVerifierMode).toBe('HS256_TEST_ONLY');
    expect(guardConfiguredForJwks.supportsVerificationMode('JWKS')).toBe(false);

    // Even a valid HS256-signed assertion MUST be rejected when configured for JWKS
    const alice = await topo.seedVerifiedCustomerWithSessions(1);
    const hs256Token = alice.signAssertion(alice.sessionIds[0]!, 1);
    expect(guardConfiguredForJwks.verifyAssertionJwt(hs256Token)).toEqual({ valid: false });
    const guardDecision = await guardConfiguredForJwks.authorizeCoreRequest({
      assertionJwt: hs256Token,
      action: 'CREATE_ORDER',
      resourceOwnerUserId: alice.userId,
    });
    expect(guardDecision).toEqual({
      allowed: false,
      httpStatus: 401,
      code: 'INVALID_AUTH_CLAIM',
    });

    // Starting production HTTP runtime with JWKS + public enabled MUST FAIL CLOSED because only HS256 verifier exists
    await expect(
      starter.startCinemaCoreHttpRuntime({
        config: jwksProdConfig,
        pool: topo.stack.cinemaCorePg.pool,
        redis: topo.stack.redis,
        guard: guardConfiguredForJwks,
        bindHost: '127.0.0.1',
        port: 0,
      })
    ).rejects.toThrow(/CLOSED_BY_ADR_0008_GATE/);
  });

  it('PR-38-R06 (Kafka Runtime): wires BookingOutboxKafkaConsumer to BookingKafkaOutboxBridge with manual offset commit & fail-closed Redis gate', async () => {
    await coreHttp.pollingRelay?.stop();
    try {
      const replica = topo.getReplica('core-replica-1');
      const starter = await loadCoreHttpRuntimePort();
      const { BookingSeatEventBus, BookingKafkaOutboxBridge, buildShowtimeOutboxEvent } = await import(
        '../../src/booking/seat-events.ts'
      );

      // Production DEBEZIUM_KAFKA without KAFKA_BROKERS cannot silently start unbacked
      await expect(
        starter.startCinemaCoreHttpRuntime({
          config: {
            ...replica.config,
            nodeEnv: 'production',
            coreBookingPublicEnabled: false,
            bookingOutboxRelayMode: 'DEBEZIUM_KAFKA',
            kafkaBrokers: [],
          },
          pool: topo.stack.cinemaCorePg.pool,
          redis: topo.stack.redis,
          guard: replica.guard,
          bindHost: '127.0.0.1',
          port: 0,
        })
      ).rejects.toThrow(/CLOSED_BY_ADR_0008_GATE|CLOSED_BY_ADR_0029_GATE/);

      let eachMessageHandler:
        | ((payload: {
            topic: string;
            partition: number;
            message: { offset: string; value: Buffer | string | null };
          }) => Promise<void>)
        | null = null;
      const committedOffsets: Array<{ topic: string; partition: number; offset: string }> = [];
      let subscribedTopic: string | null = null;
      let autoCommitFlag: boolean | undefined;
      let disconnected = false;

      const runtimeWithKafka = await starter.startCinemaCoreHttpRuntime({
        config: {
          ...replica.config,
          nodeEnv: 'development',
          bookingOutboxRelayMode: 'DEBEZIUM_KAFKA',
          kafkaBrokers: ['127.0.0.1:9092'],
          bookingOutboxKafkaTopic: 'cinema_core.outbox.SHOWTIME',
        },
        pool: topo.stack.cinemaCorePg.pool,
        redis: topo.stack.redis,
        guard: replica.guard,
        bindHost: '127.0.0.1',
        port: 0,
        outboxKafkaConsumerFactory: () => ({
          async connect() {},
          async subscribe({ topic }) {
            subscribedTopic = topic;
          },
          async run({ autoCommit, eachMessage }) {
            autoCommitFlag = autoCommit;
            eachMessageHandler = eachMessage;
          },
          async commitOffsets(offsets) {
            committedOffsets.push(...offsets);
          },
          async disconnect() {
            disconnected = true;
          },
        }),
      });

      try {
        expect(runtimeWithKafka.kafkaConsumer?.isRunning).toBe(true);
        expect(subscribedTopic).toBe('cinema_core.outbox.SHOWTIME');
        expect(autoCommitFlag).toBe(false);
        expect(eachMessageHandler).toBeTruthy();

        const sseAbort = new AbortController();
        const sseRes = await fetch(
          `${runtimeWithKafka.baseUrl}/api/v1/booking/showtimes/${TEST_IDS.showtimeActive64}/events`,
          { signal: sseAbort.signal, headers: { Accept: 'text/event-stream' } }
        );
        expect(sseRes.status).toBe(200);
        const reader = sseRes.body!.getReader();
        const received: unknown[] = [];
        const pump = (async () => {
          const dec = new TextDecoder();
          let buf = '';
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const frames = buf.split('\n\n');
              buf = frames.pop() ?? '';
              for (const frame of frames) {
                for (const line of frame.split('\n')) {
                  if (line.startsWith('data:')) {
                    received.push(JSON.parse(line.slice(5).trim()));
                  }
                }
              }
            }
          } catch {
            // Expected on abort
          }
        })();

        const event = buildShowtimeOutboxEvent({
          showtimeId: TEST_IDS.showtimeActive64,
          eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED',
          layoutVersionHint: 1,
          pricingVersionHint: TEST_IDS.pricingVersionV1,
          comboMenuVersionHint: TEST_IDS.comboMenuVersionV1,
          reason: 'HOLD_CREATED',
        });

        await eachMessageHandler!({
          topic: 'cinema_core.outbox.SHOWTIME',
          partition: 0,
          message: {
            offset: '41',
            value: Buffer.from(JSON.stringify({ payload: event }), 'utf8'),
          },
        });

        // Offset MUST commit ONLY as offset + 1 after Redis Pub/Sub succeeded
        expect(committedOffsets).toEqual([
          { topic: 'cinema_core.outbox.SHOWTIME', partition: 0, offset: '42' },
        ]);

        await expect
          .poll(() => received.some((e) => (e as { eventId?: string }).eventId === event.eventId), {
            timeout: 2_500,
          })
          .toBe(true);

        sseAbort.abort();
        await pump;

        // Verify failure case: failing Redis NEVER commits Kafka offset
        const { BookingOutboxKafkaConsumer } = await import('../../src/booking/seat-events.ts');
        const outageCommits: Array<{ topic: string; partition: number; offset: string }> = [];
        let outageHandler!: (payload: {
          topic: string;
          partition: number;
          message: { offset: string; value: Buffer | string | null };
        }) => Promise<void>;
        const outageBus = new BookingSeatEventBus({
          async publish() {
            throw new Error('ECONNREFUSED_REDIS');
          },
        } as unknown as import('ioredis').Redis);
        const outageConsumer = new BookingOutboxKafkaConsumer({
          bridge: new BookingKafkaOutboxBridge(outageBus),
          brokers: ['127.0.0.1:9092'],
          consumerFactory: () => ({
            async connect() {},
            async subscribe() {},
            async run({ eachMessage }) {
              outageHandler = eachMessage;
            },
            async commitOffsets(offsets) {
              outageCommits.push(...offsets);
            },
            async disconnect() {},
          }),
        });
        await outageConsumer.start();
        await expect(
          outageHandler({
            topic: 'cinema_core.outbox.SHOWTIME',
            partition: 0,
            message: { offset: '99', value: JSON.stringify({ payload: event }) },
          })
        ).rejects.toThrow(/OUTBOX_BRIDGE_DELIVERY_FAILED/);
        expect(outageCommits).toHaveLength(0);
        await outageConsumer.stop();
      } finally {
        await runtimeWithKafka.close();
        expect(disconnected).toBe(true);
      }
    } finally {
      coreHttp.pollingRelay?.start();
    }
  });
});
