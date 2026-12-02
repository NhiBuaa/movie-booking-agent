import { randomUUID } from 'node:crypto';
import {
  AccountLifecycleEventSchema,
  type PersonalizationState,
} from '@platform/contracts';
import type { Pool } from 'pg';
import { accountScopeMarker } from './account-preferences.ts';

export class PurgeExpiredService {
  private readonly corePool: Pool;
  private readonly fencePool?: Pool;
  private readonly fenceSchema: string;

  constructor(
    corePool: Pool,
    fencePool?: Pool,
    options: { fenceSchema?: string } = {},
  ) {
    this.corePool = corePool;
    this.fencePool = fencePool;
    this.fenceSchema = options.fenceSchema ?? 'public';
  }

  private get fenceTable(): string {
    return `${this.fenceSchema}.account_deletion_fences`;
  }

  private get resetFenceTable(): string {
    return `${this.fenceSchema}.account_reset_fences`;
  }

  async purgeExpiredSignals(now: Date = new Date()): Promise<number> {
    const res = await this.corePool.query(
      `DELETE FROM discovery_signals WHERE expires_at <= $1::timestamptz`,
      [now.toISOString()],
    );
    return res.rowCount ?? 0;
  }

  /**
   * Handles A-07 deletion / lock lifecycle events.
   * Updates the external recovery-fence authority BEFORE purging Core PG profiles.
   */
  async handleAccountLifecycleEvent(rawEvent: unknown): Promise<{
    accountId: string;
    status: string;
  }> {
    const event = AccountLifecycleEventSchema.parse(rawEvent);
    const nowIso = event.occurredAt;

    if (this.fencePool) {
      const fenceState =
        event.eventType === 'ACCOUNT_DELETION_CANCELLED'
          ? 'CANCELLED'
          : event.eventType === 'ACCOUNT_DELETED'
            ? 'DELETED'
            : 'PENDING_CLOSURE';
      await this.fencePool.query(
        `INSERT INTO ${this.fenceTable} (
          account_id, deletion_requested_at, effective_after, fence_epoch, state, evidence_digest, updated_at
        ) VALUES ($1, $2::timestamptz, $2::timestamptz, $3, $4, $5, NOW())
        ON CONFLICT (account_id) DO UPDATE
        SET fence_epoch = GREATEST(${this.fenceTable}.fence_epoch, EXCLUDED.fence_epoch),
            state = EXCLUDED.state,
            evidence_digest = EXCLUDED.evidence_digest,
            updated_at = NOW()`,
        [
          event.accountId,
          nowIso,
          event.fenceEpoch,
          fenceState,
          event.evidenceDigest,
        ],
      );
    }

    if (event.eventType === 'ACCOUNT_DELETION_CANCELLED') {
      const reconciled = await this.reconcileAgainstExternalFence(event.accountId);
      return { accountId: event.accountId, status: reconciled.status };
    }

    const client = await this.corePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO account_discovery_controls (
          account_id, mode, status, state_revision, reset_epoch, fence_epoch, updated_at
        ) VALUES ($1, 'OFF', 'PENDING_CLOSURE', 1, 2, $2, NOW())
        ON CONFLICT (account_id) DO UPDATE
        SET mode = 'OFF',
            status = 'PENDING_CLOSURE',
            state_revision = account_discovery_controls.state_revision + 1,
            reset_epoch = account_discovery_controls.reset_epoch + 1,
            fence_epoch = GREATEST(account_discovery_controls.fence_epoch, EXCLUDED.fence_epoch),
            updated_at = NOW()`,
        [event.accountId, event.fenceEpoch],
      );
      await client.query(`DELETE FROM discovery_signals WHERE account_id = $1`, [
        event.accountId,
      ]);
      await client.query(
        `DELETE FROM account_taste_profiles WHERE account_id = $1`,
        [event.accountId],
      );
      await client.query(
        `INSERT INTO personalization_cleanups (
          cleanup_id, account_id, reason, fence_epoch, status, created_at, completed_at
        ) VALUES ($1, $2, $3, $4, 'COMPLETED', NOW(), NOW())`,
        [`cln_${randomUUID()}`, event.accountId, event.eventType, event.fenceEpoch],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    return { accountId: event.accountId, status: 'PENDING_CLOSURE' };
  }

  /**
   * Reconciles restored/active account control against the external fence store
   * outside the Core PG backup volume. Fails closed to UNCONFIRMED on any mismatch, outage,
   * or explicit operational recovery-lock mode (`D01_RECOVERY_UNCONFIRMED=true`).
   */
  async reconcileAgainstExternalFence(
    accountId: string,
  ): Promise<PersonalizationState> {
    if (process.env.D01_RECOVERY_UNCONFIRMED === 'true') {
      return this.markUnconfirmed(accountId, 'RECOVERY_PROCEDURE_LOCK');
    }

    if (!this.fencePool) {
      return this.markUnconfirmed(accountId, 'EXTERNAL_FENCE_UNCONFIGURED');
    }

    let fenceRow:
      | { fence_epoch: string | number; state: string }
      | undefined;
    let resetFenceEpoch = 0;
    try {
      const fRes = await this.fencePool.query<{
        fence_epoch: string | number;
        state: string;
      }>(`SELECT fence_epoch, state FROM ${this.fenceTable} WHERE account_id = $1`, [
        accountId,
      ]);
      fenceRow = fRes.rows[0];

      const resetTableExists = await this.fencePool.query<{ exists: boolean }>(
        `SELECT to_regclass($1) IS NOT NULL AS exists`,
        [this.resetFenceTable],
      );
      if (resetTableExists.rows[0]?.exists) {
        const rfRes = await this.fencePool.query<{ reset_epoch: string | number }>(
          `SELECT reset_epoch FROM ${this.resetFenceTable} WHERE account_id = $1`,
          [accountId],
        );
        resetFenceEpoch = rfRes.rows[0] ? Number(rfRes.rows[0].reset_epoch) : 0;
      }
    } catch {
      return this.markUnconfirmed(accountId, 'EXTERNAL_FENCE_UNREACHABLE');
    }

    const cRes = await this.corePool.query<{
      fence_epoch: string | number;
      reset_epoch: string | number;
      mode: 'ON' | 'OFF';
      status: 'ACTIVE' | 'OFF' | 'RESET' | 'PENDING_CLOSURE' | 'UNCONFIRMED';
      state_revision: string | number;
    }>(
      `SELECT fence_epoch, reset_epoch, mode, status, state_revision FROM account_discovery_controls WHERE account_id = $1`,
      [accountId],
    );
    const coreRow = cRes.rows[0];

    if (
      fenceRow &&
      (fenceRow.state === 'PENDING_CLOSURE' ||
        fenceRow.state === 'DELETED' ||
        !coreRow ||
        Number(coreRow.fence_epoch) < Number(fenceRow.fence_epoch))
    ) {
      return this.markUnconfirmed(accountId, 'FENCE_EPOCH_MISMATCH_AFTER_RESTORE');
    }

    if (resetFenceEpoch > 0 && (!coreRow || Number(coreRow.reset_epoch) < resetFenceEpoch)) {
      return this.markUnconfirmed(accountId, 'RESET_EPOCH_MISMATCH_AFTER_RESTORE');
    }

    if (coreRow?.status === 'UNCONFIRMED') {
      return {
        scopeType: 'ACCOUNT',
        scopeMarker: accountScopeMarker(accountId),
        stateRevision: Number(coreRow.state_revision),
        mode: 'OFF',
        status: 'UNCONFIRMED',
        accountStatus: 'UNCONFIRMED',
        guestLease: null,
        learnedSummary: {
          preferredGenres: [],
          preferredCinemas: [],
          preferredFormats: [],
          signalCount: 0,
          retentionDays: 7,
        },
        issues: ['PERSONALIZATION_UNCONFIRMED'],
      };
    }

    return {
      scopeType: 'ACCOUNT',
      scopeMarker: accountScopeMarker(accountId),
      stateRevision: Number(coreRow?.state_revision ?? 1),
      mode: coreRow?.mode ?? 'OFF',
      status: coreRow?.status ?? 'OFF',
      guestLease: null,
      learnedSummary: {
        preferredGenres: [],
        preferredCinemas: [],
        preferredFormats: [],
        signalCount: 0,
        retentionDays: 7,
      },
      issues: [],
    };
  }

  private async markUnconfirmed(
    accountId: string,
    reason: string,
  ): Promise<PersonalizationState> {
    const client = await this.corePool.connect();
    let rev = 1;
    try {
      await client.query('BEGIN');
      const upRes = await client.query<{ state_revision: string | number }>(
        `INSERT INTO account_discovery_controls (
          account_id, mode, status, state_revision, reset_epoch, updated_at
        ) VALUES ($1, 'OFF', 'UNCONFIRMED', 1, 2, NOW())
        ON CONFLICT (account_id) DO UPDATE
        SET mode = 'OFF',
            status = 'UNCONFIRMED',
            state_revision = account_discovery_controls.state_revision + 1,
            reset_epoch = account_discovery_controls.reset_epoch + 1,
            updated_at = NOW()
        RETURNING state_revision`,
        [accountId],
      );
      rev = Number(upRes.rows[0]?.state_revision ?? 1);
      await client.query(`DELETE FROM discovery_signals WHERE account_id = $1`, [
        accountId,
      ]);
      await client.query(
        `DELETE FROM account_taste_profiles WHERE account_id = $1`,
        [accountId],
      );
      await client.query(
        `INSERT INTO personalization_cleanups (
          cleanup_id, account_id, reason, fence_epoch, status, created_at
        ) VALUES ($1, $2, $3, 0, 'UNCONFIRMED', NOW())`,
        [`cln_${randomUUID()}`, accountId, reason],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    return {
      scopeType: 'ACCOUNT',
      scopeMarker: accountScopeMarker(accountId),
      stateRevision: rev,
      mode: 'OFF',
      status: 'UNCONFIRMED',
      accountStatus: 'UNCONFIRMED',
      guestLease: null,
      learnedSummary: {
        preferredGenres: [],
        preferredCinemas: [],
        preferredFormats: [],
        signalCount: 0,
        retentionDays: 7,
      },
      issues: ['PERSONALIZATION_UNCONFIRMED', 'PERSONALIZATION_UNAVAILABLE'],
    };
  }
}
