/**
 * B-03 Add Order Combos — Shared Source Lock Protocol & D04 Lock Budget (T007).
 *
 * Implements canonical anchor ordering:
 *   1. SHOWTIME      (showtimeId)
 *   2. COMBO_CATALOG (comboId)
 *   3. CINEMA_COMBO  (cinemaId, comboId)
 *   4. CINEMA_SHIFT  (cinemaId, YYYY-MM-DD)
 *
 * Components inside each kind are compared strictly by UTF-8 byte sequence,
 * deduplicated with strongest lock mode (`EXCLUSIVE` > `SHARED`) BEFORE locking,
 * and mapped injectively via JSON-encoded tuple arrays so distinct logical keys
 * never collide onto the same physical `booking_source_lock_anchors` row.
 */

import type pg from 'pg';

export type SourceAnchorKind = 'SHOWTIME' | 'COMBO_CATALOG' | 'CINEMA_COMBO' | 'CINEMA_SHIFT';
export type SourceLockMode = 'SHARED' | 'EXCLUSIVE';

export const SOURCE_ANCHOR_KIND_RANK: Readonly<Record<SourceAnchorKind, number>> = {
  SHOWTIME: 1,
  COMBO_CATALOG: 2,
  CINEMA_COMBO: 3,
  CINEMA_SHIFT: 4,
} as const;

const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface SourceLockRequest {
  readonly kind: SourceAnchorKind;
  readonly keyTuple: readonly string[];
  readonly mode: SourceLockMode;
}

export interface CanonicalSourceAnchor {
  readonly kind: SourceAnchorKind;
  readonly kindRank: number;
  readonly keyTuple: readonly string[];
  readonly canonicalKey: string;
  readonly mode: SourceLockMode;
}

export interface SourceLockBudget {
  readonly totalBudgetMs: number;
  readonly commitReserveMs: number;
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly idleInTxTimeoutMs: number;
  readonly maxReevalAttempts: number;
}

/** Canonical B-01 D04 lock budget defaults. */
export const D04_DEFAULT_LOCK_BUDGET: SourceLockBudget = {
  totalBudgetMs: 500,
  commitReserveMs: 100,
  lockTimeoutMs: 100,
  statementTimeoutMs: 250,
  idleInTxTimeoutMs: 100,
  maxReevalAttempts: 3,
} as const;

export interface AcquiredSourceLockRecord {
  readonly anchor: CanonicalSourceAnchor;
  readonly anchorId: string;
  readonly acquiredAtUtc: string;
}

export interface SourceLockAcquisitionResult {
  readonly anchors: readonly AcquiredSourceLockRecord[];
  readonly dbClockAfterLastLock: Date;
  readonly dbClockIsoUtc: string;
  readonly elapsedMs: number;
}

export interface SourceLockHookEvents {
  readonly beforeLockAnchor?: (anchor: CanonicalSourceAnchor, index: number) => Promise<void>;
  readonly afterAllLocksAcquired?: (result: SourceLockAcquisitionResult) => Promise<void>;
}

export class SourceLockProtocolError extends Error {
  readonly code:
    | 'INVALID_ANCHOR_KEY'
    | 'ANCHOR_SET_MISMATCH'
    | 'LOCK_CONTENTION_TIMEOUT'
    | 'LOCK_BUDGET_EXHAUSTED'
    | 'SOURCE_UNAVAILABLE';
  readonly retryable: boolean;

