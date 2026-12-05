import crypto from 'node:crypto';
import type pg from 'pg';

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
  send(
    events: ReadonlyArray<AuditWriteInput & { attemptNumber: number; retainUntil: Date }>
  ): Promise<void>;
}

export interface ObservabilityCallerContext {
  authenticated: boolean;
  actorId: string | null;
  role: string;
  grantedScopes: ReadonlyArray<
    'AUDIT_READ' | 'AUDIT_EXPORT' | 'DIAGNOSTICS_READ' | 'DIAGNOSTICS_EXPORT'
  >;
}

export const AUDIT_RETENTION_DAYS = 30 as const;
export const DIAGNOSTICS_RETENTION_DAYS = 7 as const;

const FORBIDDEN_TOKEN_PATTERNS = [
  /bearer\s+[a-z0-9._-]+/gi,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\b(?:voucher(?:_?code)?|password|secret|token|jwt|assertion|cookie|authorization)\s*[=:]\s*\S+/gi,
];

function sanitizeSafeRef(raw: string | null): string | null {
  if (!raw) return null;
  let value = raw.slice(0, 256);
  for (const pat of FORBIDDEN_TOKEN_PATTERNS) {
    value = value.replace(pat, '[REDACTED]');
  }
  return value;
}

export interface AuditGapSignal {
  signalId: string;
  occurredAt: string;
  serviceName: string;
  environment: string;
  actionCode: string;
  decisionOutcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  reasonCode: string;
  targetRef: string | null;
  operationId: string | null;
  errorCode: 'AUDIT_SOURCE_UNAVAILABLE';
}

export type AuditGapSignalListener = (signal: AuditGapSignal) => void;

const gapSignalListeners = new Set<AuditGapSignalListener>();
const recentGapSignals: AuditGapSignal[] = [];

export function registerAuditGapSignalListener(listener: AuditGapSignalListener): () => void {
  gapSignalListeners.add(listener);
  return () => {
    gapSignalListeners.delete(listener);
  };
}

export function getRecentAuditGapSignals(): ReadonlyArray<AuditGapSignal> {
  return [...recentGapSignals];
}

export function clearAuditGapSignalsForTest(): void {
  recentGapSignals.length = 0;
}

export class BookingAuditPersistenceError extends Error {
  readonly code = 'AUDIT_SOURCE_UNAVAILABLE' as const;
  readonly httpStatus = 503 as const;

  constructor(message = 'Audit storage unavailable; failing closed.') {
    super(message);
    this.name = 'BookingAuditPersistenceError';
  }
}

function buildFilteredGapSignal(input: AuditWriteInput): AuditGapSignal {
  const safe = validateSafeAuditInput(input);
  return {
    signalId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    serviceName: safe.serviceName,
    environment: safe.environment,
    actionCode: safe.actionCode,
    decisionOutcome: safe.decisionOutcome,
    reasonCode: safe.reasonCode,
    targetRef: safe.targetRef,
    operationId: safe.operationId,
    errorCode: 'AUDIT_SOURCE_UNAVAILABLE',
  };
}

export function emitAuditGapSignal(
  input: AuditWriteInput,
  extraSink?: AuditGapSignalListener
): AuditGapSignal {
  const signal = buildFilteredGapSignal(input);
  recentGapSignals.push(signal);
  if (recentGapSignals.length > 200) {
    recentGapSignals.shift();
  }

  for (const listener of gapSignalListeners) {
    try {
      listener(signal);
    } catch {
      // Do not allow an individual telemetry sink failure to crash caller error path
    }
  }
  if (extraSink) {
    try {
      extraSink(signal);
    } catch {
      // Isolate custom sink errors
    }
  }

  console.warn(
    JSON.stringify({
      event: 'BOOKING_AUDIT_GAP_SIGNAL',
      signal,
    })
  );
  return signal;
}

function validateSafeAuditInput(input: AuditWriteInput): AuditWriteInput {
  return {
    eventId: input.eventId,
    serviceName: input.serviceName.slice(0, 64),
    environment: input.environment.slice(0, 32),
    subjectUserId: input.subjectUserId,
    isAuthenticated: Boolean(input.isAuthenticated),
    entitlementScope: input.entitlementScope ? input.entitlementScope.slice(0, 64) : null,
    actionCode: input.actionCode.slice(0, 64),
    targetRef: sanitizeSafeRef(input.targetRef),
    decisionOutcome: input.decisionOutcome,
    reasonCode: input.reasonCode.slice(0, 64),
    requestRef: sanitizeSafeRef(input.requestRef),
    operationId: input.operationId,
  };
}

