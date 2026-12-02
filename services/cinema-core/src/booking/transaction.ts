import type pg from 'pg';
import type { InternalCoreSessionAssertionClaims } from '@platform/contracts';
import { acquireUserRevocationAdvisoryLock } from '../auth/advisory-lock.ts';
import type { SessionFreshnessGuard } from '../auth/session-freshness.guard.ts';

export const BOOKING_TX_BUDGET_MS = 500 as const;
export const BOOKING_COMMIT_TAIL_RESERVE_MS = 100 as const;
export const BOOKING_MAX_LOCK_TIMEOUT_MS = 100 as const;
export const BOOKING_MAX_STATEMENT_TIMEOUT_MS = 250 as const;
export const BOOKING_IDLE_IN_TX_TIMEOUT_MS = 100 as const;

export type BookingTxRejectionCode =
  | 'INVALID_AUTH_CLAIM'
  | 'SESSION_REVOKED'
  | 'AUTH_VERIFICATION_DEGRADED'
  | 'BOOKING_TEMPORARILY_UNAVAILABLE';

export class BookingTransactionError extends Error {
  readonly httpStatus: 401 | 503;
  readonly code: BookingTxRejectionCode;
  readonly ambiguousCommit: boolean;

  constructor(options: {
    httpStatus: 401 | 503;
    code: BookingTxRejectionCode;
    message: string;
    ambiguousCommit?: boolean;
  }) {
    super(options.message);
    this.name = 'BookingTransactionError';
    this.httpStatus = options.httpStatus;
    this.code = options.code;
    this.ambiguousCommit = options.ambiguousCommit ?? false;
  }
}

export interface BookingWriteTxBudgetOptions {
  totalBudgetMs?: number;
  commitTailReserveMs?: number;
  maxLockTimeoutMs?: number;
  maxStatementTimeoutMs?: number;
  idleInTxTimeoutMs?: number;
}

export interface BookingWriteTxContext {
  client: pg.PoolClient;
  claims: InternalCoreSessionAssertionClaims;
  dbNowAfterLock: Date;
  remainingWriteBudgetMs: () => number;
  applyStatementTimeout: (overrides?: { lockMs?: number; stmtMs?: number }) => Promise<number>;
}

/**
 * Computes remaining write-phase milliseconds reserving tail budget for COMMIT/ROLLBACK.
 */
export function computeRemainingWriteBudgetMs(
  startedPerfMs: number,
  options: Required<BookingWriteTxBudgetOptions>,
  nowPerfMs: number = performance.now()
): number {
  const writeDeadlinePerfMs = startedPerfMs + Math.max(20, options.totalBudgetMs - options.commitTailReserveMs);
  return Math.floor(writeDeadlinePerfMs - nowPerfMs);
}

/**
 * Executes a Read Committed Cinema Core write transaction obeying D04 lock ordering and timing bounds:
 * - Acquires A-05 per-subject advisory lock (`acquireUserRevocationAdvisoryLock`) first
 * - Bounds `lock_timeout` <= 100ms, `statement_timeout` <= 250ms scaled to remaining budget,
 *   and `idle_in_transaction_session_timeout` <= 100ms
 * - Re-verifies session freshness, epoch, SID, HEALTHY projection, and assertion `exp` against DB clock
 * - Destroys dirty connection socket on ambiguous COMMIT error so caller can reconcile via operation lookup.
 */
