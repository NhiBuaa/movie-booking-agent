import type pg from 'pg';

export interface OutboxRetentionResult {
  deletedCount: number;
  newEarliestRetainedSeq: number;
}

/**
 * H5 — Enforces contiguous prefix pruning bounded BOTH by age (>= 24h) AND
 * MIN(last_acked_contiguous_seq) across all ACTIVE consumer checkpoints inside one ACID tx
 * locking watermarks FOR UPDATE -> active checkpoints FOR SHARE.
 */
export async function pruneContiguousRevocationOutbox(
  pool: pg.Pool,
  minRetentionSeconds = 24 * 60 * 60
): Promise<OutboxRetentionResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const wmRes = await client.query<{ last_seq: string; earliest_retained_seq: string }>(
      `SELECT last_seq, earliest_retained_seq
       FROM identity_revocation_watermarks
       WHERE scope = 'SESSION_REVOCATION'
       FOR UPDATE`
    );
    const wm = wmRes.rows[0];
    if (!wm) {
      await client.query('ROLLBACK');
      return { deletedCount: 0, newEarliestRetainedSeq: 1 };
    }

    const earliest = Number(wm.earliest_retained_seq);

    const cpRes = await client.query<{ min_acked: string | null; active_count: string }>(
      `SELECT MIN(last_acked_contiguous_seq)::text AS min_acked, COUNT(*)::text AS active_count
       FROM identity_revocation_consumer_checkpoints
       WHERE status = 'ACTIVE'
       FOR SHARE`
    );
    const activeCount = Number(cpRes.rows[0]?.active_count ?? 0);
    const minAcked = cpRes.rows[0]?.min_acked !== null ? Number(cpRes.rows[0]?.min_acked) : 0;

    if (activeCount === 0 || minAcked < earliest) {
      await client.query('COMMIT');
      return { deletedCount: 0, newEarliestRetainedSeq: earliest };
    }

    const seqRes = await client.query<{ revocation_seq: string; created_at: Date; eligible: boolean }>(
      `SELECT
         revocation_seq,
         created_at,
         created_at <= clock_timestamp() - make_interval(secs => $3) AS eligible
       FROM outbox_events
       WHERE topic = 'USER_SESSION_REVOCATION'
         AND revocation_seq IS NOT NULL
         AND revocation_seq BETWEEN $1 AND $2
       ORDER BY revocation_seq ASC`,
      [earliest, minAcked, minRetentionSeconds]
    );

    let pEligible = earliest - 1;
    for (const row of seqRes.rows) {
      const seq = Number(row.revocation_seq);
      if (seq !== pEligible + 1) {
        break;
      }
      if (!row.eligible) {
        break;
      }
      pEligible = seq;
    }

    if (pEligible < earliest) {
      await client.query('COMMIT');
      return { deletedCount: 0, newEarliestRetainedSeq: earliest };
    }

    const delRes = await client.query(
      `DELETE FROM outbox_events
       WHERE topic = 'USER_SESSION_REVOCATION'
         AND revocation_seq BETWEEN $1 AND $2`,
      [earliest, pEligible]
    );

    const nextEarliest = pEligible + 1;
    await client.query(
      `UPDATE identity_revocation_watermarks
       SET earliest_retained_seq = $1, updated_at = clock_timestamp()
       WHERE scope = 'SESSION_REVOCATION'`,
      [nextEarliest]
    );

    await client.query('COMMIT');
    return {
      deletedCount: delRes.rowCount ?? 0,
      newEarliestRetainedSeq: nextEarliest,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export class AuditOutboxRelayWorker {
  private readonly pool: pg.Pool;
  private readonly forwardBatch: (
    events: Array<{
      id: string;
      eventType: string;
      requestId: string;
      occurredAt: string;
      actorUserId: string | null;
      actorScope: string;
      targetType: string;
      targetId: string | null;
      outcome: string;
      reasonCode: string;
    }>
  ) => Promise<void>;
  private readonly intervalMs: number;
  private readonly onError?: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    pool: pg.Pool,
    forwardBatch: (
      events: Array<{
        id: string;
        eventType: string;
        requestId: string;
        occurredAt: string;
        actorUserId: string | null;
        actorScope: string;
        targetType: string;
        targetId: string | null;
        outcome: string;
        reasonCode: string;
      }>
    ) => Promise<void>,
    intervalMs = 15_000,
    onError?: (err: unknown) => void
  ) {
    this.pool = pool;
    this.forwardBatch = forwardBatch;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  async runOnce(): Promise<{ forwardedCount: number; purgedExpiredCount: number }> {
    const client = await this.pool.connect();
    let forwardedCount = 0;
    let purgedExpiredCount = 0;
    try {
      await client.query('BEGIN');
      const pending = await client.query<{
        id: string;
        event_type: string;
        request_id: string;
        occurred_at: Date;
        actor_user_id: string | null;
        actor_scope: string;
        target_type: string;
        target_id: string | null;
        outcome: string;
        reason_code: string;
      }>(
        `SELECT id, event_type, request_id, occurred_at, actor_user_id, actor_scope, target_type, target_id, outcome, reason_code
         FROM password_recovery_audit_outbox_events
         WHERE delivery_status = 'PENDING' AND expires_at > clock_timestamp()
         ORDER BY occurred_at ASC
         LIMIT 200
         FOR UPDATE SKIP LOCKED`
      );

      if (pending.rows.length > 0) {
        await this.forwardBatch(
          pending.rows.map((r) => ({
            id: r.id,
            eventType: r.event_type,
            requestId: r.request_id,
            occurredAt: r.occurred_at.toISOString(),
            actorUserId: r.actor_user_id,
            actorScope: r.actor_scope,
            targetType: r.target_type,
            targetId: r.target_id,
            outcome: r.outcome,
            reasonCode: r.reason_code,
          }))
        );
        const ids = pending.rows.map((r) => r.id);
        await client.query(
          `UPDATE password_recovery_audit_outbox_events SET delivery_status = 'FORWARDED' WHERE id = ANY($1::uuid[])`,
          [ids]
        );
        forwardedCount = ids.length;
      }

      const purged = await client.query(
        `DELETE FROM password_recovery_audit_outbox_events WHERE expires_at <= clock_timestamp()`
      );
      purgedExpiredCount = purged.rowCount ?? 0;

      await client.query('COMMIT');
      return { forwardedCount, purgedExpiredCount };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => this.onError?.(err));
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
