import type pg from 'pg';
import type Redis from 'ioredis';
import type {
  ActiveHoldLookupResponse,
  BookingOperationType,
  BookingSnapshot,
  CreateOrderCommand,
  CreateQuoteRequest,
  OperationView,
  OrderView,
  QuoteView,
  ReleaseOrderCommand,
  ReleaseOrderResponse,
  ReviseQuoteRequest,
} from '@platform/contracts';
import type { CinemaCoreConfig } from '../../src/config/env.ts';
import type { IdentityRevocationConsumer } from '../../src/auth/identity-revocation.consumer.ts';
import type { RevocationSyncWorker } from '../../src/auth/revocation-sync-worker.ts';
import type { SessionFreshnessGuard } from '../../src/auth/session-freshness.guard.ts';

/**
 * Dynamic contract ports used by T007 TDD tests so the test suite compiles cleanly
 * before T017/T018 implementations exist and automatically exercises real implementations once landed.
 */

export interface OperationClaimInput {
  subjectUserId: string;
  operationType: BookingOperationType;
  operationId: string;
  confirmationId?: string | null;
  quoteId?: string;
  quoteVersion?: number;
  canonicalDigest?: string;
  requestHash: string;
  ownerInstanceId: string;
  dbNow?: Date;
}

export type OperationClaimResult =
  | {
      kind: 'CLAIMED';
      fenceToken: number;
      attemptCount: number;
      lockedUntil: Date;
    }
  | {
      kind: 'TAKEOVER';
      fenceToken: number;
      attemptCount: number;
      lockedUntil: Date;
    }
  | {
      kind: 'EXISTING_TERMINAL';
      operation: OperationView;
    }
  | {
      kind: 'EXISTING_PROCESSING';
      operation: OperationView;
    }
  | {
      kind: 'REJECTED';
      httpStatus: 400 | 409 | 410;
      errorCode: string;
      operationRef?: { operationType: BookingOperationType; operationId: string };
    };

export interface OperationStorePort {
  claimOperation(tx: pg.PoolClient, input: OperationClaimInput): Promise<OperationClaimResult>;
  commitOperationOutcome(
    tx: pg.PoolClient,
    input: {
      subjectUserId: string;
      operationType: BookingOperationType;
      operationId: string;
      fenceToken: number;
      httpStatus: number;
      orderId: string;
      holdId: string;
      orderRevision: number;
      outcomeJson: unknown;
    }
  ): Promise<boolean>;
  failOperationOutcome(
    tx: pg.PoolClient,
    input: {
      subjectUserId: string;
      operationType: BookingOperationType;
      operationId: string;
      fenceToken: number;
      httpStatus: number;
      errorCode: string;
      outcomeJson: unknown;
    }
  ): Promise<boolean>;
  lookupOperation(
    pool: pg.Pool,
    input: { subjectUserId: string; operationType: BookingOperationType; operationId: string }
  ): Promise<OperationView | null>;
  cleanupExpiredTerminalOperations(pool: pg.Pool): Promise<{ deletedCount: number }>;
}

export interface AuditWriteInput {
  eventId: string;
  serviceName: string;
  environment: string;
  subjectUserId: string | null;
  isAuthenticated: boolean;
  entitlementScope: string | null;
  actionCode: string;
  targetRef: string | null;
  decisionOutcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  reasonCode: string;
  requestRef: string | null;
  operationId: string | null;
}

export interface AuditForwarderSink {
  send(events: ReadonlyArray<AuditWriteInput & { attemptNumber: number; retainUntil: Date }>): Promise<void>;
}

export interface BookingAuditPort {
  recordPreClaimDenialAudit(
    pool: pg.Pool,
    input: AuditWriteInput
  ): Promise<{ persisted: boolean; gapSignalEmitted: boolean }>;
  recordSensitiveMutationAuditTx(tx: pg.PoolClient, input: AuditWriteInput): Promise<void>;
  forwardPendingAuditEvents(
    pool: pg.Pool,
    sink: AuditForwarderSink
  ): Promise<{ forwardedCount: number; retryCount: number }>;
}

