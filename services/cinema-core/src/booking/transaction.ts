import type pg from 'pg';
import type { InternalCoreSessionAssertionClaims } from '@platform/contracts';
import { acquireUserRevocationAdvisoryLock } from '../auth/advisory-lock.ts';
import type { CoreLiveDecisionEvidence, SessionFreshnessGuard } from '../auth/session-freshness.guard.ts';

export const BOOKING_TX_BUDGET_MS = 500 as const;
export const BOOKING_COMMIT_TAIL_RESERVE_MS = 100 as const;
export const BOOKING_MAX_LOCK_TIMEOUT_MS = 100 as const;
export const BOOKING_MAX_STATEMENT_TIMEOUT_MS = 250 as const;
export const BOOKING_IDLE_IN_TX_TIMEOUT_MS = 100 as const;

export type BookingTxRejectionCode =
  | 'INVALID_AUTH_CLAIM'
  | 'SESSION_REVOKED'
  | 'AUTH_VERIFICATION_DEGRADED'
  | 'BOOKING_TEMPORARILY_UNAVAILABLE'
  | 'SHOWTIME_NOT_BOOKABLE'
  | 'QUOTE_EXPIRED'
  | 'HOLD_EXPIRED';

export class BookingTransactionError extends Error {
  readonly httpStatus: 401 | 409 | 503;
  readonly code: BookingTxRejectionCode;
  readonly ambiguousCommit: boolean;