async function insertAuditRow(
  executor: Pick<pg.PoolClient, 'query'>,
  rawInput: AuditWriteInput
): Promise<void> {
  const input = validateSafeAuditInput(rawInput);
  await executor.query(
    `WITH ts AS (SELECT clock_timestamp() AS now_ts)
     INSERT INTO booking_audit_events (
       event_id, occurred_at, recorded_at, retain_until,
       service_name, environment, subject_user_id, is_authenticated,
       entitlement_scope, action_code, target_ref,
       decision_outcome, reason_code, request_ref, operation_id,
       attempt_number, delivery_status, delivery_attempts
     )
     SELECT
       $1::uuid, ts.now_ts, ts.now_ts, ts.now_ts + interval '30 days',
       $2, $3, $4::uuid, $5,
       $6, $7, $8,
       $9, $10, $11, $12::uuid,
       1, 'PENDING', 0
     FROM ts`,
    [
      input.eventId,
      input.serviceName,
      input.environment,
      input.subjectUserId,
      input.isAuthenticated,
      input.entitlementScope,
      input.actionCode,
      input.targetRef,
      input.decisionOutcome,
      input.reasonCode,
      input.requestRef,
      input.operationId,
    ]
  );
}

/**
 * Records a pre-claim guard denial inside an independent short transaction so
 * 0 business/idempotency mutations remain while NFR-SEC-02 audit stays durable.
 * If audit storage fails, emits a real filtered gap signal via operational sinks
 * (`emitAuditGapSignal`) and returns `{ persisted: false, gapSignalEmitted: true, gapSignal }`
 * so callers can surface audit degradation while preserving auth error precedence.
 */
export async function recordPreClaimDenialAudit(
  pool: pg.Pool,
  input: AuditWriteInput,
  options?: { onGapSignal?: AuditGapSignalListener }
): Promise<{ persisted: boolean; gapSignalEmitted: boolean; gapSignal: AuditGapSignal | null }> {
  let client: pg.PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await insertAuditRow(client, input);
    await client.query('COMMIT');
    return { persisted: true, gapSignalEmitted: false, gapSignal: null };
  } catch {
    if (client) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    const signal = emitAuditGapSignal(input, options?.onGapSignal);
    return { persisted: false, gapSignalEmitted: true, gapSignal: signal };
  } finally {
    client?.release();
  }
}

/**
 * Records mandatory durable audit inside a sensitive business write transaction (fail-closed AC-25).
 * Throws BookingAuditPersistenceError (and emits filtered gap signal) if source write fails.
 */
export async function recordSensitiveMutationAuditTx(
  tx: pg.PoolClient,
  input: AuditWriteInput
): Promise<void> {
  try {
    await insertAuditRow(tx, input);
  } catch {
    emitAuditGapSignal(input);
    throw new BookingAuditPersistenceError();
  }
}

interface PendingAuditRow {
  event_id: string;
  occurred_at: Date;
  retain_until: Date;
  service_name: string;
  environment: string;
  subject_user_id: string | null;
  is_authenticated: boolean;
  entitlement_scope: string | null;
  action_code: string;
  target_ref: string | null;
  decision_outcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  reason_code: string;
  request_ref: string | null;
  operation_id: string | null;
  delivery_attempts: number;
}

/**
 * Forwards durable pending/retrying Core audit events while preserving original
 * `eventId`, `occurredAt`, and `retainUntil` (max 30 days) and tracking attempt count.
 */
