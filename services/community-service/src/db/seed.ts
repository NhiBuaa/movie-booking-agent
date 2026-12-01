import type { Pool, PoolClient } from 'pg';

export async function recomputeMovieRatingSummaries(
  client: PoolClient,
  movieIds: readonly string[],
): Promise<void> {
  for (const movieId of movieIds) {
    await client.query(
      `
      INSERT INTO movie_rating_summaries (movie_id, average_score, total_reviews, updated_at)
      SELECT
        $1::text,
        CASE WHEN COUNT(*) > 0 THEN ROUND(AVG(rating)::numeric, 1) ELSE NULL END,
        COUNT(*)::int,
        NOW()
      FROM reviews
      WHERE movie_id = $1 AND status = 'PUBLISHED' AND deleted_at IS NULL
      ON CONFLICT (movie_id) DO UPDATE
      SET average_score = EXCLUDED.average_score,
          total_reviews = EXCLUDED.total_reviews,
          updated_at = NOW()
      `,
      [movieId],
    );
  }
}

export async function seedCommunityDiscoveryFixtures(pool: Pool): Promise<void> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    const reviews = [
      {
        reviewId: 'rev_ctch_01',
        movieId: 'mov_chuyen_tau_cuoi_he',
        authorDisplayName: 'Hoàng Nam',
        rating: 5,
        title: 'Âm thanh IMAX Laser quá ấn tượng',
        body: 'Phần hòa âm trên toa tàu và góc máy ven biển tạo cảm giác điện ảnh trọn vẹn từ đầu tới cuối.',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: true,
        status: 'PUBLISHED',
        publishedAt: '2026-11-28T14:20:00Z',
        deletedAt: null,
      },
      {
        reviewId: 'rev_ctch_02',
        movieId: 'mov_chuyen_tau_cuoi_he',
        authorDisplayName: 'Thùy Linh',
        rating: 4,
        title: 'Nhịp phim chậm rãi sâu lắng',
        body: 'Nửa đầu kể chuyện nhẹ nhàng, diễn xuất tự nhiên, rất hợp xem vào suất tối muộn.',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: true,
        status: 'PUBLISHED',
        publishedAt: '2026-11-29T18:05:00Z',
        deletedAt: null,
      },
      {
        reviewId: 'rev_ctch_03_spoiler',
        movieId: 'mov_chuyen_tau_cuoi_he',
        authorDisplayName: 'Quốc Khánh',
        rating: 5,
        title: 'Phân tích đoạn kết ở nhà ga',
        body: 'Cảnh kết trên sân ga tiết lộ bức thư vốn được gửi từ 5 năm trước làm cả rạp lặng đi.',
        hasSpoiler: true,
        spoilerLabel: 'Tiết lộ chi tiết đoạn kết phim',
        isVerifiedTicket: true,
        status: 'PUBLISHED',
        publishedAt: '2026-11-30T11:30:00Z',
        deletedAt: null,
      },
      {
        reviewId: 'rev_ctch_hidden_04',
        movieId: 'mov_chuyen_tau_cuoi_he',
        authorDisplayName: 'HIDDEN_USER',
        rating: 1,
        title: 'HIDDEN',
        body: 'HIDDEN review excluded from calculation',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: false,
        status: 'HIDDEN',
        publishedAt: '2026-11-30T12:00:00Z',
        deletedAt: null,
      },
      {
        reviewId: 'rev_ctch_deleted_05',
        movieId: 'mov_chuyen_tau_cuoi_he',
        authorDisplayName: 'DELETED_USER',
        rating: 1,
        title: 'REMOVED',
        body: 'Deleted review excluded from calculation',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: false,
        status: 'PUBLISHED',
        publishedAt: '2026-11-30T12:10:00Z',
        deletedAt: '2026-11-30T13:00:00Z',
      },
      {
        reviewId: 'rev_tpkn_01',
        movieId: 'mov_thanh_pho_khong_ngu',
        authorDisplayName: 'Minh Triết',
        rating: 5,
        title: 'Hình ảnh cyberpunk hiếm có',
        body: 'Nhịp truy đuổi ban đêm dồn dập và khung hình neon rất mãn nhãn.',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: true,
        status: 'PUBLISHED',
        publishedAt: '2026-11-29T20:10:00Z',
        deletedAt: null,
      },
      {
        reviewId: 'rev_mnodl_01',
        movieId: 'mov_mot_ngay_o_da_lat',
        authorDisplayName: 'Lan Anh',
        rating: 4,
        title: 'Nhẹ nhàng, ấm áp',
        body: 'Thoại tự nhiên và bối cảnh đồi thông rất chữa lành.',
        hasSpoiler: false,
        spoilerLabel: null,
        isVerifiedTicket: false,
        status: 'PUBLISHED',
        publishedAt: '2026-11-27T09:15:00Z',
        deletedAt: null,
      },
    ];

    for (const r of reviews) {
      await client.query(
        `INSERT INTO reviews (
          review_id, movie_id, author_display_name, rating, title, body,
          has_spoiler, spoiler_label, is_verified_ticket, status, published_at, deleted_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)
        ON CONFLICT (review_id) DO NOTHING`,
        [
          r.reviewId,
          r.movieId,
          r.authorDisplayName,
          r.rating,
          r.title,
          r.body,
          r.hasSpoiler,
          r.spoilerLabel,
          r.isVerifiedTicket,
          r.status,
          r.publishedAt,
          r.deletedAt,
        ],
      );
    }

    await recomputeMovieRatingSummaries(client, [
      'mov_chuyen_tau_cuoi_he',
      'mov_thanh_pho_khong_ngu',
      'mov_mot_ngay_o_da_lat',
      'mov_ben_kia_bau_troi',
      'mov_soi_nang_cuoi_ngay',
    ]);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
