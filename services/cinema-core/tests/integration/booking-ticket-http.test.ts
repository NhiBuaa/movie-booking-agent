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
});