export async function runBookingWriteTransaction<T>(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  claims: InternalCoreSessionAssertionClaims;
  budget?: BookingWriteTxBudgetOptions;
  execute: (ctx: BookingWriteTxContext) => Promise<T>;
}): Promise<T> {
  const budgetCfg: Required<BookingWriteTxBudgetOptions> = {
    totalBudgetMs: params.budget?.totalBudgetMs ?? BOOKING_TX_BUDGET_MS,
    commitTailReserveMs: params.budget?.commitTailReserveMs ?? BOOKING_COMMIT_TAIL_RESERVE_MS,
    maxLockTimeoutMs: params.budget?.maxLockTimeoutMs ?? BOOKING_MAX_LOCK_TIMEOUT_MS,
    maxStatementTimeoutMs: params.budget?.maxStatementTimeoutMs ?? BOOKING_MAX_STATEMENT_TIMEOUT_MS,
    idleInTxTimeoutMs: params.budget?.idleInTxTimeoutMs ?? BOOKING_IDLE_IN_TX_TIMEOUT_MS,
  };

  const startedPerfMs = performance.now();
  const client = await params.pool.connect();
  let inTransaction = false;
  let commitDispatched = false;
  let destroyConnection = false;

  const remainingWriteBudgetMs = () => computeRemainingWriteBudgetMs(startedPerfMs, budgetCfg);

  const applyStatementTimeout = async (overrides?: {
    lockMs?: number;
    stmtMs?: number;
  }): Promise<number> => {
    const remaining = remainingWriteBudgetMs();
    if (remaining <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted before executing statement.',
      });
    }
    const lockMs = Math.max(
      1,
      Math.min(overrides?.lockMs ?? budgetCfg.maxLockTimeoutMs, budgetCfg.maxLockTimeoutMs, remaining)
    );
    const stmtMs = Math.max(
      1,
      Math.min(
        overrides?.stmtMs ?? budgetCfg.maxStatementTimeoutMs,
        budgetCfg.maxStatementTimeoutMs,
        remaining
      )
    );
    // Use PostgreSQL integer literal values bounded safely within [1, 250] ms
    await client.query(`SET LOCAL lock_timeout = '${lockMs}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${stmtMs}ms'`);
    return remaining;
  };

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    inTransaction = true;

    const idleMs = Math.max(10, Math.min(budgetCfg.idleInTxTimeoutMs, BOOKING_IDLE_IN_TX_TIMEOUT_MS));
    await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${idleMs}ms'`);

    // 1. Canonical lock order step 1: A-05 user revocation advisory lock under bounded timeouts
    await applyStatementTimeout();
    await acquireUserRevocationAdvisoryLock(client, params.claims.sub);

    // 2. Re-check DB clock + assertion expiry + A-05 session freshness AFTER acquiring subject lock
    await applyStatementTimeout();
    const clockRes = await client.query<{ db_now: Date; db_epoch_sec: string }>(
      `SELECT clock_timestamp() AS db_now, EXTRACT(EPOCH FROM clock_timestamp())::double precision::text AS db_epoch_sec`
    );
    const dbNowAfterLock = clockRes.rows[0]!.db_now;
    const dbEpochSec = Number(clockRes.rows[0]!.db_epoch_sec);
    if (dbEpochSec >= params.claims.exp) {
      throw new BookingTransactionError({
        httpStatus: 401,
        code: 'INVALID_AUTH_CLAIM',
        message: 'Session assertion expired prior to transaction commit.',
      });
    }

    const freshness = await params.guard.assertFreshSessionInCoreWriteTx(client, params.claims);
    if (!freshness.ok) {
      throw new BookingTransactionError({
        httpStatus: freshness.httpStatus,
        code: freshness.code,
        message: `Core session freshness check rejected write: ${freshness.code}`,
      });
    }

    // 3. Execute caller's locked domain writes
    const result = await params.execute({
      client,
      claims: params.claims,
      dbNowAfterLock,
      remainingWriteBudgetMs,
      applyStatementTimeout,
    });

    // 4. Verify total transaction budget before COMMIT
    const totalElapsedMs = performance.now() - startedPerfMs;
    if (totalElapsedMs >= budgetCfg.totalBudgetMs - 10) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exceeded prior to COMMIT.',
      });
    }

    commitDispatched = true;
    await client.query('COMMIT');
    inTransaction = false;
    return result;
  } catch (err) {
    if (commitDispatched) {
      destroyConnection = true;
      if (err instanceof BookingTransactionError) {
        throw err;
      }
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction outcome unknown after COMMIT dispatch; inspect operation lookup.',
        ambiguousCommit: true,
      });
    }

    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyConnection = true;
      }
      inTransaction = false;
    }

    if (err instanceof BookingTransactionError) {
      throw err;
    }
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === '55P03' || pgCode === '57014' || pgCode === '25P03') {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: `Database lock/statement/idle timeout (${pgCode}) aborted booking transaction.`,
      });
    }
    throw err;
  } finally {
    client.release(destroyConnection);
  }
}