export async function forwardPendingAuditEvents(
  pool: pg.Pool,
  sink: AuditForwarderSink
): Promise<{ forwardedCount: number; retryCount: number }> {
  const pendingRes = await pool.query<PendingAuditRow>(
    `SELECT event_id, occurred_at, retain_until, service_name, environment,
            subject_user_id, is_authenticated, entitlement_scope, action_code,
            target_ref, decision_outcome, reason_code, request_ref, operation_id,
            delivery_attempts
     FROM booking_audit_events
     WHERE delivery_status IN ('PENDING', 'RETRYING')
       AND retain_until > clock_timestamp()
     ORDER BY occurred_at ASC
     LIMIT 100`
  );

  if (pendingRes.rows.length === 0) {
    return { forwardedCount: 0, retryCount: 0 };
  }

  let forwardedCount = 0;
  let retryCount = 0;

  for (const row of pendingRes.rows) {
    const nextAttempt = row.delivery_attempts + 1;
    try {
      await sink.send([
        {
          eventId: row.event_id,
          serviceName: row.service_name,
          environment: row.environment,
          subjectUserId: row.subject_user_id,
          isAuthenticated: row.is_authenticated,
          entitlementScope: row.entitlement_scope,
          actionCode: row.action_code,
          targetRef: row.target_ref,
          decisionOutcome: row.decision_outcome,
          reasonCode: row.reason_code,
          requestRef: row.request_ref,
          operationId: row.operation_id,
          attemptNumber: nextAttempt,
          retainUntil: row.retain_until,
        },
      ]);
      await pool.query(
        `UPDATE booking_audit_events
         SET delivery_status = 'DELIVERED',
             delivery_attempts = $2,
             attempt_number = $2,
             last_delivery_error_code = NULL,
             delivered_at = clock_timestamp()
         WHERE event_id = $1::uuid`,
        [row.event_id, nextAttempt]
      );
      forwardedCount += 1;
    } catch {
      await pool.query(
        `UPDATE booking_audit_events
         SET delivery_status = 'RETRYING',
             delivery_attempts = $2,
             attempt_number = $2,
             last_delivery_error_code = 'AUDIT_SINK_UNAVAILABLE'
         WHERE event_id = $1::uuid`,
        [row.event_id, nextAttempt]
      );
      retryCount += 1;
    }
  }

  return { forwardedCount, retryCount };
}

function hasAnyRoleAllowedForAudit(caller: ObservabilityCallerContext): boolean {
  return caller.role !== 'CUSTOMER' && caller.role !== 'ANONYMOUS';
}

function canReadAudit(caller: ObservabilityCallerContext, requireExport: boolean): boolean {
  if (!hasAnyRoleAllowedForAudit(caller)) return false;
  if (!caller.grantedScopes.includes('AUDIT_READ')) return false;
  return requireExport ? caller.grantedScopes.includes('AUDIT_EXPORT') : true;
}

function canReadDiagnostics(caller: ObservabilityCallerContext): boolean {
  if (!hasAnyRoleAllowedForAudit(caller)) return false;
  return caller.grantedScopes.includes('DIAGNOSTICS_READ');
}

export async function readAuditEvents(
  pool: pg.Pool,
  caller: ObservabilityCallerContext
): Promise<{ httpStatus: 200 | 401 | 403 | 503; events: unknown[] }> {
  if (!caller.authenticated || !caller.actorId) {
    return { httpStatus: 401, events: [] };
  }
  if (!canReadAudit(caller, false)) {
    return { httpStatus: 403, events: [] };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // AUD-02: Durably persist audit read event BEFORE returning data (fail-closed)
    await insertAuditRow(client, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: 'core-audit-access',
      subjectUserId: caller.actorId,
      isAuthenticated: true,
      entitlementScope: caller.role,
      actionCode: 'AUDIT_READ',
      targetRef: 'store:booking_audit_events',
      decisionOutcome: 'ALLOWED',
      reasonCode: 'AUDIT_READ_GRANTED',
      requestRef: null,
      operationId: null,
    });
    const rowsRes = await client.query(
      `SELECT event_id, occurred_at, recorded_at, retain_until,
              service_name, environment, subject_user_id, is_authenticated,
              entitlement_scope, action_code, target_ref,
              decision_outcome, reason_code, request_ref, operation_id,
              attempt_number, delivery_status, delivery_attempts
       FROM booking_audit_events
       WHERE retain_until > clock_timestamp()
       ORDER BY occurred_at DESC
       LIMIT 500`
    );
    await client.query('COMMIT');
    return { httpStatus: 200, events: rowsRes.rows };
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    emitAuditGapSignal({
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: 'core-audit-access',
      subjectUserId: caller.actorId,
      isAuthenticated: true,
      entitlementScope: caller.role,
      actionCode: 'AUDIT_READ',
      targetRef: 'store:booking_audit_events',
      decisionOutcome: 'FAILED',
      reasonCode: 'AUDIT_SOURCE_UNAVAILABLE',
      requestRef: null,
      operationId: null,
    });
    return { httpStatus: 503, events: [] };
  } finally {
    client.release();
  }
}

