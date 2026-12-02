/**
 * B-03 Test Barrier Coordinator for Real PostgreSQL Multi-Connection Races (T003).
 *
 * Provides deadline-enforced barriers and live `pg_locks`/`pg_stat_activity`
 * inspection to prove lock wait ordering before releasing the lock holder.
 */

import type pg from 'pg';

export interface LockWaitObservation {
  readonly waiterPid: number;
  readonly blockerPid: number | null;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
  readonly state: string | null;
}

export class BarrierTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BarrierTimeoutError';
  }
}

export interface DeferredBarrier {
  readonly arrived: Promise<void>;
  readonly arrive: () => void;
  readonly waitUntilReleased: () => Promise<void>;
  readonly release: () => void;
}

/** Creates a two-phase barrier (`arrive()` notifies observer, `waitUntilReleased()` pauses worker until `release()`). */
export function createDeferredBarrier(name: string, defaultDeadlineMs = 5_000): DeferredBarrier {
  let resolveArrived!: () => void;
  let resolveReleased!: () => void;

  const arrived = new Promise<void>((resolve) => {
    resolveArrived = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve;
  });

  const withTimeout = async (promise: Promise<void>, phase: string): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_res, reject) => {
          timer = setTimeout(() => {
            reject(
              new BarrierTimeoutError(
                `Barrier "${name}" timed out during "${phase}" after ${defaultDeadlineMs}ms.`
              )
            );
          }, defaultDeadlineMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  return {
    arrived: withTimeout(arrived, 'arrival'),
    arrive: () => resolveArrived(),
    waitUntilReleased: () => withTimeout(released, 'release'),
    release: () => resolveReleased(),
  };
}

/**
 * Polls PostgreSQL `pg_stat_activity` + `pg_blocking_pids()` until a session enters an
 * active lock wait (`wait_event_type = 'Lock'`) on our database before `timeoutMs`.
 */
export async function waitForPgLockWaiter(
  pool: pg.Pool,
  options: {
    readonly excludePids?: readonly number[];
    readonly requiredBlockerPid?: number;
    readonly timeoutMs?: number;
    readonly pollIntervalMs?: number;
  } = {}
): Promise<LockWaitObservation> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  const excluded = new Set(options.excludePids ?? []);

  while (Date.now() < deadline) {
    const res = await pool.query<{
      pid: number;
      wait_event_type: string | null;
      wait_event: string | null;
      state: string | null;
      blocking_pids: number[];
    }>(
      `SELECT pid, wait_event_type, wait_event, state, pg_blocking_pids(pid) AS blocking_pids
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND state = 'active'
         AND wait_event_type = 'Lock'`
    );

    for (const row of res.rows) {
      if (excluded.has(row.pid)) {
        continue;
      }
      if (
        options.requiredBlockerPid !== undefined &&
        !row.blocking_pids.includes(options.requiredBlockerPid)
      ) {
        continue;
      }
      return {
        waiterPid: row.pid,
        blockerPid: row.blocking_pids[0] ?? null,
        waitEventType: row.wait_event_type,
        waitEvent: row.wait_event,
        state: row.state,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new BarrierTimeoutError(
    `Timed out after ${timeoutMs}ms waiting for a PostgreSQL Lock waiter in pg_stat_activity.`
  );
}