  constructor(
    code:
      | 'INVALID_ANCHOR_KEY'
      | 'ANCHOR_SET_MISMATCH'
      | 'LOCK_CONTENTION_TIMEOUT'
      | 'LOCK_BUDGET_EXHAUSTED'
      | 'SOURCE_UNAVAILABLE',
    message: string,
    retryable: boolean
  ) {
    super(message);
    this.name = 'SourceLockProtocolError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** Validates tuple arity & component formatting per logical anchor kind and encodes injective key. */
export function encodeSourceAnchorKey(
  kind: SourceAnchorKind,
  keyTuple: readonly string[]
): string {
  const expectedArity = kind === 'SHOWTIME' || kind === 'COMBO_CATALOG' ? 1 : 2;
  if (keyTuple.length !== expectedArity) {
    throw new SourceLockProtocolError(
      'INVALID_ANCHOR_KEY',
      `Anchor ${kind} requires ${expectedArity} tuple part(s), received ${keyTuple.length}.`,
      false
    );
  }
  for (const part of keyTuple) {
    if (typeof part !== 'string' || part.length === 0 || part.trim() !== part) {
      throw new SourceLockProtocolError(
        'INVALID_ANCHOR_KEY',
        `Anchor ${kind} component must be a trimmed non-empty string.`,
        false
      );
    }
  }
  if (kind === 'CINEMA_SHIFT' && !CALENDAR_DATE_REGEX.test(keyTuple[1]!)) {
    throw new SourceLockProtocolError(
      'INVALID_ANCHOR_KEY',
      `CINEMA_SHIFT businessDate must use YYYY-MM-DD, received "${keyTuple[1]}".`,
      false
    );
  }
  return JSON.stringify(keyTuple);
}

/** Strict UTF-8 byte comparison between two anchor tuples inside the same kind. */
export function compareAnchorTuplesUtf8(
  a: readonly string[],
  b: readonly string[]
): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = Buffer.compare(Buffer.from(a[i]!, 'utf8'), Buffer.from(b[i]!, 'utf8'));
    if (cmp !== 0) {
      return cmp;
    }
  }
  return a.length - b.length;
}

/**
 * Normalizes, deduplicates (upgrading `SHARED` + `EXCLUSIVE` -> `EXCLUSIVE`), and sorts
 * all requested source anchors in exact protocol order BEFORE acquiring any database lock.
 */
export function canonicalizeAndOrderSourceAnchors(
  requests: readonly SourceLockRequest[]
): CanonicalSourceAnchor[] {
  const deduped = new Map<string, CanonicalSourceAnchor>();

  for (const req of requests) {
    const canonicalKey = encodeSourceAnchorKey(req.kind, req.keyTuple);
    const mapKey = `${req.kind}\0${canonicalKey}`;
    const existing = deduped.get(mapKey);
    if (existing) {
      if (req.mode === 'EXCLUSIVE' && existing.mode !== 'EXCLUSIVE') {
        deduped.set(mapKey, { ...existing, mode: 'EXCLUSIVE' });
      }
      continue;
    }
    deduped.set(mapKey, {
      kind: req.kind,
      kindRank: SOURCE_ANCHOR_KIND_RANK[req.kind],
      keyTuple: [...req.keyTuple],
      canonicalKey,
      mode: req.mode,
    });
  }

  return Array.from(deduped.values()).sort((left, right) => {
    if (left.kindRank !== right.kindRank) {
      return left.kindRank - right.kindRank;
    }
    return compareAnchorTuplesUtf8(left.keyTuple, right.keyTuple);
  });
}

/** Checks whether two canonical anchor sets have the exact same ordered keys (ignoring lock mode upgrade if compatible). */
export function canonicalAnchorSetsMatch(
  expected: readonly CanonicalSourceAnchor[],
  verified: readonly CanonicalSourceAnchor[]
): boolean {
  if (expected.length !== verified.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    const a = expected[i]!;
    const b = verified[i]!;
    if (a.kind !== b.kind || a.canonicalKey !== b.canonicalKey) {
      return false;
    }
  }
  return true;
}

/** Checks whether every verified anchor is already covered by expected locked anchors with equal or stronger mode. */
export function anchorSetCoversRequired(
  locked: readonly CanonicalSourceAnchor[],
  required: readonly CanonicalSourceAnchor[]
): boolean {
  if (locked.length !== required.length) {
    return false;
  }
  for (let i = 0; i < required.length; i += 1) {
    const l = locked[i]!;
    const r = required[i]!;
    if (l.kind !== r.kind || l.canonicalKey !== r.canonicalKey) {
      return false;
    }
    if (r.mode === 'EXCLUSIVE' && l.mode !== 'EXCLUSIVE') {
      return false;
    }
  }
  return true;
}