export interface ObservabilityCallerContext {
  authenticated: boolean;
  actorId: string | null;
  role: string;
  grantedScopes: ReadonlyArray<'AUDIT_READ' | 'AUDIT_EXPORT' | 'DIAGNOSTICS_READ' | 'DIAGNOSTICS_EXPORT'>;
}

export interface ObservabilityAccessPort {
  readAuditEvents(
    pool: pg.Pool,
    caller: ObservabilityCallerContext
  ): Promise<{ httpStatus: 200 | 401 | 403 | 503; events: unknown[] }>;
  exportAuditEvents(
    pool: pg.Pool,
    caller: ObservabilityCallerContext
  ): Promise<{ httpStatus: 200 | 401 | 403 | 503; events: unknown[]; exportAuditEventId?: string }>;
  readDiagnostics(
    pool: pg.Pool,
    caller: ObservabilityCallerContext
  ): Promise<{ httpStatus: 200 | 401 | 403 | 503; entries: unknown[]; maxRetentionDays: number }>;
}

export class PendingTaskImplementationError extends Error {
  readonly taskRef: string;
  constructor(taskRef: string, capability: string) {
    super(`PENDING_${taskRef}: ${capability} not implemented yet.`);
    this.name = 'PendingTaskImplementationError';
    this.taskRef = taskRef;
  }
}

export async function loadOperationStorePort(): Promise<OperationStorePort> {
  try {
    const modPath = '../../src/booking/operation-store.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<OperationStorePort>;
    if (typeof mod.claimOperation === 'function') {
      return mod as OperationStorePort;
    }
  } catch {
    // Expected prior to T017
  }
  const err = (): never => {
    throw new PendingTaskImplementationError('T017', 'OperationStorePort');
  };
  return {
    claimOperation: err,
    commitOperationOutcome: err,
    failOperationOutcome: err,
    lookupOperation: err,
    cleanupExpiredTerminalOperations: err,
  };
}

export async function loadBookingAuditPort(): Promise<BookingAuditPort> {
  try {
    const modPath = '../../src/booking/audit.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<BookingAuditPort>;
    if (typeof mod.recordPreClaimDenialAudit === 'function') {
      return mod as BookingAuditPort;
    }
  } catch {
    // Expected prior to T018
  }
  const err = (): never => {
    throw new PendingTaskImplementationError('T018', 'BookingAuditPort');
  };
  return {
    recordPreClaimDenialAudit: err,
    recordSensitiveMutationAuditTx: err,
    forwardPendingAuditEvents: err,
  };
}