export async function exportAuditEvents(
  pool: pg.Pool,
  caller: ObservabilityCallerContext
): Promise<{ httpStatus: 200 | 401 | 403 | 503; events: unknown[]; exportAuditEventId?: string }> {
  if (!caller.authenticated || !caller.actorId) {
    return { httpStatus: 401, events: [] };
  }
  if (!canReadAudit(caller, true)) {
    return { httpStatus: 403, events: [] };
  }

  const exportAuditEventId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await insertAuditRow(client, {
      eventId: exportAuditEventId,
      serviceName: 'cinema-core',
      environment: 'core-audit-export',
      subjectUserId: caller.actorId,
      isAuthenticated: true,
      entitlementScope: caller.role,
      actionCode: 'AUDIT_EXPORT',
      targetRef: 'store:booking_audit_events',
      decisionOutcome: 'ALLOWED',
      reasonCode: 'AUDIT_EXPORT_GRANTED',
      requestRef: null,
      operationId: null,
    });
    const rowsRes = await client.query(
      `SELECT event_id, occurred_at, recorded_at, retain_until,
              service_name, environment, subject_user_id, is_authenticated,
              entitlement_scope, action_code, target_ref,
              decision_outcome, reason_code, request_ref, operation_id,
              attempt_number, delivery_status, delivery_attempts
       FROM booking_audit_events
       WHERE retain_until > clock_timestamp()
       ORDER BY occurred_at DESC
       LIMIT 1000`
    );
    await client.query('COMMIT');
    return { httpStatus: 200, events: rowsRes.rows, exportAuditEventId };
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    emitAuditGapSignal({
      eventId: exportAuditEventId,
      serviceName: 'cinema-core',
      environment: 'core-audit-export',
      subjectUserId: caller.actorId,
      isAuthenticated: true,
      entitlementScope: caller.role,
      actionCode: 'AUDIT_EXPORT',
      targetRef: 'store:booking_audit_events',
      decisionOutcome: 'FAILED',
      reasonCode: 'AUDIT_SOURCE_UNAVAILABLE',
      requestRef: null,
      operationId: null,
    });
    return { httpStatus: 503, events: [] };
  } finally {
    client.release();
  }
}

export async function recordDiagnosticEvent(
  pool: pg.Pool,
  input: {
    component: string;
    eventName: string;
    severity: 'INFO' | 'WARN' | 'ERROR';
    correlationRef?: string | null;
    metadata?: Record<string, string | number | boolean | null>;
  }
): Promise<void> {
  await pool.query(
    `WITH ts AS (SELECT clock_timestamp() AS now_ts)
     INSERT INTO booking_diagnostics_events (
       diag_id, occurred_at, retain_until, service_name, environment,
       component, event_name, severity, correlation_ref, metadata_json
     )
     SELECT
       $1::uuid, ts.now_ts, ts.now_ts + interval '7 days', 'cinema-core', 'runtime',
       $2, $3, $4, $5, $6::jsonb
     FROM ts`,
    [
      crypto.randomUUID(),
      input.component.slice(0, 64),
      input.eventName.slice(0, 128),
      input.severity,
      sanitizeSafeRef(input.correlationRef ?? null),
      JSON.stringify(input.metadata ?? {}),
    ]
  );
}

export async function readDiagnostics(
  pool: pg.Pool,
  caller: ObservabilityCallerContext
): Promise<{ httpStatus: 200 | 401 | 403 | 503; entries: unknown[]; maxRetentionDays: number }> {
  if (!caller.authenticated || !caller.actorId) {
    return { httpStatus: 401, entries: [], maxRetentionDays: DIAGNOSTICS_RETENTION_DAYS };
  }
  if (!canReadDiagnostics(caller)) {
    return { httpStatus: 403, entries: [], maxRetentionDays: DIAGNOSTICS_RETENTION_DAYS };
  }
  try {
    const res = await pool.query(
      `SELECT diag_id, occurred_at, retain_until, component, event_name, severity, correlation_ref, metadata_json
       FROM booking_diagnostics_events
       WHERE retain_until > clock_timestamp()
       ORDER BY occurred_at DESC
       LIMIT 500`
    );
    return {
      httpStatus: 200,
      entries: res.rows,
      maxRetentionDays: DIAGNOSTICS_RETENTION_DAYS,
    };
  } catch {
    return { httpStatus: 503, entries: [], maxRetentionDays: DIAGNOSTICS_RETENTION_DAYS };
  }
}
