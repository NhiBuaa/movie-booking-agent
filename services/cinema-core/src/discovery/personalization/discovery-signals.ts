import { randomUUID } from 'node:crypto';
import type { DiscoverySignalRequest } from '@platform/contracts';
import type { Pool } from 'pg';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class DiscoverySignalsService {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async recordAccountSignal(
    accountId: string,
    signal: Omit<DiscoverySignalRequest, 'snapshot'>,
    now: Date,
    options: { expectedEpoch: number; expectedRevision: number; dedupeWindowKey?: string },
  ): Promise<{ accepted: boolean; reason?: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ctrlRes = await client.query<{
        mode: 'ON' | 'OFF';
        status: string;
        reset_epoch: string | number;
        state_revision: string | number;
      }>(
        `SELECT mode, status, reset_epoch, state_revision
         FROM account_discovery_controls WHERE account_id = $1 FOR UPDATE`,
        [accountId],
      );
      const ctrl = ctrlRes.rows[0];
      if (!ctrl || ctrl.mode !== 'ON' || ctrl.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return { accepted: false, reason: 'PERSONALIZATION_NOT_ACTIVE' };
      }

      const currentEpoch = Number(ctrl.reset_epoch);
      if (options.expectedEpoch !== currentEpoch) {
        await client.query('ROLLBACK');
        return { accepted: false, reason: 'STALE_RESET_EPOCH' };
      }

      if (options.expectedRevision !== Number(ctrl.state_revision)) {
        await client.query('ROLLBACK');
        return { accepted: false, reason: 'STALE_PERSONALIZATION_STATE' };
      }

      const windowBucket = Math.floor(now.getTime() / (5 * 60 * 1000));
      const dedupeKey =
        options.dedupeWindowKey ??
        `${currentEpoch}:${signal.signalType}:${signal.movieId ?? ''}:${signal.cinemaId ?? ''}:${signal.format ?? ''}:${signal.genre ?? ''}:${windowBucket}`;
      const expiresAt = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();

      await client.query(
        `INSERT INTO discovery_signals (
          signal_id, account_id, dedupe_key, signal_epoch, signal_type,
          movie_id, cinema_id, genre, format, minimized_topic, applied_at, created_at, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11::timestamptz, $12::timestamptz)
        ON CONFLICT (account_id, dedupe_key) DO NOTHING`,
        [
          `sig_${randomUUID()}`,
          accountId,
          dedupeKey,
          currentEpoch,
          signal.signalType,
          signal.movieId ?? null,
          signal.cinemaId ?? null,
          signal.genre ?? null,
          signal.format ?? null,
          signal.minimizedTopic ?? null,
          now.toISOString(),
          expiresAt,
        ],
      );

      await client.query('COMMIT');
      return { accepted: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
