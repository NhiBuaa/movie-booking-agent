import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BookingRevocationTopology } from '../fixtures/booking-revocation-topology.ts';
import { BookingTransactionError, runBookingWriteTransaction } from '../../src/booking/transaction.ts';
import { acquireUserRevocationAdvisoryLock } from '../../src/auth/advisory-lock.ts';

describe('T016 — Core Read Committed Booking Write Transaction Budget & Fail-Closed Guards', () => {
  let topology: BookingRevocationTopology;

  beforeAll(async () => {
    topology = await BookingRevocationTopology.start({ replicaIds: ['core-replica-1'] });
  }, 60_000);

  afterAll(async () => {
    await topology?.stop();
  }, 30_000);

  it('aborts with 503 BOOKING_TEMPORARILY_UNAVAILABLE on 100ms lock timeout when advisory lock is held past budget', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();

    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    const blockerClient = await topology.stack.cinemaCorePg.pool.connect();
    try {
      await blockerClient.query('BEGIN');
      await acquireUserRevocationAdvisoryLock(blockerClient, customer.userId);

      await expect(
        runBookingWriteTransaction({
          pool: topology.stack.cinemaCorePg.pool,
          guard: replica.guard,
          claims: auth.claims,
          budget: { totalBudgetMs: 250, commitTailReserveMs: 50, maxLockTimeoutMs: 60 },
          execute: async () => 'unreachable',
        })
      ).rejects.toMatchObject({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      });

      await blockerClient.query('ROLLBACK');
    } finally {
      blockerClient.release();
    }
  });

  it('aborts with 401 SESSION_REVOKED inside transaction after lock wait if revocation arrived', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    await topology.revokeSessionViaCdc({
      userId: customer.userId,
      sessionId: customer.sessionIds[0]!,
    });

    try {
      await runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        execute: async () => 'should-not-run',
      });
      expect.fail('Expected BookingTransactionError SESSION_REVOKED');
    } catch (err) {
      expect(err).toBeInstanceOf(BookingTransactionError);
      expect((err as BookingTransactionError).httpStatus).toBe(401);
      expect((err as BookingTransactionError).code).toBe('SESSION_REVOKED');
    }
  });

  it('D04 fault injection: cumulative SQL latency & 100ms COMMIT tail reserve abort before COMMIT with 0 partial writes', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    // 1. Cumulative SQL latency across multiple domain queries triggers remaining-budget statement_timeout
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 320, commitTailReserveMs: 100, maxStatementTimeoutMs: 180 },
        execute: async (tx) => {
          await tx.client.query(`SELECT pg_sleep(0.14)`);
          await tx.client.query(`SELECT pg_sleep(0.14)`);
          return 'should-abort';
        },
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      ambiguousCommit: false,
    });

    // 2. Work finishes inside total budget (e.g. ~215ms of 300ms) violating 100ms tail reserve -> aborts BEFORE COMMIT
    let commitInvoked = false;
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 300, commitTailReserveMs: 100, maxStatementTimeoutMs: 250 },
        faultHooks: {
          commitOverride: async (c) => {
            commitInvoked = true;
            return await c.query('COMMIT');
          },
        },
        execute: async (tx) => {
          await tx.client.query(`SELECT pg_sleep(0.18)`);
          await new Promise((r) => setTimeout(r, 35));
          return 'ok';
        },
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      ambiguousCommit: false,
    });
    expect(commitInvoked).toBe(false);
  });

  it('D04 fault injection: handles COMMIT timeout as ambiguousCommit=true and ROLLBACK failure safely without socket poisoning', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    // COMMIT hang/failure -> 503 ambiguousCommit=true & socket torn down cleanly
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 300, commitTailReserveMs: 100 },
        faultHooks: {
          commitOverride: async () => {
            await new Promise((r) => setTimeout(r, 150));
          },
        },
        execute: async () => 'done',
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      ambiguousCommit: true,
    });

    // ROLLBACK failure -> closes cleanly without hanging and leaves pool healthy
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 300, commitTailReserveMs: 100 },
        faultHooks: {
          rollbackOverride: async () => {
            throw new Error('SIMULATED_ROLLBACK_SOCKET_DROP');
          },
        },
        execute: async () => {
          throw new BookingTransactionError({
            httpStatus: 409,
            code: 'SHOWTIME_NOT_BOOKABLE',
            message: 'Simulated failure forcing rollback',
          });
        },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'SHOWTIME_NOT_BOOKABLE',
    });

    const healthCheck = await topology.stack.cinemaCorePg.pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(healthCheck.rows[0]?.ok).toBe(1);
  });

  it('D04 fault injection: re-verifies assertion expiry & local freshness after domain writes right before COMMIT without calling Identity', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    // 1. Mid-tx SID revocation before commit -> 401 SESSION_REVOKED (after domain execute!)
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        faultHooks: {
          afterExecuteBeforeVerify: async () => {
            await topology.stack.cinemaCorePg.pool.query(
              `INSERT INTO core_identity_session_revocations (session_id, user_id, last_revocation_seq, revoked_at, retain_until)
               VALUES ($1::uuid, $2::uuid, 999, clock_timestamp(), clock_timestamp() + interval '1 day')
               ON CONFLICT (session_id) DO NOTHING`,
              [customer.sessionIds[0]!, customer.userId]
            );
          },
        },
        execute: async () => 'mutated',
      })
    ).rejects.toMatchObject({
      httpStatus: 401,
      code: 'SESSION_REVOKED',
    });

    await topology.resetState();
    await topology.emitHeartbeatAndSyncAll();

    // 2. Projection degraded during domain writes -> 503 AUTH_VERIFICATION_DEGRADED
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        faultHooks: {
          afterExecuteBeforeVerify: async () => {
            await topology.stack.cinemaCorePg.pool.query(
              `UPDATE core_revocation_sync_state SET sync_health = 'DEGRADED_SYNCING' WHERE singleton_id = 1`
            );
          },
        },
        execute: async () => 'mutated',
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'AUTH_VERIFICATION_DEGRADED',
    });

    await topology.resetState();
    await topology.emitHeartbeatAndSyncAll();

    // 3. Assertion exp expires right before commit decision -> 401 INVALID_AUTH_CLAIM
    // Align near the end of current Unix second so an active 90ms pg_sleep crosses exp without hitting 100ms idle timeout
    const msIntoSec = Date.now() % 1000;
    if (msIntoSec < 920) {
      await new Promise((r) => setTimeout(r, 930 - msIntoSec));
    }
    const expiringClaims = {
      ...auth.claims,
      exp: Math.floor(Date.now() / 1000) + 1,
    };
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: expiringClaims,
        budget: { totalBudgetMs: 500, commitTailReserveMs: 100, maxStatementTimeoutMs: 250 },
        faultHooks: {
          afterExecuteBeforeVerify: async (tx) => {
            await tx.client.query(`SELECT pg_sleep(0.11)`);
          },
        },
        execute: async () => 'mutated',
      })
    ).rejects.toMatchObject({
      httpStatus: 401,
      code: 'INVALID_AUTH_CLAIM',
    });
  });

  it('PR-38-R03 (Pool lifecycle): releases late pool.connect() clients after timeout and survives repeated timed-out acquisitions without shrinking capacity', async () => {
    const pgMod = (await import('pg')).default;
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    const tinyPool = new pgMod.Pool({
      connectionString: topology.stack.cinemaCorePg.databaseUrl,
      max: 1,
    });
    try {
      // Hold the single pooled connection across the connect timeout, then release it later ("late acquisition")
      const blocker = await tinyPool.connect();
      try {
        await expect(
          runBookingWriteTransaction({
            pool: tinyPool,
            guard: replica.guard,
            claims: auth.claims,
            budget: { totalBudgetMs: 120, commitTailReserveMs: 40 },
            execute: async () => 'unreachable',
          })
        ).rejects.toMatchObject({
          httpStatus: 503,
          code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
          ambiguousCommit: false,
        });
      } finally {
        blocker.release();
      }

      // Give microtask/timer queue a beat for the abandoned connectPromise to resolve and self-release
      await new Promise((r) => setTimeout(r, 80));
      expect(tinyPool.totalCount).toBeLessThanOrEqual(1);
      expect(tinyPool.waitingCount).toBe(0);

      // Repeated timed-out acquisitions MUST NOT permanently leak the sole capacity slot
      for (let i = 0; i < 4; i++) {
        const holdSingle = await tinyPool.connect();
        try {
          await expect(
            runBookingWriteTransaction({
              pool: tinyPool,
              guard: replica.guard,
              claims: auth.claims,
              budget: { totalBudgetMs: 90, commitTailReserveMs: 30 },
              execute: async () => 'unreachable',
            })
          ).rejects.toMatchObject({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
          });
        } finally {
          holdSingle.release();
        }
        await new Promise((r) => setTimeout(r, 60));
      }

      // Capacity is intact: real transaction succeeds immediately on tinyPool (max: 1)
      const ok = await runBookingWriteTransaction({
        pool: tinyPool,
        guard: replica.guard,
        claims: auth.claims,
        execute: async (tx) => {
          const r = await tx.client.query<{ ok: number }>('SELECT 1 AS ok');
          return r.rows[0]!.ok;
        },
      });
      expect(ok).toBe(1);
      expect(tinyPool.totalCount).toBeLessThanOrEqual(1);
      expect(tinyPool.idleCount).toBe(1);
    } finally {
      await tinyPool.end();
    }
  });

  it('PR-38-R03 (BEGIN unknown-tx state): destroys socket if BEGIN times out after executing BEGIN so pool never recycles open tx', async () => {
    const pgMod = (await import('pg')).default;
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    const isolatedPool = new pgMod.Pool({
      connectionString: topology.stack.cinemaCorePg.databaseUrl,
      max: 1,
    });
    try {
      let openTxBackendPid: number | null = null;
      await expect(
        runBookingWriteTransaction({
          pool: isolatedPool,
          guard: replica.guard,
          claims: auth.claims,
          budget: { totalBudgetMs: 140, commitTailReserveMs: 40, maxStatementTimeoutMs: 100 },
          faultHooks: {
            beginOverride: async (c) => {
              await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
              const pidRes = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
              openTxBackendPid = pidRes.rows[0]!.pid;
              await new Promise((r) => setTimeout(r, 150));
            },
          },
          execute: async () => 'unreachable',
        })
      ).rejects.toMatchObject({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        ambiguousCommit: false,
      });

      // Wait briefly so PG finishes cleaning up destroyed TCP socket backend
      await new Promise((r) => setTimeout(r, 80));

      // Next transaction gets a FRESH backend PID with transaction state = 'idle' (never old open tx!)
      const checkRes = await isolatedPool.query<{ pid: number; xact_state: string }>(
        `SELECT pg_backend_pid() AS pid, state AS xact_state FROM pg_stat_activity WHERE pid = pg_backend_pid()`
      );
      expect(checkRes.rows[0]!.pid).not.toBe(openTxBackendPid);
      expect(checkRes.rows[0]!.xact_state).toBe('active'); // active running the SELECT above, NOT idle-in-transaction

      // Confirm old backend is dead or closed in PG
      if (openTxBackendPid !== null) {
        const staleBackend = await topology.stack.cinemaCorePg.pool.query<{ state: string }>(
          `SELECT state FROM pg_stat_activity WHERE pid = $1`,
          [openTxBackendPid]
        );
        expect(staleBackend.rows).toHaveLength(0);
      }
    } finally {
      await isolatedPool.end();
    }
  });

  it('PR-38-R03 (Tail budget recomputation & Rollback exhaustion): recomputes COMMIT budget after set_config and respects absolute total budget without floors', async () => {
    const customer = await topology.seedVerifiedCustomerWithSessions(1);
    await topology.emitHeartbeatAndSyncAll();
    const replica = topology.getReplica('core-replica-1');
    const auth = await replica.guard.authorizeCoreRequest({
      assertionJwt: customer.signAssertion(customer.sessionIds[0]!),
      action: 'CREATE_ORDER',
      resourceOwnerUserId: customer.userId,
    });
    if (!auth.allowed) throw new Error('Expected allowed claims');

    // 1. Keep PG active across two SQL steps down to ~135ms remaining (~35ms write margin, >= 100ms tail reserve),
    // then COMMIT set_config consumes 75ms -> recomputed remainingTotalBudgetMs() (~60ms) aborts 90ms COMMIT
    // right around totalBudgetMs=500ms (<565ms) instead of reusing commitTimeoutMs (100ms) + 15ms!
    const start1 = performance.now();
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 500, commitTailReserveMs: 100, maxStatementTimeoutMs: 250 },
        faultHooks: {
          commitConfigOverride: async (c, timeoutMs) => {
            await c.query(
              `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`,
              [`${timeoutMs}ms`, `${timeoutMs}ms`]
            );
            await new Promise((r) => setTimeout(r, 75));
          },
          commitOverride: async () => {
            await new Promise((r) => setTimeout(r, 90));
          },
        },
        execute: async (tx) => {
          await tx.client.query(`SELECT pg_sleep(0.18)`);
          await tx.client.query(`SELECT pg_sleep(0.17)`);
          return 'done';
        },
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      ambiguousCommit: true,
    });
    const elapsed1 = performance.now() - start1;
    // Total budget is 500ms; recomputing aborts around ~500ms (<565ms).
    expect(elapsed1).toBeLessThan(565);

    // 2. COMMIT set_config exhausts remaining total budget completely -> aborts BEFORE COMMIT dispatch (ambiguousCommit: false!)
    let commitDispatchedOnExhaustion = false;
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 220, commitTailReserveMs: 100, maxStatementTimeoutMs: 120 },
        faultHooks: {
          commitConfigOverride: async () => {
            await new Promise((r) => setTimeout(r, 230));
          },
          commitOverride: async (c) => {
            commitDispatchedOnExhaustion = true;
            return await c.query('COMMIT');
          },
        },
        execute: async () => 'done',
      })
    ).rejects.toMatchObject({
      httpStatus: 503,
      code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
      ambiguousCommit: false,
    });
    expect(commitDispatchedOnExhaustion).toBe(false);

    // 3. Remaining budget exhausted at error time -> ROLLBACK is NOT forced for 15ms floor; socket torn down & zero lingering locks
    let rollbackInvokedWhenZeroLeft = false;
    const start3 = performance.now();
    await expect(
      runBookingWriteTransaction({
        pool: topology.stack.cinemaCorePg.pool,
        guard: replica.guard,
        claims: auth.claims,
        budget: { totalBudgetMs: 120, commitTailReserveMs: 40, maxStatementTimeoutMs: 80 },
        faultHooks: {
          rollbackOverride: async (c) => {
            rollbackInvokedWhenZeroLeft = true;
            return await c.query('ROLLBACK');
          },
        },
        execute: async () => {
          await new Promise((r) => setTimeout(r, 130));
          throw new BookingTransactionError({
            httpStatus: 409,
            code: 'SHOWTIME_NOT_BOOKABLE',
            message: 'Error after total budget already expired',
          });
        },
      })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: 'SHOWTIME_NOT_BOOKABLE',
    });
    const elapsed3 = performance.now() - start3;
    expect(rollbackInvokedWhenZeroLeft).toBe(false);
    expect(elapsed3).toBeLessThan(185);

    // Verify zero lingering idle-in-transaction backends or advisory locks; subsequent transaction acquires advisory lock immediately
    const cleanFollowUp = await runBookingWriteTransaction({
      pool: topology.stack.cinemaCorePg.pool,
      guard: replica.guard,
      claims: auth.claims,
      execute: async (tx) => {
        const res = await tx.client.query<{ ok: number }>('SELECT 1 AS ok');
        return res.rows[0]!.ok;
      },
    });
    expect(cleanFollowUp).toBe(1);
  });
});
