import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import {
  loadBookingAuditPort,
  type AuditForwarderSink,
  type BookingAuditPort,
} from '../fixtures/booking-ports.ts';
import {
  createTestUuidV7,
  seedIsolatedBookingDatabase,
  startIsolatedCorePgAndRedis,
  TEST_IDS,
  type EphemeralCoreTestStores,
} from '../fixtures/booking.ts';

describe('T007 — Core Mandatory Audit (NFR-SEC-02 5 Groups, Pre-Claim Denial, Fail-Closed & Forward Retry)', () => {
  let stores: EphemeralCoreTestStores;
  let auditPort: BookingAuditPort;

  beforeAll(async () => {
    stores = await startIsolatedCorePgAndRedis('core_audit_test');
    await runCinemaCoreMigrations(stores.databaseUrl);
    await seedIsolatedBookingDatabase(stores.pool);
    auditPort = await loadBookingAuditPort();
  }, 60_000);

  beforeEach(async () => {
    await stores.pool.query(
      `TRUNCATE TABLE booking_audit_events, booking_idempotency_records, booking_seat_holds, booking_orders RESTART IDENTITY CASCADE`
    );
  });

  afterAll(async () => {
    await stores?.cleanup();
  }, 30_000);

  it('persists pre-claim auth denial audit with 5 NFR-SEC-02 groups and 0 booking mutations', async () => {
    const eventId = createTestUuidV7();
    const res = await auditPort.recordPreClaimDenialAudit(stores.pool, {
      eventId,
      serviceName: 'cinema-core',
      environment: 'test',
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: 'UNAUTHENTICATED',
      actionCode: 'CREATE_ORDER',
      targetRef: 'showtime:st-test-64-active',
      decisionOutcome: 'DENIED',
      reasonCode: 'INVALID_AUTH_CLAIM',
      requestRef: 'req-preclaim-1',
      operationId: null,
    });
    expect(res.persisted).toBe(true);

    const auditRows = await stores.pool.query<{
      event_id: string;
      is_authenticated: boolean;
      decision_outcome: string;
      reason_code: string;
      service_name: string;
    }>(`SELECT event_id, is_authenticated, decision_outcome, reason_code, service_name FROM booking_audit_events`);
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]).toMatchObject({
      event_id: eventId,
      is_authenticated: false,
      decision_outcome: 'DENIED',
      reason_code: 'INVALID_AUTH_CLAIM',
      service_name: 'cinema-core',
    });

    const businessCounts = await stores.pool.query<{ total: string }>(
      `SELECT (
         (SELECT count(*) FROM booking_idempotency_records) +
         (SELECT count(*) FROM booking_seat_holds) +
         (SELECT count(*) FROM booking_orders)
       )::text AS total`
    );
    expect(businessCounts.rows[0]?.total).toBe('0');
  });

  it('forwards durable audit after destination failure preserving eventId/retainUntil and incrementing attempts', async () => {
    const eventId = createTestUuidV7();
    const client = await stores.pool.connect();
    try {
      await client.query('BEGIN');
      await auditPort.recordSensitiveMutationAuditTx(client, {
        eventId,
        serviceName: 'cinema-core',
        environment: 'test',
        subjectUserId: TEST_IDS.subjectAlice,
        isAuthenticated: true,
        entitlementScope: 'VERIFIED_CUSTOMER',
        actionCode: 'CREATE_ORDER',
        targetRef: 'order:ord-1',
        decisionOutcome: 'ALLOWED',
        reasonCode: 'ORDER_CREATED',
        requestRef: 'req-1',
        operationId: createTestUuidV7(),
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const failingSink: AuditForwarderSink = {
      async send() {
        throw new Error('AUDIT_SINK_UNREACHABLE');
      },
    };
    const firstAttempt = await auditPort.forwardPendingAuditEvents(stores.pool, failingSink);
    expect(firstAttempt.forwardedCount).toBe(0);
    expect(firstAttempt.retryCount).toBe(1);

    const delivered: Array<{ eventId: string; attemptNumber: number; retainUntil: Date }> = [];
    const healthySink: AuditForwarderSink = {
      async send(events) {
        delivered.push(...events.map((e) => ({
          eventId: e.eventId,
          attemptNumber: e.attemptNumber,
          retainUntil: e.retainUntil,
        })));
      },
    };
    const secondAttempt = await auditPort.forwardPendingAuditEvents(stores.pool, healthySink);
    expect(secondAttempt.forwardedCount).toBe(1);
    expect(delivered[0]?.eventId).toBe(eventId);
    expect(delivered[0]?.attemptNumber).toBe(2);
  });

  it('PR-38-R05: emits real filtered gap signal without raw credentials/voucher/PII on audit source outage', async () => {
    const auditMod = await import('../../src/booking/audit.ts');
    auditMod.clearAuditGapSignalsForTest();

    const capturedSignals: Array<import('../../src/booking/audit.ts').AuditGapSignal> = [];
    const unsubscribe = auditMod.registerAuditGapSignalListener((sig) => {
      capturedSignals.push(sig);
    });

    const brokenPool = {
      async connect() {
        throw new Error('SIMULATED_AUDIT_DB_OUTAGE');
      },
    } as unknown as import('pg').Pool;

    try {
      const eventId = createTestUuidV7();
      const opId = createTestUuidV7();
      const res = await auditMod.recordPreClaimDenialAudit(brokenPool, {
        eventId,
        serviceName: 'cinema-core',
        environment: 'test',
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: 'UNAUTHENTICATED',
        actionCode: 'CANCEL_OWNED_HOLD',
        targetRef: 'order:ord-1 voucherCode=SECRET_VOUCHER_2026',
        decisionOutcome: 'DENIED',
        reasonCode: 'INVALID_AUTH_CLAIM',
        requestRef: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig email=alice@cinora.vn',
        operationId: opId,
      });

      expect(res.persisted).toBe(false);
      expect(res.gapSignalEmitted).toBe(true);
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]).toMatchObject({
        actionCode: 'CANCEL_OWNED_HOLD',
        decisionOutcome: 'DENIED',
        reasonCode: 'INVALID_AUTH_CLAIM',
        operationId: opId,
        errorCode: 'AUDIT_SOURCE_UNAVAILABLE',
      });

      const serialized = JSON.stringify(capturedSignals[0]);
      expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(serialized).not.toContain('SECRET_VOUCHER_2026');
      expect(serialized).not.toContain('alice@cinora.vn');
      expect(serialized).toContain('[REDACTED]');
    } finally {
      unsubscribe();
      auditMod.clearAuditGapSignalsForTest();
    }
  });
});
