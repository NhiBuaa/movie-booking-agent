import crypto from 'node:crypto';
import type pg from 'pg';
import {
  OPERATION_ADMISSION_WINDOW_HOURS,
  OPERATION_FUTURE_CLOCK_SKEW_SECONDS,
  OPERATION_LEASE_SECONDS,
  UuidV7Schema,
  type BookingErrorCode,
  type BookingOperationState,
  type BookingOperationType,
  type OperationView,
} from '@platform/contracts';

const ADMISSION_WINDOW_MS = OPERATION_ADMISSION_WINDOW_HOURS * 60 * 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = OPERATION_FUTURE_CLOCK_SKEW_SECONDS * 1000;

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

export function extractUuidV7IssuedAtMs(uuidV7: string): number | null {
  if (!UuidV7Schema.safeParse(uuidV7).success) {
    return null;
  }
  const compact = uuidV7.replace(/-/g, '');
  const tsHex = compact.slice(0, 12);
  const ms = Number.parseInt(tsHex, 16);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

export function computeCanonicalBookingRequestHash(payload: unknown): string {
  const canonicalJson = canonicalizeJson(payload);
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`)
    .join(',')}}`;
}

interface IdempotencyRow {
  subject_user_id: string;
  operation_type: BookingOperationType;
  operation_id: string;
  request_hash: string;
  confirmation_id: string | null;
  status: 'PROCESSING' | 'COMMITTED' | 'FAILED';
  owner_instance_id: string;
  fence_token: string | number;
  attempt_count: number;
  locked_until: Date;
  issued_at: Date;
  admission_until: Date;
  terminal_at: Date | null;
  cleanup_after: Date | null;
  http_status: number | null;
  order_id: string | null;
  hold_id: string | null;
  order_revision: number | null;
  error_code: string | null;
  outcome_json: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

function mapDbStatusToPublicState(dbStatus: IdempotencyRow['status']): BookingOperationState {
  if (dbStatus === 'COMMITTED') return 'SUCCEEDED';
  if (dbStatus === 'FAILED') return 'REJECTED';
  return 'PROCESSING';
}

function rowToOperationView(row: IdempotencyRow): OperationView {
  const errorMessage =
    row.outcome_json && typeof row.outcome_json.message === 'string'
      ? row.outcome_json.message
      : null;
  const purchaseGeneration =
    row.outcome_json && typeof row.outcome_json.purchaseGeneration === 'number'
      ? row.outcome_json.purchaseGeneration
      : 1;

  return {
    operationId: row.operation_id,
    operationType: row.operation_type,
    state: mapDbStatusToPublicState(row.status),
    httpStatus: row.http_status ?? (row.status === 'PROCESSING' ? 202 : 200),
    orderId: row.order_id,
    holdId: row.hold_id,
    orderRevision: row.order_revision,
    currentOrderRef:
      row.order_id && row.order_revision
        ? {
            orderId: row.order_id,
            revision: row.order_revision,
            purchaseGeneration,
          }
        : null,
    errorCode: (row.error_code as BookingErrorCode | null) ?? null,
    errorMessage,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Claims, verifies, takes over expired leases, or returns existing outcome for
 * an idempotent booking operation keyed by `(subject, operationType, operationId)`
 * and single-use `(subject, confirmationId)`.
 */
export async function claimOperation(
  tx: pg.PoolClient,
  input: OperationClaimInput
): Promise<OperationClaimResult> {
  const issuedAtMs = extractUuidV7IssuedAtMs(input.operationId);
  if (issuedAtMs === null) {
    return {
      kind: 'REJECTED',
      httpStatus: 400,
      errorCode: 'INVALID_OPERATION_ID',
    };
  }
  if (input.confirmationId && extractUuidV7IssuedAtMs(input.confirmationId) === null) {
    return {
      kind: 'REJECTED',
      httpStatus: 400,
      errorCode: 'INVALID_CONFIRMATION_ID',
    };
  }

  let dbNowMs: number;
  if (input.dbNow) {
    dbNowMs = input.dbNow.getTime();
  } else {
    const nowRes = await tx.query<{ db_now: Date }>(`SELECT clock_timestamp() AS db_now`);
    dbNowMs = nowRes.rows[0]!.db_now.getTime();
  }
  if (issuedAtMs > dbNowMs + FUTURE_CLOCK_SKEW_MS) {
    return {
      kind: 'REJECTED',
      httpStatus: 400,
      errorCode: 'INVALID_OPERATION_ID',
    };
  }

  const selectExisting = async (): Promise<{ row: IdempotencyRow | undefined; dbNowMs: number }> => {
    const existingRes = await tx.query<IdempotencyRow & { db_now: Date }>(
      `SELECT *, clock_timestamp() AS db_now
       FROM booking_idempotency_records
       WHERE subject_user_id = $1::uuid
         AND operation_type = $2
         AND operation_id = $3::uuid
       FOR UPDATE`,
      [input.subjectUserId, input.operationType, input.operationId]
    );
    const first = existingRes.rows[0];
    if (first) {
      return { row: first, dbNowMs: first.db_now.getTime() };
    }
    if (input.dbNow) {
      return { row: undefined, dbNowMs };
    }
    const freshClock = await tx.query<{ db_now: Date }>(`SELECT clock_timestamp() AS db_now`);
    return { row: undefined, dbNowMs: freshClock.rows[0]!.db_now.getTime() };
  };

  const evaluateExisting = async (
    existing: IdempotencyRow,
    currentDbNowMs: number
  ): Promise<OperationClaimResult> => {
    if (existing.request_hash !== input.requestHash) {
      return {
        kind: 'REJECTED',
        httpStatus: 409,
        errorCode: 'OPERATION_MISMATCH',
        operationRef: {
          operationType: existing.operation_type,
          operationId: existing.operation_id,
        },
      };
    }

    if (existing.status === 'COMMITTED' || existing.status === 'FAILED') {
      return {
        kind: 'EXISTING_TERMINAL',
        operation: rowToOperationView(existing),
      };
    }

    // PROCESSING: check if lease expired
    if (currentDbNowMs < existing.locked_until.getTime()) {
      return {
        kind: 'EXISTING_PROCESSING',
        operation: rowToOperationView(existing),
      };
    }

    const takeoverRes = await tx.query<{
      fence_token: string | number;
      attempt_count: number;
      locked_until: Date;
    }>(
      `UPDATE booking_idempotency_records
       SET owner_instance_id = $4,
           fence_token = fence_token + 1,
           attempt_count = attempt_count + 1,
           locked_until = clock_timestamp() + make_interval(secs => $5::integer),
           updated_at = clock_timestamp()
       WHERE subject_user_id = $1::uuid
         AND operation_type = $2
         AND operation_id = $3::uuid
         AND status = 'PROCESSING'
         AND locked_until <= clock_timestamp()
       RETURNING fence_token, attempt_count, locked_until`,
      [
        input.subjectUserId,
        input.operationType,
        input.operationId,
        input.ownerInstanceId,
        OPERATION_LEASE_SECONDS,
      ]
    );

    const taken = takeoverRes.rows[0];
    if (taken) {
      return {
        kind: 'TAKEOVER',
        fenceToken: Number(taken.fence_token),
        attemptCount: taken.attempt_count,
        lockedUntil: taken.locked_until,
      };
    }

    // Lost takeover race cleanly -> inspect updated state
    const { row: refreshed } = await selectExisting();
    if (!refreshed) {
      return {
        kind: 'REJECTED',
        httpStatus: 410,
        errorCode: 'OPERATION_WINDOW_ELAPSED',
      };
    }
    return {
      kind: refreshed.status === 'PROCESSING' ? 'EXISTING_PROCESSING' : 'EXISTING_TERMINAL',
      operation: rowToOperationView(refreshed),
    };
  };

  const initial = await selectExisting();
  if (initial.row) {
    return await evaluateExisting(initial.row, initial.dbNowMs);
  }

  // Record absent: re-check admission window using DB clock before claim
  const admissionUntilMs = issuedAtMs + ADMISSION_WINDOW_MS;
  if (initial.dbNowMs >= admissionUntilMs) {
    return {
      kind: 'REJECTED',
      httpStatus: 410,
      errorCode: 'OPERATION_WINDOW_ELAPSED',
    };
  }
  if (issuedAtMs > initial.dbNowMs + FUTURE_CLOCK_SKEW_MS) {
    return {
      kind: 'REJECTED',
      httpStatus: 400,
      errorCode: 'INVALID_OPERATION_ID',
    };
  }

  // Atomically bind UUIDv7 confirmationId and insert PROCESSING idempotency record in 1 statement when possible
  const issuedAtDate = new Date(issuedAtMs);
  const admissionUntilDate = new Date(admissionUntilMs);
  if (input.confirmationId) {
    const confirmRetainUntil = new Date(admissionUntilMs + 24 * 60 * 60 * 1000);
    const combinedRes = await tx.query<{
      bound_ok: boolean;
      fence_token: string | number | null;
      attempt_count: number | null;
      locked_until: Date | null;
    }>(
      `WITH bind_ins AS (
         INSERT INTO booking_confirmation_bindings (
           subject_user_id, confirmation_id, operation_type, operation_id,
           quote_id, quote_version, canonical_digest, issued_at, retain_until
         ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9)
         ON CONFLICT (subject_user_id, confirmation_id) DO NOTHING
         RETURNING confirmation_id
       ),
       idemp_ins AS (
         INSERT INTO booking_idempotency_records (
           subject_user_id, operation_type, operation_id, request_hash, confirmation_id,
           status, owner_instance_id, fence_token, attempt_count,
           locked_until, issued_at, admission_until
         )
         SELECT
           $1::uuid, $3, $4::uuid, $10, $2::uuid,
           'PROCESSING', $11, 1, 1,
           clock_timestamp() + make_interval(secs => $12::integer), $8, $13
         FROM bind_ins
         ON CONFLICT (subject_user_id, operation_type, operation_id) DO NOTHING
         RETURNING fence_token, attempt_count, locked_until
       )
       SELECT
         EXISTS(SELECT 1 FROM bind_ins) AS bound_ok,
         (SELECT fence_token FROM idemp_ins LIMIT 1) AS fence_token,
         (SELECT attempt_count FROM idemp_ins LIMIT 1) AS attempt_count,
         (SELECT locked_until FROM idemp_ins LIMIT 1) AS locked_until`,
      [
        input.subjectUserId,
        input.confirmationId,
        input.operationType,
        input.operationId,
        input.quoteId ?? 'unbound-quote',
        input.quoteVersion ?? 1,
        input.canonicalDigest ?? input.requestHash,
        issuedAtDate,
        confirmRetainUntil,
        input.requestHash,
        input.ownerInstanceId,
        OPERATION_LEASE_SECONDS,
        admissionUntilDate,
      ]
    );

    const row = combinedRes.rows[0];
    if (row?.fence_token !== null && row?.fence_token !== undefined && row.locked_until) {
      return {
        kind: 'CLAIMED',
        fenceToken: Number(row.fence_token),
        attemptCount: row.attempt_count ?? 1,
        lockedUntil: row.locked_until,
      };
    }

    if (!row?.bound_ok) {
      const boundRow = await tx.query<{
        operation_type: BookingOperationType;
        operation_id: string;
      }>(
        `SELECT operation_type, operation_id
         FROM booking_confirmation_bindings
         WHERE subject_user_id = $1::uuid AND confirmation_id = $2::uuid`,
        [input.subjectUserId, input.confirmationId]
      );
      const existingBind = boundRow.rows[0];
      if (
        existingBind &&
        (existingBind.operation_type !== input.operationType ||
          existingBind.operation_id !== input.operationId)
      ) {
        return {
          kind: 'REJECTED',
          httpStatus: 409,
          errorCode: 'CONFIRMATION_ALREADY_BOUND',
          operationRef: {
            operationType: existingBind.operation_type,
            operationId: existingBind.operation_id,
          },
        };
      }
    }
  }

  const insertRes = await tx.query<{
    fence_token: string | number;
    attempt_count: number;
    locked_until: Date;
  }>(
    `INSERT INTO booking_idempotency_records (
       subject_user_id, operation_type, operation_id, request_hash, confirmation_id,
       status, owner_instance_id, fence_token, attempt_count,
       locked_until, issued_at, admission_until
     ) VALUES (
       $1::uuid, $2, $3::uuid, $4, $5::uuid,
       'PROCESSING', $6, 1, 1,
       clock_timestamp() + make_interval(secs => $7::integer), $8, $9
     )
     ON CONFLICT (subject_user_id, operation_type, operation_id) DO NOTHING
     RETURNING fence_token, attempt_count, locked_until`,
    [
      input.subjectUserId,
      input.operationType,
      input.operationId,
      input.requestHash,
      input.confirmationId ?? null,
      input.ownerInstanceId,
      OPERATION_LEASE_SECONDS,
      issuedAtDate,
      admissionUntilDate,
    ]
  );

  const inserted = insertRes.rows[0];
  if (inserted) {
    return {
      kind: 'CLAIMED',
      fenceToken: Number(inserted.fence_token),
      attemptCount: inserted.attempt_count,
      lockedUntil: inserted.locked_until,
    };
  }

  // Concurrent insert raced us -> lock and evaluate winner
  const raced = await selectExisting();
  if (!raced.row) {
    return {
      kind: 'REJECTED',
      httpStatus: 410,
      errorCode: 'OPERATION_WINDOW_ELAPSED',
    };
  }
  return await evaluateExisting(raced.row, raced.dbNowMs);
}

export async function commitOperationOutcome(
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
): Promise<boolean> {
  const res = await tx.query(
    `UPDATE booking_idempotency_records
     SET status = 'COMMITTED',
         terminal_at = clock_timestamp(),
         cleanup_after = GREATEST(admission_until, clock_timestamp() + interval '24 hours'),
         http_status = $5,
         order_id = $6,
         hold_id = $7,
         order_revision = $8,
         error_code = NULL,
         outcome_json = $9::jsonb,
         updated_at = clock_timestamp()
     WHERE subject_user_id = $1::uuid
       AND operation_type = $2
       AND operation_id = $3::uuid
       AND status = 'PROCESSING'
       AND fence_token = $4::bigint
       AND locked_until > clock_timestamp()`,
    [
      input.subjectUserId,
      input.operationType,
      input.operationId,
      input.fenceToken,
      input.httpStatus,
      input.orderId,
      input.holdId,
      input.orderRevision,
      JSON.stringify(input.outcomeJson ?? {}),
    ]
  );
  return (res.rowCount ?? 0) === 1;
}

export async function failOperationOutcome(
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
): Promise<boolean> {
  const res = await tx.query(
    `UPDATE booking_idempotency_records
     SET status = 'FAILED',
         terminal_at = clock_timestamp(),
         cleanup_after = GREATEST(admission_until, clock_timestamp() + interval '24 hours'),
         http_status = $5,
         error_code = $6,
         outcome_json = $7::jsonb,
         updated_at = clock_timestamp()
     WHERE subject_user_id = $1::uuid
       AND operation_type = $2
       AND operation_id = $3::uuid
       AND status = 'PROCESSING'
       AND fence_token = $4::bigint
       AND locked_until > clock_timestamp()`,
    [
      input.subjectUserId,
      input.operationType,
      input.operationId,
      input.fenceToken,
      input.httpStatus,
      input.errorCode,
      JSON.stringify(input.outcomeJson ?? {}),
    ]
  );
  return (res.rowCount ?? 0) === 1;
}

export async function lookupOperation(
  pool: pg.Pool,
  input: {
    subjectUserId: string;
    operationType: BookingOperationType;
    operationId: string;
  }
): Promise<OperationView | null> {
  const res = await pool.query<IdempotencyRow>(
    `SELECT *
     FROM booking_idempotency_records
     WHERE subject_user_id = $1::uuid
       AND operation_type = $2
       AND operation_id = $3::uuid`,
    [input.subjectUserId, input.operationType, input.operationId]
  );
  const row = res.rows[0];
  return row ? rowToOperationView(row) : null;
}

export async function lookupMatchingOperationOutcome(
  db: pg.Pool,
  input: Pick<OperationClaimInput, 'subjectUserId' | 'operationType' | 'operationId' | 'requestHash'>,
  includeActiveProcessing = false
): Promise<{ operation: OperationView; httpStatus: number; outcomeJson: unknown } | null> {
  const res = await db.query<IdempotencyRow>(
    `SELECT *
     FROM booking_idempotency_records
     WHERE subject_user_id = $1::uuid AND operation_type = $2 AND operation_id = $3::uuid
       AND request_hash = $4
       AND (status IN ('COMMITTED', 'FAILED')
         OR ($5 AND status = 'PROCESSING' AND locked_until > clock_timestamp()))`,
    [input.subjectUserId, input.operationType, input.operationId, input.requestHash, includeActiveProcessing]
  );
  const row = res.rows[0];
  if (!row || (row.status !== 'PROCESSING' && row.http_status === null)) return null;
  return { operation: rowToOperationView(row), httpStatus: row.http_status ?? 202, outcomeJson: row.outcome_json };
}

export async function cleanupExpiredTerminalOperations(
  pool: pg.Pool
): Promise<{ deletedCount: number }> {
  const res = await pool.query(
    `DELETE FROM booking_idempotency_records
     WHERE status IN ('COMMITTED', 'FAILED')
       AND cleanup_after IS NOT NULL
       AND cleanup_after <= clock_timestamp()`
  );
  return { deletedCount: res.rowCount ?? 0 };
}
