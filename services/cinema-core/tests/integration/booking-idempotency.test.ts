import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCinemaCoreMigrations } from '../../src/infrastructure/migrate.ts';
import {
  loadOperationStorePort,
  type OperationStorePort,
} from '../fixtures/booking-ports.ts';
import {
  createTestUuidV7,
  seedIsolatedBookingDatabase,
  startIsolatedCorePgAndRedis,
  TEST_IDS,
  type EphemeralCoreTestStores,
} from '../fixtures/booking.ts';

describe('T007 — Idempotency Claim, Admission Window (60s/24h), Fencing & Cleanup', () => {
  let stores: EphemeralCoreTestStores;
  let storePort: OperationStorePort;

  beforeAll(async () => {
    stores = await startIsolatedCorePgAndRedis('core_idemp_test');
    await runCinemaCoreMigrations(stores.databaseUrl);
    await seedIsolatedBookingDatabase(stores.pool);
    storePort = await loadOperationStorePort();
  }, 60_000);

  beforeEach(async () => {
    await stores.pool.query(
      `TRUNCATE TABLE booking_confirmation_bindings, booking_idempotency_records RESTART IDENTITY CASCADE`
    );
  });

  afterAll(async () => {
    await stores?.cleanup();
  }, 30_000);

  async function queryDbNowMs(): Promise<number> {
    const res = await stores.pool.query<{ now_ms: string }>(
      `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint::text AS now_ms`
    );
    return Number(res.rows[0]!.now_ms);
  }

  it('enforces exact UUIDv7 admission window: issuedAt <= dbNow + 60s and dbNow < issuedAt + 24h', async () => {
    const dbNowMs = await queryDbNowMs();
    const futureBadOp = createTestUuidV7(dbNowMs + 65_000);
    const futureEdgeOkOp = createTestUuidV7(dbNowMs + 30_000);
    const expiredBadOp = createTestUuidV7(dbNowMs - (24 * 60 * 60 * 1000 + 5_000));

    const client = await stores.pool.connect();
    try {
      const futureRes = await storePort.claimOperation(client, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: futureBadOp,
        requestHash: 'hash-future',
        ownerInstanceId: 'core-1',
      });
      expect(futureRes).toMatchObject({ kind: 'REJECTED', httpStatus: 400 });

      const expiredRes = await storePort.claimOperation(client, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: expiredBadOp,
        requestHash: 'hash-expired',
        ownerInstanceId: 'core-1',
      });
      expect(expiredRes).toMatchObject({
        kind: 'REJECTED',
        httpStatus: 410,
        errorCode: 'OPERATION_WINDOW_ELAPSED',
      });

      const edgeOk = await storePort.claimOperation(client, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: futureEdgeOkOp,
        requestHash: 'hash-edge-ok',
        ownerInstanceId: 'core-1',
      });
      expect(edgeOk).toMatchObject({ kind: 'CLAIMED', fenceToken: 1, attemptCount: 1 });
    } finally {
      client.release();
    }
  });

  it('prevents stale worker takeover commit after lease expiry and increments fenceToken/attemptCount', async () => {
    const dbNowMs = await queryDbNowMs();
    const opId = createTestUuidV7(dbNowMs);

    const c1 = await stores.pool.connect();
    try {
      const first = await storePort.claimOperation(c1, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opId,
        requestHash: 'hash-takeover',
        ownerInstanceId: 'worker-1',
      });
      expect(first).toMatchObject({ kind: 'CLAIMED', fenceToken: 1, attemptCount: 1 });

      // Simulate lease expiry in DB
      await stores.pool.query(
        `UPDATE booking_idempotency_records
         SET locked_until = clock_timestamp() - interval '1 second'
         WHERE subject_user_id = $1 AND operation_id = $2`,
        [TEST_IDS.subjectAlice, opId]
      );

      const takeover = await storePort.claimOperation(c1, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opId,
        requestHash: 'hash-takeover',
        ownerInstanceId: 'worker-2',
      });
      expect(takeover).toMatchObject({ kind: 'TAKEOVER', fenceToken: 2, attemptCount: 2 });

      // Old worker with stale fenceToken = 1 must NOT be allowed to commit outcome
      const staleCommitOk = await storePort.commitOperationOutcome(c1, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opId,
        fenceToken: 1,
        httpStatus: 201,
        orderId: 'ord-stale',
        holdId: 'hold-stale',
        orderRevision: 1,
        outcomeJson: { orderId: 'ord-stale' },
      });
      expect(staleCommitOk).toBe(false);

      const winnerCommitOk = await storePort.commitOperationOutcome(c1, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opId,
        fenceToken: 2,
        httpStatus: 201,
        orderId: 'ord-win',
        holdId: 'hold-win',
        orderRevision: 1,
        outcomeJson: { orderId: 'ord-win' },
      });
      expect(winnerCommitOk).toBe(true);

      const lookedUp = await storePort.lookupOperation(stores.pool, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opId,
      });
      expect(lookedUp).toMatchObject({
        operationId: opId,
        operationType: 'CREATE_ORDER',
        state: 'SUCCEEDED',
        orderId: 'ord-win',
      });
    } finally {
      c1.release();
    }
  });

  it('rejects payload mismatch (409), isolates operationType, and atomically binds confirmationId once', async () => {
    const dbNowMs = await queryDbNowMs();
    const opA = createTestUuidV7(dbNowMs);
    const opB = createTestUuidV7(dbNowMs + 10);
    const confirmId = createTestUuidV7(dbNowMs + 5);

    const c = await stores.pool.connect();
    try {
      await storePort.claimOperation(c, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opA,
        confirmationId: confirmId,
        quoteId: 'quote-1',
        quoteVersion: 1,
        canonicalDigest: 'digest-1',
        requestHash: 'hash-a',
        ownerInstanceId: 'core-1',
      });

      const mismatch = await storePort.claimOperation(c, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opA,
        requestHash: 'hash-different',
        ownerInstanceId: 'core-1',
      });
      expect(mismatch).toMatchObject({
        kind: 'REJECTED',
        httpStatus: 409,
        errorCode: 'OPERATION_MISMATCH',
      });

      const crossTypeLookup = await storePort.lookupOperation(stores.pool, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'RELEASE_ORDER',
        operationId: opA,
      });
      expect(crossTypeLookup).toBeNull();

      const reusedConfirm = await storePort.claimOperation(c, {
        subjectUserId: TEST_IDS.subjectAlice,
        operationType: 'CREATE_ORDER',
        operationId: opB,
        confirmationId: confirmId,
        quoteId: 'quote-1',
        quoteVersion: 1,
        canonicalDigest: 'digest-1',
        requestHash: 'hash-b',
        ownerInstanceId: 'core-1',
      });
      expect(reusedConfirm).toMatchObject({
        kind: 'REJECTED',
        httpStatus: 409,
        errorCode: 'CONFIRMATION_ALREADY_BOUND',
      });
    } finally {
      c.release();
    }
  });

  it('keeps PROCESSING unclear records during cleanup and honors cleanupAfter = max(admissionUntil, terminalAt + 24h)', async () => {
    const dbNowMs = await queryDbNowMs();
    const processingOp = createTestUuidV7(dbNowMs - 48 * 60 * 60 * 1000);
    const earlyTerminalOp = createTestUuidV7(dbNowMs - 25 * 60 * 60 * 1000);

    // Seed old PROCESSING and recently terminal records directly to test cleanup boundaries
    await stores.pool.query(
      `INSERT INTO booking_idempotency_records (
         subject_user_id, operation_type, operation_id, request_hash, status,
         owner_instance_id, locked_until, issued_at, admission_until
       ) VALUES (
         $1, 'CREATE_ORDER', $2, 'h-proc', 'PROCESSING', 'core-1',
         clock_timestamp() - interval '47 hours', clock_timestamp() - interval '48 hours', clock_timestamp() - interval '24 hours'
       )`,
      [TEST_IDS.subjectAlice, processingOp]
    );
    await stores.pool.query(
      `INSERT INTO booking_idempotency_records (
         subject_user_id, operation_type, operation_id, request_hash, status,
         owner_instance_id, locked_until, issued_at, admission_until, terminal_at, cleanup_after, http_status, error_code
       ) VALUES (
         $1, 'CREATE_ORDER', $2, 'h-term', 'FAILED', 'core-1',
         clock_timestamp(), clock_timestamp() - interval '25 hours', clock_timestamp() - interval '1 hour',
         clock_timestamp() - interval '30 minutes', clock_timestamp() + interval '23 hours 30 minutes', 409, 'SEATS_UNAVAILABLE'
       )`,
      [TEST_IDS.subjectAlice, earlyTerminalOp]
    );

    const res = await storePort.cleanupExpiredTerminalOperations(stores.pool);
    expect(res.deletedCount).toBe(0);

    const remaining = await stores.pool.query<{ operation_id: string }>(
      `SELECT operation_id FROM booking_idempotency_records ORDER BY operation_id`
    );
    expect(remaining.rows).toHaveLength(2);
  });
});
