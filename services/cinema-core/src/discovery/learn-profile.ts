import type { Pool } from 'pg';

export class LearnProfileService {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async aggregatePendingForAccount(
    accountId: string,
    now: Date = new Date(),
  ): Promise<{ updated: boolean }> {
    const ctrlRes = await this.pool.query<{
      mode: 'ON' | 'OFF';
      status: string;
      reset_epoch: string | number;
    }>(
      `SELECT mode, status, reset_epoch FROM account_discovery_controls WHERE account_id = $1`,
      [accountId],
    );
    const ctrl = ctrlRes.rows[0];
    if (!ctrl || ctrl.mode !== 'ON' || ctrl.status !== 'ACTIVE') {
      return { updated: false };
    }

    const currentEpoch = Number(ctrl.reset_epoch);
    const sigRes = await this.pool.query<{
      genre: string | null;
      cinema_id: string | null;
      format: string | null;
    }>(
      `SELECT genre, cinema_id, format
       FROM discovery_signals
       WHERE account_id = $1
         AND signal_epoch = $2
         AND expires_at > $3::timestamptz`,
      [accountId, currentEpoch, now.toISOString()],
    );

    const genres: Record<string, number> = {};
    const cinemas: Record<string, number> = {};
    const formats: Record<string, number> = {};
    for (const s of sigRes.rows) {
      if (s.genre) genres[s.genre] = (genres[s.genre] ?? 0) + 1;
      if (s.cinema_id) cinemas[s.cinema_id] = (cinemas[s.cinema_id] ?? 0) + 1;
      if (s.format) formats[s.format] = (formats[s.format] ?? 0) + 1;
    }

    // Re-check epoch cleanly inside conditional write so concurrent reset wins!
    const up = await this.pool.query(
      `INSERT INTO account_taste_profiles (
        account_id, reset_epoch, genre_scores, cinema_scores, format_scores, signal_count, updated_at
      )
      SELECT $1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7::timestamptz
      WHERE EXISTS (
        SELECT 1 FROM account_discovery_controls
        WHERE account_id = $1 AND mode = 'ON' AND status = 'ACTIVE' AND reset_epoch = $2
      )
      ON CONFLICT (account_id) DO UPDATE
      SET reset_epoch = EXCLUDED.reset_epoch,
          genre_scores = EXCLUDED.genre_scores,
          cinema_scores = EXCLUDED.cinema_scores,
          format_scores = EXCLUDED.format_scores,
          signal_count = EXCLUDED.signal_count,
          updated_at = EXCLUDED.updated_at
      WHERE account_taste_profiles.reset_epoch <= EXCLUDED.reset_epoch`,
      [
        accountId,
        currentEpoch,
        JSON.stringify(genres),
        JSON.stringify(cinemas),
        JSON.stringify(formats),
        sigRes.rows.length,
        now.toISOString(),
      ],
    );

    return { updated: (up.rowCount ?? 0) > 0 };
  }
}
