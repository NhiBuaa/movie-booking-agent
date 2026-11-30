import type pg from 'pg';

export interface RecoveryIntakeCleanupReport {
  expiredIntakeRequestsCount: number;
  purgedVerifyIntakesCount: number;
}

/**
 * R10 — Dedicated cleanup worker for BOTH password recovery intake tables (scoped strictly to A-05):
 * 1. Marks expired ACCEPTED/PROCESSING `password_recovery_intake_requests` as `EXPIRED` + `encrypted_email = NULL`.
 * 2. Purges `password_recovery_verify_intakes` ONLY when expired, resolved (`NOT IN ('PROCESSING_OTP', 'QUARANTINED')`),
 *    and NOT referencing a still-PENDING non-expired OTP cycle in `verifications` (`R2` isolation invariant).
 */
export class RecoveryIntakeCleanupWorker {
  private readonly pool: pg.Pool;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly onError?: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    pool: pg.Pool,
    batchSize = 500,
    intervalMs = 60_000,
    onError?: (err: unknown) => void
  ) {
    this.pool = pool;
    this.batchSize = batchSize;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  async runOnce(): Promise<RecoveryIntakeCleanupReport> {
    if (this.running) {
      return { expiredIntakeRequestsCount: 0, purgedVerifyIntakesCount: 0 };
    }
    this.running = true;
    try {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        const expiredIntakeRes = await client.query<{ id: string }>(
          `WITH target AS (
             SELECT id
             FROM password_recovery_intake_requests
             WHERE request_kind IN ('REQUEST', 'RESEND')
               AND status IN ('ACCEPTED', 'PROCESSING')
               AND expires_at <= clock_timestamp()
             ORDER BY expires_at ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED
           )
           UPDATE password_recovery_intake_requests r
           SET status = 'EXPIRED',
               encrypted_email = NULL,
               processed_at = clock_timestamp(),
               lease_owner = NULL,
               lease_expires_at = NULL
           FROM target
           WHERE r.id = target.id
           RETURNING r.id`,
          [this.batchSize]
        );

        const purgedVerifyRes = await client.query<{ id: string }>(
          `WITH target AS (
             SELECT vi.id
             FROM password_recovery_verify_intakes vi
             LEFT JOIN verifications v ON v.id = vi.verification_id
             WHERE vi.expires_at <= clock_timestamp()
               AND vi.marker_status NOT IN ('PROCESSING_OTP', 'QUARANTINED')
               AND (
                 vi.verification_id IS NULL
                 OR v.id IS NULL
                 OR v.status <> 'PENDING'
                 OR v.expires_at <= clock_timestamp()
               )
             ORDER BY vi.expires_at ASC
             LIMIT $1
             FOR UPDATE OF vi SKIP LOCKED
           )
           DELETE FROM password_recovery_verify_intakes vi
           USING target
           WHERE vi.id = target.id
           RETURNING vi.id`,
          [this.batchSize]
        );

        await client.query('COMMIT');
        return {
          expiredIntakeRequestsCount: expiredIntakeRes.rowCount ?? 0,
          purgedVerifyIntakesCount: purgedVerifyRes.rowCount ?? 0,
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } finally {
      this.running = false;
    }
  }

  async startWithCatchUp(): Promise<RecoveryIntakeCleanupReport> {
    const initial = await this.runOnce();
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.runOnce().catch((err) => this.onError?.(err));
      }, this.intervalMs);
      this.timer.unref();
    }
    return initial;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
