import type pg from 'pg';
import { runInPgTransaction } from '../infrastructure/db/pg-tx.ts';

export interface ReapStaleLeasesReport {
  requeuedToFailedCount: number;
  movedToUncertainCount: number;
}

/**
 * T033 — Reaps expired SENDING worker leases (lease_expires_at <= clock_timestamp()):
 * - Uses strict lock order: intent (FOR UPDATE SKIP LOCKED) -> attempt (FOR UPDATE).
 * - Marks the in-flight ATTEMPTING row as AMBIGUOUS_TIMEOUT BEFORE evaluating retry budget.
 * - Moves intent either to FAILED (for remaining retries < max_attempts) or
 *   DELIVERY_UNCERTAIN (when exhausted with unresolved ambiguous timeout — NEVER EXHAUSTED / NEVER attempt 6).
 */
export class StaleLeaseReaperWorker {
  private readonly pool: pg.Pool;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(pool: pg.Pool, intervalMs = 15_000) {
    this.pool = pool;
    this.intervalMs = intervalMs;
  }

  async runOnce(batchSize = 50): Promise<ReapStaleLeasesReport> {
    if (this.running) {
      return { requeuedToFailedCount: 0, movedToUncertainCount: 0 };
    }
    this.running = true;

    try {
      return await runInPgTransaction(this.pool, async (client) => {
        let requeuedToFailedCount = 0;
        let movedToUncertainCount = 0;

        const staleIntents = await client.query<{
          id: string;
          attempt_count: number;
          max_attempts: number;
          worker_epoch: number;
          claim_expired: boolean;
        }>(
          `SELECT id, attempt_count, max_attempts, worker_epoch,
                  claim_expires_at <= clock_timestamp() AS claim_expired
           FROM email_dispatch_intents
           WHERE status = 'SENDING'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= clock_timestamp()
           ORDER BY lease_expires_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED`,
          [batchSize]
        );

        for (const intent of staleIntents.rows) {
          // Lock attempts for this intent AFTER locking intent (unified intent -> attempt lock order)
          await client.query(
            `SELECT id
             FROM email_delivery_attempts
             WHERE intent_id = $1::uuid
             ORDER BY attempt_number ASC
             FOR UPDATE`,
            [intent.id]
          );

          await client.query(
            `UPDATE email_delivery_attempts
             SET status = 'AMBIGUOUS_TIMEOUT', error_code = 'WORKER_LEASE_EXPIRED'
             WHERE intent_id = $1::uuid AND worker_epoch = $2::integer AND status = 'ATTEMPTING'`,
            [intent.id, intent.worker_epoch]
          );

          const ambRes = await client.query<{ has_ambiguous: boolean }>(
            `SELECT EXISTS(
               SELECT 1 FROM email_delivery_attempts
               WHERE intent_id = $1::uuid AND status = 'AMBIGUOUS_TIMEOUT'
             ) AS has_ambiguous`,
            [intent.id]
          );
          const hasAmbiguous = Boolean(ambRes.rows[0]?.has_ambiguous);
          const exhausted = intent.attempt_count >= intent.max_attempts;
          const nextStatus =
            exhausted || intent.claim_expired
              ? hasAmbiguous
                ? 'DELIVERY_UNCERTAIN'
                : 'EXHAUSTED'
              : 'FAILED';

          const updatedRes = await client.query(
            `UPDATE email_dispatch_intents
             SET status = $2::varchar,
                 last_error_code = 'WORKER_LEASE_EXPIRED',
                 next_retry_at = clock_timestamp() + interval '15 seconds',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = clock_timestamp()
             WHERE id = $1::uuid AND worker_epoch = $3::integer AND status = 'SENDING'`,
            [intent.id, nextStatus, intent.worker_epoch]
          );

          if ((updatedRes.rowCount ?? 0) === 1) {
            if (nextStatus === 'DELIVERY_UNCERTAIN') movedToUncertainCount += 1;
            else if (nextStatus === 'FAILED') requeuedToFailedCount += 1;
          }
        }

        return { requeuedToFailedCount, movedToUncertainCount };
      });
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
