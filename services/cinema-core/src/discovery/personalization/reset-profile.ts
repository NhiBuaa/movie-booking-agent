import { randomUUID } from 'node:crypto';
import type { PersonalizationState } from '@platform/contracts';
import type { Pool } from 'pg';
import { accountScopeMarker } from './account-preferences.ts';

export class ResetProfileService {
  private readonly pool: Pool;
  private readonly fencePool?: Pool;

  constructor(pool: Pool, fencePool?: Pool) {
    this.pool = pool;
    this.fencePool = fencePool;
  }

  async resetAccountProfile(
    accountId: string,
    now: Date = new Date(),
    options: { expectedRevision?: number; operationId?: string } = {},
  ): Promise<PersonalizationState & { resetEpoch: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const curRes = await client.query<{
        state_revision: string | number;
        last_operation_id?: string | null;
        last_operation_digest?: string | null;
      }>(
        `SELECT state_revision, last_operation_id, last_operation_digest
         FROM account_discovery_controls
         WHERE account_id = $1
         FOR UPDATE`,
        [accountId],
      );
      const currentRow = curRes.rows[0];
      const currentRev = currentRow ? Number(currentRow.state_revision) : 0;

      if (
        currentRow &&
        options.operationId &&
        currentRow.last_operation_id === options.operationId
      ) {
        if (currentRow.last_operation_digest === 'reset') {
          await client.query('ROLLBACK');
          const after = await this.pool.query<{
            mode: 'ON' | 'OFF';
            status: 'ACTIVE' | 'OFF' | 'RESET' | 'PENDING_CLOSURE' | 'UNCONFIRMED';
            state_revision: string | number;
            reset_epoch: string | number;
          }>(
            `SELECT mode, status, state_revision, reset_epoch FROM account_discovery_controls WHERE account_id = $1`,
            [accountId],
          );
          const row = after.rows[0]!;
          return {
            scopeType: 'ACCOUNT',
            scopeMarker: accountScopeMarker(accountId),
            stateRevision: Number(row.state_revision),
            mode: row.mode,
            status: row.status,
            guestLease: null,
            learnedSummary: {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
              retentionDays: 7,
            },
            issues: [],
            resetEpoch: Number(row.reset_epoch),
          };
        }
        await client.query('ROLLBACK');
        const conflict = new Error('IDEMPOTENCY_OPERATION_CONFLICT') as Error & {
          statusCode?: number;
          code?: string;
        };
        conflict.statusCode = 409;
        conflict.code = 'REVISION_CONFLICT';
        throw conflict;
      }

      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== currentRev
      ) {
        await client.query('ROLLBACK');
        const conflict = new Error('REVISION_CONFLICT') as Error & {
          statusCode?: number;
          code?: string;
        };
        conflict.statusCode = 409;
        conflict.code = 'REVISION_CONFLICT';
        throw conflict;
      }

      await client.query(
        `INSERT INTO account_discovery_controls (
           account_id, mode, status, state_revision, reset_epoch, last_operation_id, last_operation_digest
         )
         VALUES ($1, 'OFF', 'RESET', 1, 2, $3, $4)
         ON CONFLICT (account_id) DO UPDATE
         SET reset_epoch = account_discovery_controls.reset_epoch + 1,
             state_revision = account_discovery_controls.state_revision + 1,
             last_operation_id = COALESCE($3, account_discovery_controls.last_operation_id),
             last_operation_digest = COALESCE($4, account_discovery_controls.last_operation_digest),
             status = CASE
               WHEN account_discovery_controls.status IN ('PENDING_CLOSURE', 'UNCONFIRMED')
               THEN account_discovery_controls.status
               WHEN account_discovery_controls.mode = 'ON' THEN 'ACTIVE'
               ELSE 'RESET'
             END,
             updated_at = $2::timestamptz`,
        [
          accountId,
          now.toISOString(),
          options.operationId ?? null,
          options.operationId ? 'reset' : null,
        ],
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

      const cleanupId = `cln_${randomUUID()}`;
      await client.query(
        `INSERT INTO personalization_cleanups (
          cleanup_id, account_id, reason, fence_epoch, status, created_at, completed_at
        ) VALUES ($1, $2, 'USER_RESET', $3, 'COMPLETED', $4::timestamptz, $4::timestamptz)`,
        [cleanupId, accountId, nextEpoch, now.toISOString()],
      );

      if (this.fencePool) {
        await this.fencePool.query(`
          CREATE TABLE IF NOT EXISTS account_reset_fences (
            account_id TEXT PRIMARY KEY,
            reset_epoch BIGINT NOT NULL DEFAULT 1,
            cleanup_id TEXT NOT NULL,
            reset_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
        await this.fencePool.query(
          `INSERT INTO account_reset_fences (account_id, reset_epoch, cleanup_id, reset_at)
           VALUES ($1, $2, $3, $4::timestamptz)
           ON CONFLICT (account_id) DO UPDATE
           SET reset_epoch = GREATEST(account_reset_fences.reset_epoch, EXCLUDED.reset_epoch),
               cleanup_id = EXCLUDED.cleanup_id,
               reset_at = EXCLUDED.reset_at`,
          [accountId, nextEpoch, cleanupId, now.toISOString()],
        );
      }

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
