import type { Pool } from 'pg';

/**
 * Incrementally folds unapplied active signals into account_taste_profiles so derived profile scores
 * are preserved permanently across 7-day raw signal expiry and >30-day inactivity (FR-012 / US4.4 / US4.7).
 */
export class LearnProfileService {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async aggregatePendingForAccount(
    accountId: string,
    now: Date = new Date(),
  ): Promise<{ updated: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const ctrlRes = await client.query<{
        mode: 'ON' | 'OFF';
        status: string;
        reset_epoch: string | number;
      }>(
        `SELECT mode, status, reset_epoch
         FROM account_discovery_controls
         WHERE account_id = $1
         FOR UPDATE`,
        [accountId],
      );
      const ctrl = ctrlRes.rows[0];
      if (!ctrl || ctrl.mode !== 'ON' || ctrl.status !== 'ACTIVE') {
        await client.query('ROLLBACK');
        return { updated: false };
      }

      const currentEpoch = Number(ctrl.reset_epoch);
      const sigRes = await client.query<{
        signal_id: string;
        genre: string | null;
        cinema_id: string | null;
        format: string | null;
      }>(
        `SELECT signal_id, genre, cinema_id, format
         FROM discovery_signals
         WHERE account_id = $1
           AND signal_epoch = $2
           AND applied_at IS NULL
           AND expires_at > $3::timestamptz
         FOR UPDATE`,
        [accountId, currentEpoch, now.toISOString()],
      );

      if (sigRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return { updated: false };
      }

      const existingRes = await client.query<{
        reset_epoch: string | number;
        genre_scores: Record<string, number>;
        cinema_scores: Record<string, number>;
        format_scores: Record<string, number>;
        signal_count: number;
      }>(
        `SELECT reset_epoch, genre_scores, cinema_scores, format_scores, signal_count
         FROM account_taste_profiles
         WHERE account_id = $1
         FOR UPDATE`,
        [accountId],
      );

      const existing = existingRes.rows[0];
      const sameEpoch = existing && Number(existing.reset_epoch) === currentEpoch;
      const genres: Record<string, number> = sameEpoch ? { ...existing.genre_scores } : {};
      const cinemas: Record<string, number> = sameEpoch ? { ...existing.cinema_scores } : {};
      const formats: Record<string, number> = sameEpoch ? { ...existing.format_scores } : {};
      let signalCount = sameEpoch ? Number(existing.signal_count ?? 0) : 0;

      const appliedIds: string[] = [];
      for (const s of sigRes.rows) {
        if (s.genre) genres[s.genre] = (genres[s.genre] ?? 0) + 1;
        if (s.cinema_id) cinemas[s.cinema_id] = (cinemas[s.cinema_id] ?? 0) + 1;
        if (s.format) formats[s.format] = (formats[s.format] ?? 0) + 1;
        signalCount += 1;
        appliedIds.push(s.signal_id);
      }

      const up = await client.query(
        `INSERT INTO account_taste_profiles (
          account_id, reset_epoch, genre_scores, cinema_scores, format_scores, signal_count, updated_at
        ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7::timestamptz)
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
          signalCount,
          now.toISOString(),
        ],
      );

      await client.query(
        `UPDATE discovery_signals
         SET applied_at = $2::timestamptz
         WHERE signal_id = ANY($1::text[])`,
        [appliedIds, now.toISOString()],
      );

      await client.query('COMMIT');
      return { updated: (up.rowCount ?? 0) > 0 };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