  constructor(options: {
    httpStatus: 401 | 409 | 503;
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

export class BookingSeatLeaseExpired extends Error {}

export class BookingLiveEvidenceExpired extends BookingTransactionError {
  constructor() {
    super({
      httpStatus: 503,
      code: 'AUTH_VERIFICATION_DEGRADED',
      message: 'Quyết định cấp quyền đã hết hiệu lực. Hãy thử lại bằng cùng mã thao tác.',
    });
  }
}

export interface BookingWriteTxBudgetOptions {
  totalBudgetMs?: number;
  commitTailReserveMs?: number;
  maxLockTimeoutMs?: number;
  maxStatementTimeoutMs?: number;
  idleInTxTimeoutMs?: number;
}

export interface BookingWriteTxFaultHooks {
  /** Test hook invoked right after domain execute(), before post-lock freshness & tail gates. */
  afterExecuteBeforeVerify?: (ctx: BookingWriteTxContext) => Promise<void>;
  /** Test hook after COMMIT timeouts are set, before the final evidence check. */
  afterCommitTimeoutConfigured?: () => void;
  /** Override COMMIT execution in fault-injection tests. */
  commitOverride?: (client: pg.PoolClient) => Promise<unknown>;
  /** Override ROLLBACK execution in fault-injection tests. */
  rollbackOverride?: (client: pg.PoolClient) => Promise<unknown>;
}

export interface BookingWriteTxContext {
  client: pg.PoolClient;
  claims: InternalCoreSessionAssertionClaims;
  dbNowAfterLock: Date;
  remainingWriteBudgetMs: () => number;
  remainingTotalBudgetMs: () => number;
  recheckLiveEvidence: () => Promise<void>;
  applyStatementTimeout: (overrides?: { lockMs?: number; stmtMs?: number }) => Promise<number>;
}

/**
 * Computes remaining write-phase milliseconds reserving tail budget for COMMIT/ROLLBACK/cancellation.
 */
export function computeRemainingWriteBudgetMs(
  startedPerfMs: number,
  options: Required<BookingWriteTxBudgetOptions>,
  nowPerfMs: number = performance.now()
): number {
  const writeDeadlinePerfMs = startedPerfMs + Math.max(1, options.totalBudgetMs - options.commitTailReserveMs);
  return Math.floor(writeDeadlinePerfMs - nowPerfMs);
}

function isControlOrSavepointSql(sql: string): boolean {
  const trimmed = sql.trimStart().toUpperCase();
  return (
    trimmed.startsWith('ROLLBACK') ||
    trimmed.startsWith('RELEASE') ||
    trimmed.startsWith('SET LOCAL') ||
    trimmed.startsWith('COMMIT') ||
    trimmed.startsWith('BEGIN')
  );
}

function normalizeQuerySqlText(queryTextOrConfig: unknown): string {
  if (typeof queryTextOrConfig === 'string') return queryTextOrConfig;
  if (queryTextOrConfig && typeof queryTextOrConfig === 'object' && 'text' in queryTextOrConfig) {
    return String((queryTextOrConfig as { text?: unknown }).text ?? '');
  }
  return '';
}

export async function runWithHardDeadline<R>(
  promise: Promise<R>,
  deadlineMs: number,
  onTimeoutMessage: string,
  options?: { ambiguousCommit?: boolean }
): Promise<R> {
  // Attach secondary catch so a query rejecting AFTER timeout does not emit UnhandledRejection
  promise.catch(() => undefined);
  const boundedMs = Math.max(1, Math.floor(deadlineMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new BookingTransactionError({
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: onTimeoutMessage,
              ambiguousCommit: options?.ambiguousCommit,
            })
          );
        }, boundedMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function assertAssertionAndFreshnessInTx(params: {
  client: pg.PoolClient;
  guard: SessionFreshnessGuard;
  claims: InternalCoreSessionAssertionClaims;
}): Promise<Date> {
  if (typeof params.guard.assertFreshSessionAndReadClockInLockedTx === 'function') {
    const state = await params.guard.assertFreshSessionAndReadClockInLockedTx(
      params.client,
      params.claims
    );
    if (!state.ok) {
      throw new BookingTransactionError({
        httpStatus: state.httpStatus,
        code: state.code,
        message:
          state.code === 'INVALID_AUTH_CLAIM'
            ? 'Session assertion expired prior to transaction commit.'
            : `Core session freshness check rejected write: ${state.code}`,
      });
    }
    return state.dbNow;
  }

  const clockRes = await params.client.query<{ db_now: Date; db_epoch_sec: string }>(
    `SELECT clock_timestamp() AS db_now, EXTRACT(EPOCH FROM clock_timestamp())::double precision::text AS db_epoch_sec`
  );
  const dbNow = clockRes.rows[0]!.db_now;
  const dbEpochSec = Number(clockRes.rows[0]!.db_epoch_sec);
  if (dbEpochSec >= params.claims.exp) {
    throw new BookingTransactionError({
      httpStatus: 401,
      code: 'INVALID_AUTH_CLAIM',
      message: 'Session assertion expired prior to transaction commit.',
    });
  }

  const freshness = await params.guard.assertFreshSessionInCoreWriteTx(params.client, params.claims);
  if (!freshness.ok) {
    throw new BookingTransactionError({
      httpStatus: freshness.httpStatus,
      code: freshness.code,
      message: `Core session freshness check rejected write: ${freshness.code}`,
    });
  }
  return dbNow;
}

/**
 * Executes a Read Committed Cinema Core write transaction obeying D04 lock ordering and timing bounds:
 * - Total budget 500ms reserving >= 100ms tail for COMMIT/ROLLBACK/cancellation
 * - Acquires A-05 per-subject advisory lock (`acquireUserRevocationAdvisoryLock`) first
 * - Dynamically clamps `lock_timeout` <= 100ms and `statement_timeout` <= 250ms to remaining write budget before every query
 * - Bounds `idle_in_transaction_session_timeout` <= 100ms
 * - Re-verifies session freshness, epoch, SID, HEALTHY projection, and assertion `exp` against DB clock
 *   both after initial lock acquisition and again after domain writes immediately before COMMIT
 * - Destroys dirty connection socket on ambiguous COMMIT or stalled ROLLBACK/socket timeout.
 */
export async function runBookingWriteTransaction<T>(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  claims: InternalCoreSessionAssertionClaims;
  budget?: BookingWriteTxBudgetOptions;
  seatLeaseExpiresAt?: number;
  liveEvidence?: readonly CoreLiveDecisionEvidence[];
  faultHooks?: BookingWriteTxFaultHooks;
  verifyBeforeCommit?: (ctx: BookingWriteTxContext) => Promise<void>;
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
  const remainingWriteBudgetMs = () => computeRemainingWriteBudgetMs(startedPerfMs, budgetCfg);
  const remainingTotalBudgetMs = () =>
    Math.floor(startedPerfMs + budgetCfg.totalBudgetMs - performance.now());

  const seatLeaseRemaining = () => (params.seatLeaseExpiresAt ?? Infinity) - performance.now();
  if (seatLeaseRemaining() <= 0) {
    throw new BookingSeatLeaseExpired('Redis seat lease expired before pool checkout.');
  }
  const connectBudget = Math.min(remainingWriteBudgetMs(), Math.ceil(seatLeaseRemaining()));
  if (connectBudget <= 0) {
    throw new BookingTransactionError({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message: 'Transaction budget exhausted before acquiring database connection.',
    });
  }

  const liveEvidenceExpiresBy = (reserveMs = 0) => {
    const now = performance.now() + reserveMs;
    return params.liveEvidence?.some(({ deadline }) => now >= deadline) ?? false;
  };
  const assertLiveEvidence = (reserveMs = 0) => {
    if (liveEvidenceExpiresBy(reserveMs)) {
      throw new BookingLiveEvidenceExpired();
    }
  };

  const checkout = params.pool.connect();
  let client: pg.PoolClient;
  try {
    client = await runWithHardDeadline(
      checkout,
      connectBudget,
      'Timed out acquiring database connection within transaction budget.'
    );
  } catch (error) {
    // pg may still hand out a connection after the caller's checkout deadline.
    void checkout.then((lateClient) => lateClient.release(), () => undefined);
    if (seatLeaseRemaining() <= 0) {
      throw new BookingSeatLeaseExpired('Redis seat lease expired during pool checkout.');
    }
    throw error;
  }
  let inTransaction = false;
  let commitDispatched = false;
  let destroyConnection = false;
  let savepointDepth = 0;
  let inAbortedSubtx = false;
  let lastAppliedLockMs: number | null = null;
  let lastAppliedStmtMs: number | null = null;

  const onClientError = () => {
    destroyConnection = true;
  };
  client.on('error', onClientError);

  const setLocalTimeoutsRaw = async (lockMs: number, stmtMs: number): Promise<void> => {
    const deadlineMs = Math.max(5, Math.min(remainingTotalBudgetMs(), Math.max(lockMs, stmtMs) + 25));
    await runWithHardDeadline(
      client.query(
        `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
        [`${lockMs}ms`, `${stmtMs}ms`]
      ),
      deadlineMs,
      'Timed out applying transaction statement/lock timeout.'
    );
    lastAppliedLockMs = lockMs;
    lastAppliedStmtMs = stmtMs;
  };

  const applyStatementTimeout = async (overrides?: {
    lockMs?: number;
    stmtMs?: number;
  }): Promise<number> => {
    const remaining = remainingWriteBudgetMs();
    if (remaining <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted reserving COMMIT tail.',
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
    if (overrides || lockMs !== lastAppliedLockMs || stmtMs !== lastAppliedStmtMs) {
      await setLocalTimeoutsRaw(lockMs, stmtMs);
    }
    return remaining;
  };

  // Transparent query proxy ensuring cumulative SQL latency cannot overrun remaining write budget
  const budgetedClient = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== 'query') {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        const sqlText = normalizeQuerySqlText(args[0]);
        const isSavepointCmd = /^\s*SAVEPOINT\b/i.test(sqlText);
        const isRollbackToSavepoint = /^\s*ROLLBACK\s+TO\s+SAVEPOINT\b/i.test(sqlText);
        const isReleaseSavepoint = /^\s*RELEASE\s+SAVEPOINT\b/i.test(sqlText);
        const isControl = isControlOrSavepointSql(sqlText);

        if (isSavepointCmd) savepointDepth += 1;

        let remWrite = remainingWriteBudgetMs();
        if (!isControl && !inAbortedSubtx) {
          if (remWrite <= 0) {
            throw new BookingTransactionError({
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: 'Transaction budget exhausted reserving COMMIT tail.',
            });
          }
          const desiredLockMs = Math.max(1, Math.min(budgetCfg.maxLockTimeoutMs, remWrite));
          const desiredStmtMs = Math.max(1, Math.min(budgetCfg.maxStatementTimeoutMs, remWrite));
          if (desiredLockMs !== lastAppliedLockMs || desiredStmtMs !== lastAppliedStmtMs) {
            await setLocalTimeoutsRaw(desiredLockMs, desiredStmtMs);
            remWrite = remainingWriteBudgetMs();
          }
        }
        if (!isRollbackToSavepoint && !isReleaseSavepoint && remWrite <= 0) {
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Transaction write budget exhausted before executing domain SQL.',
          });
        }

        const hardQueryDeadlineMs = isControl
          ? Math.max(10, Math.min(budgetCfg.commitTailReserveMs, Math.max(10, remainingTotalBudgetMs())))
          : Math.max(10, Math.min(budgetCfg.maxStatementTimeoutMs, remWrite) + 25);

        try {
          const res = await runWithHardDeadline(
            Reflect.apply(target.query as (...qArgs: unknown[]) => Promise<unknown>, target, args),
            hardQueryDeadlineMs,
            'Database query exceeded remaining D04 transaction budget.'
          );
          if (isRollbackToSavepoint) {
            inAbortedSubtx = false;
          }
          if (isReleaseSavepoint && savepointDepth > 0) {
            savepointDepth -= 1;
          }
          return res;
        } catch (qErr) {
          if (savepointDepth > 0 && !isRollbackToSavepoint) {
            inAbortedSubtx = true;
          }
          if (qErr instanceof BookingTransactionError && qErr.code === 'BOOKING_TEMPORARILY_UNAVAILABLE') {
            destroyConnection = true;
          }
          throw qErr;
        }
      };
    },
  }) as pg.PoolClient;

  try {
    if (seatLeaseRemaining() <= 0) {
      throw new BookingSeatLeaseExpired('Redis seat lease expired before BEGIN.');
    }
    const beginBudget = Math.max(10, Math.min(budgetCfg.maxStatementTimeoutMs, remainingWriteBudgetMs()));
    await runWithHardDeadline(
      client.query('BEGIN ISOLATION LEVEL READ COMMITTED'),
      beginBudget,
      'Timed out starting READ COMMITTED booking transaction.'
    );
    inTransaction = true;

    const initRemWrite = remainingWriteBudgetMs();
    if (initRemWrite <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted after starting READ COMMITTED transaction.',
      });
    }
    const idleMs = Math.max(10, Math.min(budgetCfg.idleInTxTimeoutMs, BOOKING_IDLE_IN_TX_TIMEOUT_MS));
    const initLockMs = Math.max(1, Math.min(budgetCfg.maxLockTimeoutMs, initRemWrite));
    const initStmtMs = Math.max(1, Math.min(budgetCfg.maxStatementTimeoutMs, initRemWrite));
    await runWithHardDeadline(
      client.query(
        `SELECT set_config('idle_in_transaction_session_timeout', $1, true), set_config('lock_timeout', $2, true), set_config('statement_timeout', $3, true)`,
        [`${idleMs}ms`, `${initLockMs}ms`, `${initStmtMs}ms`]
      ),
      Math.max(5, Math.min(remainingTotalBudgetMs(), Math.max(initLockMs, initStmtMs) + 25)),
      'Timed out configuring D04 transaction session timeouts.'
    );
    lastAppliedLockMs = initLockMs;
    lastAppliedStmtMs = initStmtMs;

    // 1. Canonical lock order step 1: A-05 user revocation advisory lock under bounded timeouts
    await runWithHardDeadline(
      acquireUserRevocationAdvisoryLock(budgetedClient, params.claims.sub),
      Math.max(10, Math.min(budgetCfg.maxLockTimeoutMs, remainingWriteBudgetMs()) + 25),
      'Timed out acquiring A-05 user revocation advisory lock.'
    );

    // 2. Re-check DB clock + assertion expiry + A-05 session freshness AFTER acquiring subject lock
    const dbNowAfterLock = await assertAssertionAndFreshnessInTx({
      client: budgetedClient,
      guard: params.guard,
      claims: params.claims,
    });

    assertLiveEvidence();

    const ctx: BookingWriteTxContext = {
      client: budgetedClient,
      claims: params.claims,
      dbNowAfterLock,
      remainingWriteBudgetMs,
      remainingTotalBudgetMs,
      recheckLiveEvidence: async () => {
        if (!liveEvidenceExpiresBy()) return;
        // Preserve the assertion/revocation/R9 precedence after a domain lock wait.
        await assertAssertionAndFreshnessInTx({ client: budgetedClient, guard: params.guard, claims: params.claims });
        throw new BookingLiveEvidenceExpired();
      },
      applyStatementTimeout,
    };

    // 3. Execute caller's locked domain writes
    const result = await params.execute(ctx);

    if (params.faultHooks?.afterExecuteBeforeVerify) {
      await params.faultHooks.afterExecuteBeforeVerify(ctx);
    }

    // 4. Post-domain-write verification BEFORE committing:
    // re-check write budget (100ms tail reserve), assertion expiry, local freshness, and caller decision invariants.
    if (remainingWriteBudgetMs() <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exceeded prior to COMMIT tail reserve.',
      });
    }

    if (params.verifyBeforeCommit) {
      await params.verifyBeforeCommit(ctx);
    }

    await assertAssertionAndFreshnessInTx({
      client: budgetedClient,
      guard: params.guard,
      claims: params.claims,
    });

    assertLiveEvidence(budgetCfg.commitTailReserveMs);
    const remainingBeforeCommitMs = remainingTotalBudgetMs();
    if (
      remainingWriteBudgetMs() <= 0 ||
      remainingBeforeCommitMs < budgetCfg.commitTailReserveMs
    ) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Insufficient remaining transaction budget to preserve COMMIT tail reserve.',
      });
    }

    const commitTimeoutMs = Math.max(
      1,
      Math.min(budgetCfg.commitTailReserveMs, remainingBeforeCommitMs)
    );
    await runWithHardDeadline(
      client.query(
        `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
        [`${commitTimeoutMs}ms`, `${commitTimeoutMs}ms`]
      ),
      commitTimeoutMs,
      'Timed out configuring COMMIT tail deadline.'
    );

    params.faultHooks?.afterCommitTimeoutConfigured?.();
    if (liveEvidenceExpiresBy(commitTimeoutMs)) {
      await assertAssertionAndFreshnessInTx({ client: budgetedClient, guard: params.guard, claims: params.claims });
      throw new BookingLiveEvidenceExpired();
    }
    commitDispatched = true;
    const commitExec = params.faultHooks?.commitOverride
      ? params.faultHooks.commitOverride(client)
      : client.query('COMMIT');
    await runWithHardDeadline(
      commitExec,
      commitTimeoutMs + 15,
      'COMMIT outcome unknown after tail deadline elapsed; inspect operation lookup.',
      { ambiguousCommit: true }
    );
    inTransaction = false;
    return result;
  } catch (err) {
    if (commitDispatched) {
      destroyConnection = true;
      if (err instanceof BookingTransactionError) {
        if (err.ambiguousCommit) throw err;
        throw new BookingTransactionError({
          httpStatus: err.httpStatus,
          code: err.code,
          message: err.message,
          ambiguousCommit: true,
        });
      }
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction outcome unknown after COMMIT dispatch; inspect operation lookup.',
        ambiguousCommit: true,
      });
    }

    if (inTransaction) {
      const rollbackBudgetMs = Math.max(
        15,
        Math.min(budgetCfg.commitTailReserveMs, Math.max(15, remainingTotalBudgetMs()))
      );
      try {
        const rollbackExec = params.faultHooks?.rollbackOverride
          ? params.faultHooks.rollbackOverride(client)
          : client.query('ROLLBACK');
        await runWithHardDeadline(
          rollbackExec,
          rollbackBudgetMs,
          'ROLLBACK exceeded tail budget; destroying dirty DB socket.'
        );
      } catch {
        destroyConnection = true;
      }
      inTransaction = false;
    }

    if (err instanceof BookingTransactionError) {
      throw err;
    }
    const pgCode = (err as { code?: string })?.code;
    const errMsg = err instanceof Error ? err.message : '';
    const isConnectionOrTimeout =
      pgCode === '55P03' ||
      pgCode === '57014' ||
      pgCode === '25P03' ||
      pgCode === '57P01' ||
      pgCode === '08006' ||
      pgCode === '08003' ||
      /connection error|connection terminated|not queryable/i.test(errMsg);
    if (isConnectionOrTimeout) {
      destroyConnection = true;
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: `Database connection/timeout (${pgCode ?? 'SOCKET_ERR'}) aborted booking transaction.`,
      });
    }
    throw err;
  } finally {
    if (!destroyConnection) {
      client.off('error', onClientError);
    }
    client.release(destroyConnection);
  }
}
