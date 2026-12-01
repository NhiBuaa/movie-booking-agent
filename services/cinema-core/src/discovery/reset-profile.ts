import { randomUUID } from 'node:crypto';
import type { PersonalizationState } from '@platform/contracts';
import type { Pool } from 'pg';
import { accountScopeMarker } from './account-preferences.ts';

export class ResetProfileService {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async resetAccountProfile(
    accountId: string,
    now: Date = new Date(),
  ): Promise<PersonalizationState & { resetEpoch: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO account_discovery_controls (account_id, mode, status, state_revision, reset_epoch)
         VALUES ($1, 'OFF', 'RESET', 1, 2)
         ON CONFLICT (account_id) DO UPDATE
         SET reset_epoch = account_discovery_controls.reset_epoch + 1,
             state_revision = account_discovery_controls.state_revision + 1,
             status = CASE
               WHEN account_discovery_controls.status IN ('PENDING_CLOSURE', 'UNCONFIRMED')
               THEN account_discovery_controls.status
               WHEN account_discovery_controls.mode = 'ON' THEN 'ACTIVE'
               ELSE 'RESET'
             END,
             updated_at = $2::timestamptz`,
        [accountId, now.toISOString()],
      );

      const ctrlRes = await client.query<{
        mode: 'ON' | 'OFF';
        status: 'ACTIVE' | 'OFF' | 'RESET' | 'PENDING_CLOSURE' | 'UNCONFIRMED';
        state_revision: string | number;
        reset_epoch: string | number;
      }>(
        `SELECT mode, status, state_revision, reset_epoch FROM account_discovery_controls WHERE account_id = $1`,
        [accountId],
      );
      const ctrl = ctrlRes.rows[0]!;
      const nextEpoch = Number(ctrl.reset_epoch);

      await client.query(`DELETE FROM discovery_signals WHERE account_id = $1`, [
        accountId,
      ]);

      await client.query(
        `INSERT INTO account_taste_profiles (
          account_id, reset_epoch, genre_scores, cinema_scores, format_scores, signal_count, updated_at
        ) VALUES ($1, $2, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, $3::timestamptz)
        ON CONFLICT (account_id) DO UPDATE
        SET reset_epoch = EXCLUDED.reset_epoch,
            genre_scores = '{}'::jsonb,
            cinema_scores = '{}'::jsonb,
            format_scores = '{}'::jsonb,
            signal_count = 0,
            updated_at = EXCLUDED.updated_at`,
        [accountId, nextEpoch, now.toISOString()],
      );

      await client.query(
        `INSERT INTO personalization_cleanups (
          cleanup_id, account_id, reason, fence_epoch, status, created_at, completed_at
        ) VALUES ($1, $2, 'USER_RESET', $3, 'COMPLETED', $4::timestamptz, $4::timestamptz)`,
        [`cln_${randomUUID()}`, accountId, nextEpoch, now.toISOString()],
      );

      await client.query('COMMIT');

      return {
        scopeType: 'ACCOUNT',
        scopeMarker: accountScopeMarker(accountId),
        stateRevision: Number(ctrl.state_revision),
        mode: ctrl.mode,
        status: ctrl.status,
        guestLease: null,
        learnedSummary: {
          preferredGenres: [],
          preferredCinemas: [],
          preferredFormats: [],
          signalCount: 0,
          retentionDays: 7,
        },
        issues: [],
        resetEpoch: nextEpoch,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