/** Convenience builders for typed source anchors. */
export const sourceAnchor = {
  showtime(showtimeId: string, mode: SourceLockMode): SourceLockRequest {
    return { kind: 'SHOWTIME', keyTuple: [showtimeId], mode };
  },
  comboCatalog(comboId: string, mode: SourceLockMode): SourceLockRequest {
    return { kind: 'COMBO_CATALOG', keyTuple: [comboId], mode };
  },
  cinemaCombo(cinemaId: string, comboId: string, mode: SourceLockMode): SourceLockRequest {
    return { kind: 'CINEMA_COMBO', keyTuple: [cinemaId, comboId], mode };
  },
  cinemaShift(cinemaId: string, businessDate: string, mode: SourceLockMode): SourceLockRequest {
    return { kind: 'CINEMA_SHIFT', keyTuple: [cinemaId, businessDate], mode };
  },
} as const;

function sanitizePositiveMs(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

/** Applies PostgreSQL transaction-local lock, statement, and idle-in-tx deadlines for remaining budget. */
export async function applyTransactionLockBudget(
  client: pg.PoolClient,
  budget: SourceLockBudget,
  elapsedMs: number
): Promise<void> {
  const usableBudgetMs = sanitizePositiveMs(budget.totalBudgetMs - budget.commitReserveMs, 1);
  const remainingMs = Math.floor(usableBudgetMs - elapsedMs);
  if (remainingMs < 1) {
    throw new SourceLockProtocolError(
      'LOCK_BUDGET_EXHAUSTED',
      `Transaction lock budget exhausted before commit reserve (${elapsedMs}ms / ${usableBudgetMs}ms).`,
      true
    );
  }

  const lockTimeoutMs = Math.min(sanitizePositiveMs(budget.lockTimeoutMs, 100), remainingMs);
  const statementTimeoutMs = Math.min(
    sanitizePositiveMs(budget.statementTimeoutMs, 250),
    Math.max(remainingMs, lockTimeoutMs)
  );
  const idleTimeoutMs = sanitizePositiveMs(budget.idleInTxTimeoutMs, 100);

  await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
  await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
  await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${idleTimeoutMs}ms'`);
}

function mapPgLockError(error: unknown): SourceLockProtocolError {
  if (error instanceof SourceLockProtocolError) {
    return error;
  }
  const pgErr = error as { readonly code?: string; readonly message?: string };
  if (pgErr?.code === '55P03') {
    return new SourceLockProtocolError(
      'LOCK_CONTENTION_TIMEOUT',
      pgErr.message ?? 'PostgreSQL lock_timeout reached waiting on source anchor.',
      true
    );
  }
  if (pgErr?.code === '57014') {
    return new SourceLockProtocolError(
      'LOCK_BUDGET_EXHAUSTED',
      pgErr.message ?? 'PostgreSQL statement/idle timeout reached inside source transaction.',
      true
    );
  }
  if (pgErr?.code === '40P01' || pgErr?.code === '40001') {
    return new SourceLockProtocolError(
      'LOCK_CONTENTION_TIMEOUT',
      pgErr.message ?? 'PostgreSQL concurrency retryable failure waiting on source anchor.',
      true
    );
  }
  return new SourceLockProtocolError(
    'SOURCE_UNAVAILABLE',
    pgErr?.message ?? 'Unexpected PostgreSQL error while locking source anchors.',
    true
  );
}

/**
 * Ensures missing anchor rows exist outside or inside an active transaction, acquires each
 * ordered row lock (`FOR UPDATE` for `EXCLUSIVE`, `FOR SHARE` for `SHARED`), and reads DB
 * `clock_timestamp()` AFTER the final lock wait completes.
 */
export async function acquireOrderedSourceLocks(
  client: pg.PoolClient,
  requests: readonly SourceLockRequest[],
  options: {
    readonly budget?: SourceLockBudget;
    readonly txStartedAtMs?: number;
    readonly hooks?: SourceLockHookEvents;
  } = {}
): Promise<SourceLockAcquisitionResult> {
  const budget = options.budget ?? D04_DEFAULT_LOCK_BUDGET;
  const startedAtMs = options.txStartedAtMs ?? Date.now();
  const orderedAnchors = canonicalizeAndOrderSourceAnchors(requests);
  const acquired: AcquiredSourceLockRecord[] = [];

  if (orderedAnchors.length > 0) {
    try {
      await applyTransactionLockBudget(client, budget, Date.now() - startedAtMs);
      await client.query(
        `INSERT INTO "booking_source_lock_anchors" ("anchor_kind", "canonical_key")
         SELECT k, v
         FROM UNNEST($1::text[], $2::text[]) AS t(k, v)
         ON CONFLICT ("anchor_kind", "canonical_key") DO NOTHING`,
        [
          orderedAnchors.map((a) => a.kind),
          orderedAnchors.map((a) => a.canonicalKey),
        ]
      );
    } catch (err) {
      throw mapPgLockError(err);
    }
  }

  for (let i = 0; i < orderedAnchors.length; i += 1) {
    const anchor = orderedAnchors[i]!;
    if (options.hooks?.beforeLockAnchor) {
      await options.hooks.beforeLockAnchor(anchor, i);
    }

    const elapsedNow = Date.now() - startedAtMs;
    await applyTransactionLockBudget(client, budget, elapsedNow);

    const lockClause = anchor.mode === 'EXCLUSIVE' ? 'FOR UPDATE' : 'FOR SHARE';
    try {
      let rowRes = await client.query<{ anchor_id: string }>(
        `SELECT "anchor_id"::text AS "anchor_id"
         FROM "booking_source_lock_anchors"
         WHERE "anchor_kind" = $1 AND "canonical_key" = $2
         ${lockClause}`,
        [anchor.kind, anchor.canonicalKey]
      );

      if (rowRes.rows.length === 0) {
        await client.query(
          `INSERT INTO "booking_source_lock_anchors" ("anchor_kind", "canonical_key")
           VALUES ($1, $2)
           ON CONFLICT ("anchor_kind", "canonical_key") DO NOTHING`,
          [anchor.kind, anchor.canonicalKey]
        );
        rowRes = await client.query<{ anchor_id: string }>(
          `SELECT "anchor_id"::text AS "anchor_id"
           FROM "booking_source_lock_anchors"
           WHERE "anchor_kind" = $1 AND "canonical_key" = $2
           ${lockClause}`,
          [anchor.kind, anchor.canonicalKey]
        );
      }

      if (rowRes.rows.length === 0) {
        throw new SourceLockProtocolError(
          'SOURCE_UNAVAILABLE',
          `Failed to materialize anchor ${anchor.kind}:${anchor.canonicalKey}.`,
          true
        );
      }

      acquired.push({
        anchor,
        anchorId: rowRes.rows[0]!.anchor_id,
        acquiredAtUtc: new Date().toISOString(),
      });
    } catch (err) {
      throw mapPgLockError(err);
    }
  }

  // Always re-read authoritative PostgreSQL clock after the last lock wait completes.
  const finalClockRes = await client.query<{ db_now: Date }>(
    `SELECT clock_timestamp() AS "db_now"`
  );
  const finalClock = finalClockRes.rows[0]!.db_now;
  const finalIso = finalClock.toISOString();

  const result: SourceLockAcquisitionResult = {
    anchors: acquired.map((item) => ({ ...item, acquiredAtUtc: finalIso })),
    dbClockAfterLastLock: finalClock,
    dbClockIsoUtc: finalIso,
    elapsedMs: Date.now() - startedAtMs,
  };

  if (options.hooks?.afterAllLocksAcquired) {
    await options.hooks.afterAllLocksAcquired(result);
  }

  return result;
}

/** Explicit post-wait PostgreSQL clock read helper for downstream locks (seats/vouchers/holds). */
export async function reReadDbClockTimestamp(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
  return res.rows[0]!.db_now;
}

export type SourceTxRetryStepResult<T> =
  | { readonly kind: 'COMMIT'; readonly value: T }
  | { readonly kind: 'RETRY_REEVALUATE'; readonly reason: string };

/**
 * Executes a transactional operation under the D04 lock & anchor-re-evaluation protocol.
 * If verified anchors/links changed after locks were acquired, rolls back completely,
 * releases all locks, and restarts cleanly under the same operation context if budget allows.
 */
export async function runSourceLockTransaction<T>(
  pool: pg.Pool,
  options: {
    readonly budget?: SourceLockBudget;
    readonly buildExpectedRequests: (attempt: number) => Promise<readonly SourceLockRequest[]>;
    readonly hooks?: SourceLockHookEvents;
    readonly executeInTx: (ctx: {
      readonly attempt: number;
      readonly client: pg.PoolClient;
      readonly lockedAnchors: readonly CanonicalSourceAnchor[];
      readonly lockResult: SourceLockAcquisitionResult;
      readonly budget: SourceLockBudget;
      readonly txStartedAtMs: number;
    }) => Promise<SourceTxRetryStepResult<T>>;
  }
): Promise<{ readonly value: T; readonly attempts: number; readonly finalDbClockIsoUtc: string }> {
  const budget = options.budget ?? D04_DEFAULT_LOCK_BUDGET;
  const maxAttempts = Math.max(1, budget.maxReevalAttempts);
  let cumulativeLockElapsedMs = 0;
  let lastRetryError: SourceLockProtocolError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const expectedRequests = await options.buildExpectedRequests(attempt);
    const usableBudgetMs = Math.max(1, budget.totalBudgetMs - budget.commitReserveMs);
    const remainingUsableMs = usableBudgetMs - cumulativeLockElapsedMs;
    if (remainingUsableMs < 1) {
      throw (
        lastRetryError ??
        new SourceLockProtocolError(
          'LOCK_BUDGET_EXHAUSTED',
          `Cumulative source lock budget exhausted after ${cumulativeLockElapsedMs}ms (limit ${budget.totalBudgetMs}ms).`,
          true
        )
      );
    }
    const attemptBudget: SourceLockBudget = {
      ...budget,
      totalBudgetMs: budget.commitReserveMs + remainingUsableMs,
    };

    const client = await pool.connect();
    const txStartedAtMs = Date.now();
    let rolledBack = false;

    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const lockResult = await acquireOrderedSourceLocks(client, expectedRequests, {
        budget: attemptBudget,
        txStartedAtMs,
        hooks: options.hooks,
      });

      const outcome = await options.executeInTx({
        attempt,
        client,
        lockedAnchors: lockResult.anchors.map((a) => a.anchor),
        lockResult,
        budget: attemptBudget,
        txStartedAtMs,
      });

      if (outcome.kind === 'RETRY_REEVALUATE') {
        await client.query('ROLLBACK');
        rolledBack = true;
        lastRetryError = new SourceLockProtocolError(
          'ANCHOR_SET_MISMATCH',
          outcome.reason,
          true
        );
        continue;
      }

      const attemptElapsedBeforeCommit = Date.now() - txStartedAtMs;
      await applyTransactionLockBudget(
        client,
        budget,
        cumulativeLockElapsedMs + attemptElapsedBeforeCommit
      );
      await client.query('COMMIT');
      return {
        value: outcome.value,
        attempts: attempt,
        finalDbClockIsoUtc: lockResult.dbClockIsoUtc,
      };
    } catch (error) {
      if (!rolledBack) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      if (!(error instanceof SourceLockProtocolError)) {
        // Non-lock application errors (business errors, simulated crashes, assertion errors) must propagate directly.
        const pgErr = error as { readonly code?: string };
        if (
          pgErr?.code !== '55P03' &&
          pgErr?.code !== '57014' &&
          pgErr?.code !== '40P01' &&
          pgErr?.code !== '40001'
        ) {
          throw error;
        }
      }
      const mapped = mapPgLockError(error);
      if (mapped.retryable && attempt < maxAttempts) {
        lastRetryError = mapped;
        continue;
      }
      if (error instanceof SourceLockProtocolError && !error.retryable) {
        throw error;
      }
      lastRetryError = mapped;
    } finally {
      cumulativeLockElapsedMs += Date.now() - txStartedAtMs;
      client.release();
    }
  }

  throw (
    lastRetryError ??
    new SourceLockProtocolError(
      'LOCK_BUDGET_EXHAUSTED',
      `Source lock re-evaluation exceeded maximum ${maxAttempts} attempts.`,
      true
    )
  );
}