export interface BookingRaceDriverPort {
  readOrder(input: { assertionJwt: string; orderId: string }): Promise<{ httpStatus: number; code?: string }>;
  lookupOperation(input: {
    assertionJwt: string;
    operationType: BookingOperationType;
    operationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
  createOrder(input: {
    assertionJwt: string;
    showtimeId: string;
    seatIds: string[];
    operationId: string;
    confirmationId: string;
  }): Promise<{ httpStatus: number; code?: string; orderId?: string; holdId?: string }>;
  reviseOrder(input: {
    assertionJwt: string;
    orderId: string;
    baseRevision: number;
    operationId: string;
    confirmationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
  releaseOrder(input: {
    assertionJwt: string;
    orderId: string;
    baseRevision: number;
    holdId: string;
    operationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
}

export async function loadBookingRaceDriverPort(
  topology?: import('./booking-revocation-topology.ts').BookingRevocationTopology
): Promise<BookingRaceDriverPort> {
  if (topology) {
    try {
      const modPath: string = '../../src/booking/booking.controller.ts';
      const mod = (await import(/* @vite-ignore */ modPath)) as Partial<{
        createRaceDriverAdapter: (deps: {
          pool: pg.Pool;
          guard: SessionFreshnessGuard;
          redis?: Redis;
          ownerInstanceId?: string;
        }) => BookingRaceDriverPort;
      }>;
      if (typeof mod.createRaceDriverAdapter === 'function') {
        const replica = topology.getReplica('core-replica-1');
        return mod.createRaceDriverAdapter({
          pool: topology.stack.cinemaCorePg.pool,
          guard: replica.guard,
          redis: topology.stack.redis,
          ownerInstanceId: replica.instanceId,
        });
      }
    } catch {
      // Expected prior to T016/T026/T027/T051
    }
  }
  const err = (): never => {
    throw new PendingTaskImplementationError('T026', 'BookingRaceDriverPort');
  };
  return {
    readOrder: err,
    lookupOperation: err,
    createOrder: err,
    reviseOrder: err,
    releaseOrder: err,
  };
}

export async function loadObservabilityAccessPort(): Promise<ObservabilityAccessPort> {
  try {
    const modPath = '../../src/booking/audit.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<ObservabilityAccessPort>;
    if (typeof mod.readAuditEvents === 'function') {
      return mod as ObservabilityAccessPort;
    }
  } catch {
    // Expected prior to T018
  }
  const err = (): never => {
    throw new PendingTaskImplementationError('T018', 'ObservabilityAccessPort');
  };
  return {
    readAuditEvents: err,
    exportAuditEvents: err,
    readDiagnostics: err,
  };
}

export type CoreBookingResult<T> =
  | {
      ok: true;
      httpStatus: 200 | 201 | 202;
      data: T;
    }
  | {
      ok: false;
      httpStatus: 400 | 401 | 403 | 404 | 409 | 410 | 503;
      error: import('@platform/contracts').BookingApiError;
    };

export interface StartedCoreHttpRuntimePort {
  baseUrl: string;
  pool: pg.Pool;
  pollingRelay?: { start(): void; stop(): Promise<void> } | null;
  kafkaConsumer?: { isRunning: boolean; start(): Promise<void>; stop(): Promise<void> } | null;
  close(): Promise<void>;
}

export interface StartCoreHttpRuntimeOptions {
  config: CinemaCoreConfig;
  pool: pg.Pool;
  redis: Redis;
  guard: SessionFreshnessGuard;
  syncWorker?: RevocationSyncWorker;
  consumer?: IdentityRevocationConsumer;
  outboxRelayMode?: 'DEBEZIUM_KAFKA' | 'ISOLATED_POLLING_RELAY';
  outboxPollIntervalMs?: number;
  outboxKafkaConsumerFactory?: (opts: {
    clientId: string;
    groupId: string;
    brokers: readonly string[];
  }) => {
    connect(): Promise<void>;
    subscribe(params: { topic: string; fromBeginning?: boolean }): Promise<void>;
    run(params: {
      autoCommit?: boolean;
      eachMessage: (payload: {
        topic: string;
        partition: number;
        message: { offset: string; value: Buffer | string | null };
      }) => Promise<void>;
    }): Promise<void>;
    commitOffsets(
      offsets: Array<{ topic: string; partition: number; offset: string }>
    ): Promise<void>;
    disconnect(): Promise<void>;
  };
  bindHost?: string;
  port?: number;
}

export interface CoreHttpRuntimeStarterPort {
  startCinemaCoreHttpRuntime(options: StartCoreHttpRuntimeOptions): Promise<StartedCoreHttpRuntimePort>;
}

export async function loadCoreHttpRuntimePort(): Promise<CoreHttpRuntimeStarterPort> {
  try {
    const modPath: string = '../../src/booking/booking.module.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<CoreHttpRuntimeStarterPort>;
    if (typeof mod.startCinemaCoreHttpRuntime === 'function') {
      return mod as CoreHttpRuntimeStarterPort;
    }
  } catch {
    // Expected prior to T027
  }
  return {
    async startCinemaCoreHttpRuntime(): Promise<never> {
      throw new PendingTaskImplementationError('T027', 'startCinemaCoreHttpRuntime');
    },
  };
}

export interface CoreBookingServicePort {
  getShowtimeSnapshot(pool: pg.Pool, showtimeId: string): Promise<CoreBookingResult<BookingSnapshot>>;
  createQuoteForShowtime(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    assertionJwt: string | null | undefined;
    showtimeId: string;
    request: CreateQuoteRequest;
  }): Promise<CoreBookingResult<QuoteView>>;
  createOrder(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    redis?: Redis;
    ownerInstanceId: string;
    assertionJwt: string | null | undefined;
    command: CreateOrderCommand;
    txFaultHooks?: import('../../src/booking/order-service.ts').BookingWriteFaultHooks;
  }): Promise<CoreBookingResult<OrderView | OperationView>>;
  releaseOrder(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    redis?: Redis;
    ownerInstanceId: string;
    assertionJwt: string | null | undefined;
    orderId: string;
    command: ReleaseOrderCommand;
    txFaultHooks?: import('../../src/booking/order-service.ts').BookingWriteFaultHooks;
  }): Promise<CoreBookingResult<ReleaseOrderResponse | OperationView>>;
  readOrder(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    assertionJwt: string | null | undefined;
    orderId: string;
  }): Promise<CoreBookingResult<OrderView>>;
  lookupActiveHold(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    assertionJwt: string | null | undefined;
  }): Promise<CoreBookingResult<ActiveHoldLookupResponse>>;
  lookupOperationForSubject(params: {
    pool: pg.Pool;
    guard: SessionFreshnessGuard;
    assertionJwt: string | null | undefined;
    operationType: BookingOperationType;
    operationId: string;
  }): Promise<CoreBookingResult<OperationView>>;
  sweepExpiredHoldsAndQuotes(pool: pg.Pool): Promise<{
    expiredHoldsCount: number;
    expiredQuotesCount: number;
    preservedAmbiguousOrders: number;
  }>;
}

export async function loadCoreBookingServicePort(): Promise<CoreBookingServicePort> {
  try {
    const snapPath: string = '../../src/booking/snapshot.ts';
    const quotePath: string = '../../src/booking/quote-service.ts';
    const orderPath: string = '../../src/booking/order-service.ts';
    const expiryPath: string = '../../src/booking/hold-expiry.ts';
    const [snapMod, quoteMod, orderMod, expiryMod] = (await Promise.all([
      import(/* @vite-ignore */ snapPath),
      import(/* @vite-ignore */ quotePath),
      import(/* @vite-ignore */ orderPath),
      import(/* @vite-ignore */ expiryPath),
    ])) as [
      Partial<Pick<CoreBookingServicePort, 'getShowtimeSnapshot'>>,
      Partial<Pick<CoreBookingServicePort, 'createQuoteForShowtime'>>,
      Partial<
        Pick<
          CoreBookingServicePort,
          'createOrder' | 'releaseOrder' | 'readOrder' | 'lookupActiveHold' | 'lookupOperationForSubject'
        >
      >,
      Partial<Pick<CoreBookingServicePort, 'sweepExpiredHoldsAndQuotes'>>,
    ];
    if (
      typeof snapMod.getShowtimeSnapshot === 'function' &&
      typeof quoteMod.createQuoteForShowtime === 'function' &&
      typeof orderMod.createOrder === 'function' &&
      typeof expiryMod.sweepExpiredHoldsAndQuotes === 'function'
    ) {
      return {
        getShowtimeSnapshot: snapMod.getShowtimeSnapshot,
        createQuoteForShowtime: quoteMod.createQuoteForShowtime,
        createOrder: orderMod.createOrder,
        releaseOrder: orderMod.releaseOrder!,
        readOrder: orderMod.readOrder!,
        lookupActiveHold: orderMod.lookupActiveHold!,
        lookupOperationForSubject: orderMod.lookupOperationForSubject!,
        sweepExpiredHoldsAndQuotes: expiryMod.sweepExpiredHoldsAndQuotes,
      };
    }
  } catch {
    // Expected prior to T023-T026
  }
  const err = (taskRef: string, cap: string): (() => never) => {
    return () => {
      throw new PendingTaskImplementationError(taskRef, cap);
    };
  };
  return {
    getShowtimeSnapshot: err('T023', 'getShowtimeSnapshot'),
    createQuoteForShowtime: err('T025', 'createQuoteForShowtime'),
    createOrder: err('T026', 'createOrder'),
    releaseOrder: err('T026', 'releaseOrder'),
    readOrder: err('T026', 'readOrder'),
    lookupActiveHold: err('T026', 'lookupActiveHold'),
    lookupOperationForSubject: err('T026', 'lookupOperationForSubject'),
    sweepExpiredHoldsAndQuotes: err('T026', 'sweepExpiredHoldsAndQuotes'),
  };
}
