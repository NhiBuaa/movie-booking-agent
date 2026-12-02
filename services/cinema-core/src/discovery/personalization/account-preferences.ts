import { createHash } from 'node:crypto';
import type { PersonalizationState } from '@platform/contracts';
import type { Pool } from 'pg';

interface ControlRow {
  account_id: string;
  mode: 'ON' | 'OFF';
  status: 'ACTIVE' | 'OFF' | 'RESET' | 'PENDING_CLOSURE' | 'UNCONFIRMED';
  state_revision: string | number;
  reset_epoch: string | number;
  fence_epoch: string | number;
  last_operation_id?: string | null;
  last_operation_digest?: string | null;
}

interface TasteRow {
  account_id: string;
  reset_epoch: string | number;
  genre_scores: Record<string, number>;
  cinema_scores: Record<string, number>;
  format_scores: Record<string, number>;
  signal_count: number;
}

export function accountScopeMarker(accountId: string): string {
  return `account:${createHash('sha256').update(accountId).digest('hex').slice(0, 16)}`;
}

function topKeys(scores: Record<string, number> | undefined, max = 5): string[] {
  if (!scores) return [];
  return Object.entries(scores)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([k]) => k);
}

export class AccountPreferencesStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async ensureControlRow(accountId: string): Promise<ControlRow> {
    await this.pool.query(
      `INSERT INTO account_discovery_controls (account_id, mode, status, state_revision, reset_epoch, fence_epoch)
       VALUES ($1, 'OFF', 'OFF', 1, 1, 0)
       ON CONFLICT (account_id) DO NOTHING`,
      [accountId],
    );
    const res = await this.pool.query<ControlRow>(
      `SELECT * FROM account_discovery_controls WHERE account_id = $1`,
      [accountId],
    );
    return res.rows[0]!;
  }

  async getState(accountId: string): Promise<
    PersonalizationState & { resetEpoch: number; fenceEpoch: number }
  > {
    const control = await this.ensureControlRow(accountId);
    const tasteRes = await this.pool.query<TasteRow>(
      `SELECT * FROM account_taste_profiles WHERE account_id = $1`,
      [accountId],
    );
    const taste = tasteRes.rows[0];
    const isUsable =
      control.mode === 'ON' &&
      control.status === 'ACTIVE' &&
      (!taste || Number(taste.reset_epoch) === Number(control.reset_epoch));

    return {
      scopeType: 'ACCOUNT',
      scopeMarker: accountScopeMarker(accountId),
      stateRevision: Number(control.state_revision),
      mode: control.mode,
      status: control.status,
      accountStatus:
        control.status === 'PENDING_CLOSURE'
          ? 'PENDING_CLOSURE'
          : control.status === 'UNCONFIRMED'
            ? 'UNCONFIRMED'
            : 'ACTIVE',
      guestLease: null,
      learnedSummary:
        isUsable && taste
          ? {
              preferredGenres: topKeys(taste.genre_scores),
              preferredCinemas: topKeys(taste.cinema_scores),
              preferredFormats: topKeys(taste.format_scores),
              signalCount: Number(taste.signal_count ?? 0),
              retentionDays: 7,
            }
          : {
              preferredGenres: [],
              preferredCinemas: [],
              preferredFormats: [],
              signalCount: 0,
              retentionDays: 7,
            },
      issues: control.status === 'UNCONFIRMED' ? ['PERSONALIZATION_UNCONFIRMED'] : [],
      resetEpoch: Number(control.reset_epoch),
      fenceEpoch: Number(control.fence_epoch),
    };
  }

  async setMode(
    accountId: string,
    mode: 'ON' | 'OFF',
    now: Date = new Date(),
    options: { expectedRevision?: number; operationId?: string } = {},
  ): Promise<PersonalizationState & { resetEpoch: number }> {
    const current = await this.ensureControlRow(accountId);
    if (
      current.status === 'PENDING_CLOSURE' ||
      current.status === 'UNCONFIRMED'
    ) {
      const err = new Error('ACCOUNT_PERSONALIZATION_RESTRICTED') as Error & {
        statusCode?: number;
        code?: string;
      };
      err.statusCode = 403;
      err.code = 'ACCOUNT_PERSONALIZATION_RESTRICTED';
      throw err;
    }

    const digest = `mode:${mode}`;
    if (
      options.operationId &&
      current.last_operation_id === options.operationId
    ) {
      if (current.last_operation_digest === digest) {
        return this.getState(accountId);
      }
      const conflict = new Error('IDEMPOTENCY_OPERATION_CONFLICT') as Error & {
        statusCode?: number;
        code?: string;
      };
      conflict.statusCode = 409;
      conflict.code = 'REVISION_CONFLICT';
      throw conflict;
    }

    const currentRev = Number(current.state_revision);
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== currentRev
    ) {
      const conflict = new Error('REVISION_CONFLICT') as Error & {
        statusCode?: number;
        code?: string;
      };
      conflict.statusCode = 409;
      conflict.code = 'REVISION_CONFLICT';
      throw conflict;
    }

    const nextStatus = mode === 'ON' ? 'ACTIVE' : 'OFF';
    const up = await this.pool.query(
      `UPDATE account_discovery_controls
       SET mode = $2,
           status = $3,
           state_revision = state_revision + 1,
           last_operation_id = COALESCE($5, last_operation_id),
           last_operation_digest = COALESCE($6, last_operation_digest),
           updated_at = $4::timestamptz
       WHERE account_id = $1 AND state_revision = $7`,
      [
        accountId,
        mode,
        nextStatus,
        now.toISOString(),
        options.operationId ?? null,
        options.operationId ? digest : null,
        currentRev,
      ],
    );
    if ((up.rowCount ?? 0) === 0) {
      const conflict = new Error('REVISION_CONFLICT') as Error & {
        statusCode?: number;
        code?: string;
      };
      conflict.statusCode = 409;
      conflict.code = 'REVISION_CONFLICT';
      throw conflict;
    }

    return this.getState(accountId);
  }
}
