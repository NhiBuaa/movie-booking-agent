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

export interface BookingWriteTxBudgetOptions {
  totalBudgetMs?: number;
  commitTailReserveMs?: number;
  maxLockTimeoutMs?: number;
  maxStatementTimeoutMs?: number;
  idleInTxTimeoutMs?: number;
}

export interface BookingWriteTxFaultHooks {
  /** Override BEGIN execution in fault-injection tests. */
  beginOverride?: (client: pg.PoolClient) => Promise<unknown>;
  /** Test hook invoked right after domain execute(), before post-lock freshness & tail gates. */
  afterExecuteBeforeVerify?: (ctx: BookingWriteTxContext) => Promise<void>;
  /** Override COMMIT timeout configuration (`SELECT set_config(...)`) in fault-injection tests. */
  commitConfigOverride?: (client: pg.PoolClient, commitTimeoutMs: number) => Promise<unknown>;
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
  const writeDeadlinePerfMs = startedPerfMs + Math.max(0, options.totalBudgetMs - options.commitTailReserveMs);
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

async function runWithHardDeadline<R>(
  promise: Promise<R>,
  deadlineMs: number,
  onTimeoutMessage: string,
  options?: { ambiguousCommit?: boolean; onTimeout?: () => void }
): Promise<R> {
  // Attach secondary catch so a query rejecting AFTER timeout does not emit UnhandledRejection
  promise.catch(() => undefined);
  const boundedMs = Math.floor(deadlineMs);
  if (boundedMs <= 0) {
    options?.onTimeout?.();
    throw new BookingTransactionError({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message: onTimeoutMessage,
      ambiguousCommit: options?.ambiguousCommit,
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          options?.onTimeout?.();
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

/**
 * Acquires a pooled PG client strictly within `deadlineMs`. If the deadline elapses before
 * `pool.connect()` resolves, any late-arriving client is immediately released back cleanly
 * so exhausted pools never leak connections.
 */
async function acquireClientWithinDeadline(
  pool: pg.Pool,
  deadlineMs: number,
  onTimeoutMessage: string
): Promise<pg.PoolClient> {
  const boundedMs = Math.floor(deadlineMs);
  if (boundedMs <= 0) {
    throw new BookingTransactionError({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message: onTimeoutMessage,
    });
  }

  let abandoned = false;
  const connectPromise = pool.connect();
  connectPromise.then(
    (lateClient) => {
      if (abandoned) {
        try {
          lateClient.release(false);
        } catch {
          // Ignore release errors during pool teardown
        }
      }
    },
    () => undefined
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      connectPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandoned = true;
          reject(
            new BookingTransactionError({
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: onTimeoutMessage,
            })
          );
        }, boundedMs);
      }),
    ]);
  } catch (err) {
    abandoned = true;
    throw err;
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

  const connectBudget = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
  if (connectBudget <= 0) {
    throw new BookingTransactionError({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      message: 'Transaction budget exhausted before acquiring database connection.',
    });
  }

  const client = await acquireClientWithinDeadline(
    params.pool,
    connectBudget,
    'Timed out acquiring database connection within transaction budget.'
  );
  let beginAttempted = false;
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
    const remWrite = remainingWriteBudgetMs();
    const remTotal = remainingTotalBudgetMs();
    const deadlineMs = Math.min(remWrite, remTotal, budgetCfg.maxStatementTimeoutMs);
    if (deadlineMs <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted before applying session timeouts.',
      });
    }
    await runWithHardDeadline(
      client.query(
        `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
        [`${lockMs}ms`, `${stmtMs}ms`]
      ),
      deadlineMs,
      'Timed out applying transaction statement/lock timeout.',
      {
        onTimeout: () => {
          destroyConnection = true;
        },
      }
    );
    lastAppliedLockMs = lockMs;
    lastAppliedStmtMs = stmtMs;
  };

  const applyStatementTimeout = async (overrides?: {
    lockMs?: number;
    stmtMs?: number;
  }): Promise<number> => {
    const remaining = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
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

        let remWrite = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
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
            remWrite = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
          }
        }
        if (!isRollbackToSavepoint && !isReleaseSavepoint && remWrite <= 0) {
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Transaction write budget exhausted before executing domain SQL.',
          });
        }

        const remTotal = remainingTotalBudgetMs();
        if (remTotal <= 0) {
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Total D04 transaction budget exhausted before executing query.',
          });
        }

        const hardQueryDeadlineMs =
          isRollbackToSavepoint || isReleaseSavepoint
            ? Math.min(budgetCfg.commitTailReserveMs, remTotal)
            : isControl
              ? Math.min(budgetCfg.commitTailReserveMs, remWrite, remTotal)
              : Math.min(budgetCfg.maxStatementTimeoutMs, remWrite, remTotal);

        if (hardQueryDeadlineMs <= 0) {
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Remaining D04 transaction budget exhausted before executing query.',
          });
        }

        try {
          const res = await runWithHardDeadline(
            Reflect.apply(target.query as (...qArgs: unknown[]) => Promise<unknown>, target, args),
            hardQueryDeadlineMs,
            'Database query exceeded remaining D04 transaction budget.',
            {
              onTimeout: () => {
                destroyConnection = true;
              },
            }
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
    const remBeforeBegin = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
    if (remBeforeBegin <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted before starting READ COMMITTED transaction.',
      });
    }
    const beginBudget = Math.min(budgetCfg.maxStatementTimeoutMs, remBeforeBegin);
    beginAttempted = true;
    const beginExec = params.faultHooks?.beginOverride
      ? params.faultHooks.beginOverride(client)
      : client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await runWithHardDeadline(
      beginExec,
      beginBudget,
      'Timed out starting READ COMMITTED booking transaction.',
      {
        onTimeout: () => {
          destroyConnection = true;
        },
      }
    );
    inTransaction = true;

    const initRemWrite = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
    if (initRemWrite <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted after starting READ COMMITTED transaction.',
      });
    }
    const idleMs = Math.max(
      1,
      Math.min(budgetCfg.idleInTxTimeoutMs, BOOKING_IDLE_IN_TX_TIMEOUT_MS, initRemWrite)
    );
    const initLockMs = Math.max(1, Math.min(budgetCfg.maxLockTimeoutMs, initRemWrite));
    const initStmtMs = Math.max(1, Math.min(budgetCfg.maxStatementTimeoutMs, initRemWrite));
    const initCfgDeadlineMs = Math.min(budgetCfg.maxStatementTimeoutMs, initRemWrite);
    await runWithHardDeadline(
      client.query(
        `SELECT set_config('idle_in_transaction_session_timeout', $1, true), set_config('lock_timeout', $2, true), set_config('statement_timeout', $3, true)`,
        [`${idleMs}ms`, `${initLockMs}ms`, `${initStmtMs}ms`]
      ),
      initCfgDeadlineMs,
      'Timed out configuring D04 transaction session timeouts.',
      {
        onTimeout: () => {
          destroyConnection = true;
        },
      }
    );
    lastAppliedLockMs = initLockMs;
    lastAppliedStmtMs = initStmtMs;

    // 1. Canonical lock order step 1: A-05 user revocation advisory lock under bounded timeouts
    const remBeforeAdvLock = Math.min(remainingWriteBudgetMs(), remainingTotalBudgetMs());
    if (remBeforeAdvLock <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Transaction budget exhausted before acquiring A-05 user revocation advisory lock.',
      });
    }
    await runWithHardDeadline(
      acquireUserRevocationAdvisoryLock(budgetedClient, params.claims.sub),
      Math.min(budgetCfg.maxLockTimeoutMs, remBeforeAdvLock),
      'Timed out acquiring A-05 user revocation advisory lock.',
      {
        onTimeout: () => {
          destroyConnection = true;
        },
      }
    );

    // 2. Re-check DB clock + assertion expiry + A-05 session freshness AFTER acquiring subject lock
    const dbNowAfterLock = await assertAssertionAndFreshnessInTx({
      client: budgetedClient,
      guard: params.guard,
      claims: params.claims,
    });

    const ctx: BookingWriteTxContext = {
      client: budgetedClient,
      claims: params.claims,
      dbNowAfterLock,
      remainingWriteBudgetMs,
      remainingTotalBudgetMs,
      applyStatementTimeout,
    };

    // 3. Execute caller's locked domain writes
    const result = await params.execute(ctx);

    if (params.faultHooks?.afterExecuteBeforeVerify) {
      await params.faultHooks.afterExecuteBeforeVerify(ctx);
    }

    // 4. Post-domain-write verification BEFORE committing:
    // re-check write budget (100ms tail reserve), assertion expiry, local freshness, and caller decision invariants.
    if (remainingWriteBudgetMs() <= 0 || remainingTotalBudgetMs() <= 0) {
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

    const remainingBeforeTailCfgMs = remainingTotalBudgetMs();
    if (
      remainingWriteBudgetMs() <= 0 ||
      remainingBeforeTailCfgMs < budgetCfg.commitTailReserveMs
    ) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Insufficient remaining transaction budget to preserve COMMIT tail reserve.',
      });
    }

    const commitTimeoutMs = Math.max(
      1,
      Math.min(budgetCfg.commitTailReserveMs, remainingBeforeTailCfgMs)
    );
    const commitCfgExec = params.faultHooks?.commitConfigOverride
      ? params.faultHooks.commitConfigOverride(client, commitTimeoutMs)
      : client.query(
          `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
          [`${commitTimeoutMs}ms`, `${commitTimeoutMs}ms`]
        );
    await runWithHardDeadline(
      commitCfgExec,
      commitTimeoutMs,
      'Timed out configuring COMMIT tail deadline.',
      {
        onTimeout: () => {
          destroyConnection = true;
        },
      }
    );

    const remainingBeforeCommitDispatchMs = remainingTotalBudgetMs();
    if (remainingBeforeCommitDispatchMs <= 0) {
      throw new BookingTransactionError({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: 'Total D04 transaction budget exhausted after COMMIT setup prior to dispatch.',
      });
    }
    const commitDispatchDeadlineMs = Math.min(
      budgetCfg.commitTailReserveMs,
      remainingBeforeCommitDispatchMs
    );

    commitDispatched = true;
    const commitExec = params.faultHooks?.commitOverride
      ? params.faultHooks.commitOverride(client)
      : client.query('COMMIT');
    await runWithHardDeadline(
      commitExec,
      commitDispatchDeadlineMs,
      'COMMIT outcome unknown after tail deadline elapsed; inspect operation lookup.',
      {
        ambiguousCommit: true,
        onTimeout: () => {
          destroyConnection = true;
        },
      }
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

    if (beginAttempted && !inTransaction) {
      // BEGIN timed out or failed before confirmation -> transaction state on socket is unknown
      destroyConnection = true;
    }

    if (inTransaction) {
      const remRollbackMs = remainingTotalBudgetMs();
      if (remRollbackMs <= 0) {
        destroyConnection = true;
      } else {
        const rollbackBudgetMs = Math.min(budgetCfg.commitTailReserveMs, remRollbackMs);
        try {
          const rollbackExec = params.faultHooks?.rollbackOverride
            ? params.faultHooks.rollbackOverride(client)
            : client.query('ROLLBACK');
          await runWithHardDeadline(
            rollbackExec,
            rollbackBudgetMs,
            'ROLLBACK exceeded tail budget; destroying dirty DB socket.',
            {
              onTimeout: () => {
                destroyConnection = true;
              },
            }
          );
        } catch {
          destroyConnection = true;
        }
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
