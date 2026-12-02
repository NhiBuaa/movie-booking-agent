import type {
  MovieRatingSummary,
  PublicReviewDto,
  PublicReviewsPage,
} from '@platform/contracts';
import type { Pool } from 'pg';

interface ReviewRow {
  review_id: string;
  movie_id: string;
  author_display_name: string;
  rating: number;
  title: string | null;
  body: string;
  has_spoiler: boolean;
  spoiler_label: string | null;
  is_verified_ticket: boolean;
  published_at: Date | string;
  updated_at: Date | string;
}

export class CommunityPublicReviewsRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async checkReady(): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM reviews LIMIT 1');
    return res.rowCount !== null;
  }

  async getRatingSummaryBatch(
    movieIds: readonly string[],
  ): Promise<Record<string, MovieRatingSummary>> {
    const result: Record<string, MovieRatingSummary> = {};
    for (const id of movieIds) {
      result[id] = {
        averageScore: null,
        totalReviews: 0,
        sourceStatus: 'AVAILABLE',
      };
    }
    if (movieIds.length === 0) return result;

    const res = await this.pool.query<{
      movie_id: string;
      average_score: string | number | null;
      total_reviews: number | string;
    }>(
      `
      SELECT
        movie_id,
        ROUND(AVG(rating)::numeric, 1) AS average_score,
        COUNT(*)::int AS total_reviews
      FROM reviews
      WHERE movie_id = ANY($1::text[])
        AND status = 'PUBLISHED'
        AND deleted_at IS NULL
      GROUP BY movie_id
      `,
      [movieIds],
    );

    for (const row of res.rows) {
      const total = Number(row.total_reviews ?? 0);
      const parsedAvg =
        total > 0 && row.average_score !== null
          ? Number(Number(row.average_score).toFixed(1))
          : null;
      result[row.movie_id] = {
        averageScore: parsedAvg,
        totalReviews: total,
        sourceStatus: 'AVAILABLE',
      };
    }

    return result;
  }

  async listMovieReviews(
    movieId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<PublicReviewsPage> {
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
    const offset = Math.max(options.offset ?? 0, 0);

    const summaries = await this.getRatingSummaryBatch([movieId]);
    const ratingSummary = summaries[movieId] ?? {
      averageScore: null,
      totalReviews: 0,
      sourceStatus: 'AVAILABLE',
    };

    const res = await this.pool.query<ReviewRow>(
      `
      SELECT review_id, movie_id, author_display_name, rating, title, body,
             has_spoiler, spoiler_label, is_verified_ticket, published_at, updated_at
      FROM reviews
      WHERE movie_id = $1
        AND status = 'PUBLISHED'
        AND deleted_at IS NULL
      ORDER BY published_at DESC, review_id ASC
      LIMIT $2 OFFSET $3
      `,
      [movieId, limit + 1, offset],
    );

    const hasMore = res.rows.length > limit;
    const rows = res.rows.slice(0, limit);

    const reviews: PublicReviewDto[] = rows.map((r) => ({
      reviewId: r.review_id,
      movieId: r.movie_id,
      authorDisplayName: r.author_display_name,
      rating: Number(r.rating),
      ...(r.title ? { title: r.title } : {}),
      body: r.body,
      hasSpoiler: Boolean(r.has_spoiler),
      ...(r.spoiler_label ? { spoilerLabel: r.spoiler_label } : {}),
      isVerifiedTicket: Boolean(r.is_verified_ticket),
      publishedAt:
        r.published_at instanceof Date
          ? r.published_at.toISOString()
          : new Date(r.published_at).toISOString(),
      updatedAt:
        r.updated_at instanceof Date
          ? r.updated_at.toISOString()
          : new Date(r.updated_at).toISOString(),
    }));

    return {
      movieId,
      ratingSummary,
      reviews,
      nextCursor: hasMore ? String(offset + limit) : null,
      sourceStatus: 'AVAILABLE',
    };
  }
}
