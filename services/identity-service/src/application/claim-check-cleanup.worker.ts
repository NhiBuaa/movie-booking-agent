import type pg from 'pg';

export interface ClaimCheckCleanupReport {
  expiredCipherClearedCount: number;
  purgedMetadataCount: number;
  backlogCount: number;
}

/**
 * Cleans up A-05 Claim Check payloads ONLY (purpose = 'PASSWORD_RESET') in batches of 500
 * using FOR UPDATE SKIP LOCKED and clock_timestamp(), zero interference with A-02/A-04.
 */
export class ClaimCheckCleanupWorker {
  private readonly pool: pg.Pool;
  private readonly retentionAfterExpiryMinutes: number;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly onError?: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    pool: pg.Pool,
    retentionAfterExpiryMinutes = 60,
    batchSize = 500,
    intervalMs = 60_000,
    onError?: (err: unknown) => void
  ) {
    this.pool = pool;
    this.retentionAfterExpiryMinutes = retentionAfterExpiryMinutes;
    this.batchSize = batchSize;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  async runOnce(): Promise<ClaimCheckCleanupReport> {
    if (this.running) {
      return { expiredCipherClearedCount: 0, purgedMetadataCount: 0, backlogCount: 0 };
    }
    this.running = true;
    try {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        // 1. Mark expired or non-PENDING PASSWORD_RESET claims as EXPIRED & null encrypted_payload
        const expiredRes = await client.query<{ id: string }>(
          `WITH target AS (
             SELECT c.id
             FROM password_recovery_claim_check_payloads c
             LEFT JOIN verifications v ON v.id = c.reference_id
             WHERE c.purpose = 'PASSWORD_RESET'
               AND c.status = 'ACTIVE'
               AND (c.expires_at <= clock_timestamp() OR v.id IS NULL OR v.status <> 'PENDING')
             ORDER BY c.expires_at ASC
             LIMIT $1
             FOR UPDATE OF c SKIP LOCKED
           )
           UPDATE password_recovery_claim_check_payloads c
           SET status = 'EXPIRED',
               encrypted_payload = NULL,
               revoked_at = COALESCE(c.revoked_at, clock_timestamp())
           FROM target
           WHERE c.id = target.id
           RETURNING c.id`,
          [this.batchSize]
        );

        // 2. Purge REVOKED/EXPIRED metadata past retention ceiling (+60m default) where encrypted_payload IS NULL
        const purgedRes = await client.query<{ id: string }>(
          `WITH target AS (
             SELECT id
             FROM password_recovery_claim_check_payloads
             WHERE purpose = 'PASSWORD_RESET'
               AND status IN ('REVOKED', 'EXPIRED')
               AND encrypted_payload IS NULL
               AND expires_at + make_interval(mins => $1) <= clock_timestamp()
             ORDER BY expires_at ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           DELETE FROM password_recovery_claim_check_payloads c
           USING target
           WHERE c.id = target.id
           RETURNING c.id`,
          [this.retentionAfterExpiryMinutes, this.batchSize]
        );

        // 3. Measure cleanup backlog (> 5m overdue ciphertext or overdue metadata)
        const backlogRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM password_recovery_claim_check_payloads
           WHERE purpose = 'PASSWORD_RESET'
             AND (
               (status = 'ACTIVE' AND expires_at + interval '5 minutes' <= clock_timestamp())
               OR (status IN ('REVOKED', 'EXPIRED') AND expires_at + make_interval(mins => $1) + interval '5 minutes' <= clock_timestamp())
             )`,
          [this.retentionAfterExpiryMinutes]
        );

        await client.query('COMMIT');
        return {
          expiredCipherClearedCount: expiredRes.rowCount ?? 0,
          purgedMetadataCount: purgedRes.rowCount ?? 0,
          backlogCount: Number(backlogRes.rows[0]?.cnt ?? 0),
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

  async startWithCatchUp(): Promise<ClaimCheckCleanupReport> {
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
