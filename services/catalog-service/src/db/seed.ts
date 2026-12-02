import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeVietnameseText } from '../discovery/text-normalize.ts';

interface SeedMovie {
  movieId: string;
  slug: string;
  title: string;
  originalTitle?: string;
  synopsis: string;
  durationMinutes: number;
  ageRating: string;
  releaseStatus: 'NOW_SHOWING' | 'COMING_SOON' | 'ENDED' | 'UNPUBLISHED';
  releaseDate: string;
  director: string;
  castNames: string[];
  language: string;
  subtitles: string;
  posterUrl: string;
  backdropUrl: string;
  isPublished: boolean;
  genres: string[];
  formats: string[];
  aliases: string[];
  media: Array<{
    mediaId: string;
    mediaType: 'TRAILER' | 'TEASER' | 'POSTER' | 'STILL' | 'BACKDROP';
    title: string;
    url: string;
    thumbnailUrl?: string;
    durationSeconds?: number;
    aspectRatio?: string;
    sortOrder: number;
  }>;
}

const SEED_MOVIES: SeedMovie[] = [
  {
    movieId: 'mov_chuyen_tau_cuoi_he',
    slug: 'chuyen-tau-cuoi-he',
    title: 'Chuyến tàu cuối hè',
    originalTitle: 'The Last Summer Train',
    synopsis:
      'Một nhạc công trẻ tìm lại ký ức bị đánh mất trên chuyến tàu đêm xuyên qua những nhà ga ven biển cuối mùa hạ.',
    durationMinutes: 118,
    ageRating: 'T13',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-01',
    director: 'Trần Nhật Minh',
    castNames: ['Minh Khuê', 'Gia Bảo', 'Lan Phương'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_chuyen_tau_cuoi_he.png',
    backdropUrl: '/images/artworks/backdrop_chuyen_tau_cuoi_he.png',
    isPublished: true,
    genres: ['Tâm lý', 'Âm nhạc'],
    formats: ['2D', 'IMAX', 'IMAX Laser', 'Dolby Atmos'],
    aliases: [
      'Chuyen tau cuoi he',
      'Last Summer Train',
      'Chuyến tàu đêm',
      'Chuyen tau dem',
    ],
    media: [
      {
        mediaId: 'med_ctch_trailer_1',
        mediaType: 'TRAILER',
        title: 'Trailer chính thức — Chuyến tàu cuối hè',
        url: '/images/artworks/backdrop_chuyen_tau_cuoi_he.png',
        thumbnailUrl: '/images/artworks/backdrop_chuyen_tau_cuoi_he.png',
        durationSeconds: 142,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
      {
        mediaId: 'med_ctch_teaser_1',
        mediaType: 'TEASER',
        title: 'Teaser sân ga lúc nửa đêm',
        url: '/images/artworks/train-chuyen-tau-cuoi-he.png',
        thumbnailUrl: '/images/artworks/train-chuyen-tau-cuoi-he.png',
        durationSeconds: 68,
        aspectRatio: '16:9',
        sortOrder: 2,
      },
      {
        mediaId: 'med_ctch_poster_1',
        mediaType: 'POSTER',
        title: 'Poster rạp chính thức',
        url: '/images/artworks/poster_chuyen_tau_cuoi_he.png',
        aspectRatio: '2:3',
        sortOrder: 3,
      },
      {
        mediaId: 'med_ctch_still_1',
        mediaType: 'STILL',
        title: 'Khung hình toa tàu ven biển',
        url: '/images/artworks/train-chuyen-tau-cuoi-he.png',
        aspectRatio: '16:9',
        sortOrder: 4,
      },
      {
        mediaId: 'med_ctch_still_2',
        mediaType: 'STILL',
        title: 'Phân cảnh ga cuối',
        url: '/images/artworks/backdrop_chuyen_tau_cuoi_he.png',
        aspectRatio: '16:9',
        sortOrder: 5,
      },
      {
        mediaId: 'med_ctch_still_3',
        mediaType: 'STILL',
        title: 'Poster phiên bản sưu tầm',
        url: '/images/artworks/poster_chuyen_tau.png',
        aspectRatio: '2:3',
        sortOrder: 6,
      },
    ],
  },
  {
    movieId: 'mov_thanh_pho_khong_ngu',
    slug: 'thanh-pho-khong-ngu',
    title: 'Thành phố không ngủ',
    originalTitle: 'Sleepless Metropolis',
    synopsis:
      'Một thợ sửa đồng hồ tại trung tâm Sài Gòn phát hiện chuỗi mật mã ẩn giấu đằng sau mạng lưới đèn neon lúc 2 giờ sáng.',
    durationMinutes: 126,
    ageRating: 'T16',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-12',
    director: 'Nguyễn Hoàng Vũ',
    castNames: ['Quốc Anh', 'Thảo Vy', 'Hải Nam'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_thanh_pho_khong_ngu.png',
    backdropUrl: '/images/artworks/city-thanh-pho-khong-ngu.png',
    isPublished: true,
    genres: ['Hành động', 'Hồi hộp'],
    formats: ['2D', 'IMAX', 'Dolby Atmos'],
    aliases: ['Thanh pho khong ngu', 'Sleepless Metropolis', 'Neon Saigon'],
    media: [
      {
        mediaId: 'med_tpkn_trailer_1',
        mediaType: 'TRAILER',
        title: 'Trailer IMAX — Thành phố không ngủ',
        url: '/images/artworks/city-thanh-pho-khong-ngu.png',
        thumbnailUrl: '/images/artworks/city-thanh-pho-khong-ngu.png',
        durationSeconds: 135,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
      {
        mediaId: 'med_tpkn_still_1',
        mediaType: 'STILL',
        title: 'Góc phố đêm mưa',
        url: '/images/artworks/poster_thanh_pho.png',
        aspectRatio: '16:9',
        sortOrder: 2,
      },
    ],
  },
  {
    movieId: 'mov_mot_ngay_o_da_lat',
    slug: 'mot-ngay-o-da-lat',
    title: 'Một ngày ở Đà Lạt',
    originalTitle: 'One Day in Dalat',
    synopsis:
      'Cuộc hội ngộ tình cờ giữa hai người bạn cũ trong 24 giờ sương mù phủ kín đồi thông.',
    durationMinutes: 105,
    ageRating: 'P',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-20',
    director: 'Lê Mai Chi',
    castNames: ['Ngọc Diệp', 'Đức Huy'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_mot_ngay_o_da_lat.png',
    backdropUrl: '/images/artworks/dalat-mot-ngay-o-da-lat.png',
    isPublished: true,
    genres: ['Tình cảm', 'Tâm lý'],
    formats: ['2D'],
    aliases: ['Mot ngay o Da Lat', 'One Day in Dalat', 'Phim Da Lat'],
    media: [
      {
        mediaId: 'med_mnodl_trailer_1',
        mediaType: 'TRAILER',
        title: 'Trailer Một ngày ở Đà Lạt',
        url: '/images/artworks/dalat-mot-ngay-o-da-lat.png',
        thumbnailUrl: '/images/artworks/dalat-mot-ngay-o-da-lat.png',
        durationSeconds: 112,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
      {
        mediaId: 'med_mnodl_still_1',
        mediaType: 'STILL',
        title: 'Bình minh sương mù',
        url: '/images/artworks/poster_mot_ngay.png',
        aspectRatio: '2:3',
        sortOrder: 2,
      },
    ],
  },
  {
    movieId: 'mov_ben_kia_bau_troi',
    slug: 'ben-kia-bau-troi',
    title: 'Bên kia bầu trời',
    originalTitle: 'Beyond the Horizon',
    synopsis:
      'Phi hành đoàn trạm quan trắc khí quyển tìm cách giải mã tín hiệu vô tuyến cổ phát ra từ tầng bình lưu.',
    durationMinutes: 138,
    ageRating: 'T13',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-25',
    director: 'Phạm Quang Huy',
    castNames: ['Hữu Phước', 'Bảo Châu'],
    language: 'Tiếng Anh',
    subtitles: 'Phụ đề Tiếng Việt',
    posterUrl: '/images/artworks/poster_ben_kia.png',
    backdropUrl: '/images/artworks/sky-ben-kia-bau-troi.png',
    isPublished: true,
    genres: ['Khoa học viễn tưởng', 'Phiêu lưu'],
    formats: ['2D', 'IMAX', 'IMAX Laser', '3D'],
    aliases: ['Ben kia bau troi', 'Beyond the Horizon', 'Khoa hoc vien tuong'],
    media: [
      {
        mediaId: 'med_bkbt_trailer_1',
        mediaType: 'TRAILER',
        title: 'Trailer chính thức Bên kia bầu trời',
        url: '/images/artworks/sky-ben-kia-bau-troi.png',
        thumbnailUrl: '/images/artworks/sky-ben-kia-bau-troi.png',
        durationSeconds: 150,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
    ],
  },
  {
    movieId: 'mov_chuyen_hen_mua_thu',
    slug: 'chuyen-hen-mua-thu',
    title: 'Chuyến hẹn mùa thu',
    originalTitle: 'Autumn Rendezvous',
    synopsis:
      'Bức thư viết tay gửi nhầm địa chỉ mở ra câu chuyện chữa lành giữa hai gia đình nghệ sĩ.',
    durationMinutes: 114,
    ageRating: 'K',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-28',
    director: 'Võ Thanh Hà',
    castNames: ['Mỹ Linh', 'Tuấn Kiệt'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_chuyen_hen_mua_thu.png',
    backdropUrl: '/images/artworks/poster_chuyen_hen_mua_thu.png',
    isPublished: true,
    genres: ['Gia đình', 'Tình cảm'],
    formats: ['2D'],
    aliases: ['Chuyen hen mua thu', 'Autumn Rendezvous'],
    media: [
      {
        mediaId: 'med_chmt_trailer_1',
        mediaType: 'TRAILER',
        title: 'Trailer Chuyến hẹn mùa thu',
        url: '/images/artworks/poster_chuyen_hen_mua_thu.png',
        thumbnailUrl: '/images/artworks/poster_chuyen_hen_mua_thu.png',
        durationSeconds: 105,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
    ],
  },
  {
    movieId: 'mov_nhung_ngay_xanh',
    slug: 'nhung-ngay-xanh',
    title: 'Những ngày xanh',
    originalTitle: 'Emerald Days',
    synopsis:
      'Hành trình trưởng thành của nhóm học sinh trung học vùng cao nguyên trước mùa thi cuối cấp.',
    durationMinutes: 102,
    ageRating: 'P',
    releaseStatus: 'COMING_SOON',
    releaseDate: '2026-12-18',
    director: 'Đặng Phương Anh',
    castNames: ['Bảo Ngọc', 'Gia Khiêm'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_nhung_ngay_xanh.png',
    backdropUrl: '/images/artworks/poster_nhung_ngay_xanh.png',
    isPublished: true,
    genres: ['Gia đình', 'Tâm lý'],
    formats: ['2D'],
    aliases: ['Nhung ngay xanh', 'Emerald Days'],
    media: [
      {
        mediaId: 'med_nnx_teaser_1',
        mediaType: 'TEASER',
        title: 'Teaser Những ngày xanh',
        url: '/images/artworks/poster_nhung_ngay_xanh.png',
        thumbnailUrl: '/images/artworks/poster_nhung_ngay_xanh.png',
        durationSeconds: 75,
        aspectRatio: '16:9',
        sortOrder: 1,
      },
    ],
  },
  {
    movieId: 'mov_soi_nang_cuoi_ngay',
    slug: 'soi-nang-cuoi-ngay',
    title: 'Sợi nắng cuối ngày',
    originalTitle: 'Sunset Thread',
    synopsis:
      'Câu chuyện về nghệ nhân phục chế khung cửi cổ truyền và cuộc đối đầu với thời gian.',
    durationMinutes: 121,
    ageRating: 'T13',
    releaseStatus: 'NOW_SHOWING',
    releaseDate: '2026-11-30',
    director: 'Trịnh Hoài An',
    castNames: ['Hồng Vân', 'Trung Dũng'],
    language: 'Tiếng Việt',
    subtitles: 'Phụ đề Tiếng Anh',
    posterUrl: '/images/artworks/poster_soi_nang_cuoi_ngay.png',
    backdropUrl: '/images/artworks/poster_soi_nang_cuoi_ngay.png',
    isPublished: true,
    genres: ['Tâm lý', 'Tài liệu nghệ thuật'],
    formats: ['2D', 'Dolby Atmos'],
    aliases: ['Soi nang cuoi ngay', 'Sunset Thread'],
    media: [],
  },
  {
    movieId: 'mov_phim_tam_ngung',
    slug: 'phim-tam-ngung',
    title: 'Phim tạm ngưng phát hành',
    originalTitle: 'Withdrawn Test Title',
    synopsis: 'Bản phim kiểm thử chưa công bố công khai.',
    durationMinutes: 95,
    ageRating: 'T18',
    releaseStatus: 'UNPUBLISHED',
    releaseDate: '2026-12-01',
    director: 'System Fixture',
    castNames: ['Internal Test'],
    language: 'Tiếng Việt',
    subtitles: 'Không',
    posterUrl: '/images/artworks/poster_chuyen_tau.png',
    backdropUrl: '/images/artworks/poster_chuyen_tau.png',
    isPublished: false,
    genres: ['Tâm lý'],
    formats: ['2D'],
    aliases: ['Phim tam ngung', 'Withdrawn Test Title'],
    media: [],
  },
];

function computeMovieContentHash(movie: SeedMovie): string {
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        title: movie.title,
        synopsis: movie.synopsis,
        releaseStatus: movie.releaseStatus,
        genres: movie.genres,
        formats: movie.formats,
        aliases: movie.aliases,
      }),
    )
    .digest('hex')
    .slice(0, 32)}`;
}

export async function seedCatalogDiscoveryFixtures(pool: Pool): Promise<void> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const m of SEED_MOVIES) {
      const contentHash = computeMovieContentHash(m);
      await client.query(
        `INSERT INTO movies (
          movie_id, slug, title, original_title, synopsis, duration_minutes,
          age_rating, release_status, release_date, director, cast_names,
          language, subtitles, poster_url, backdrop_url, catalog_version,
          content_hash, is_published
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14, $15, 1,
          $16, $17
        ) ON CONFLICT (movie_id) DO NOTHING`,
        [
          m.movieId,
          m.slug,
          m.title,
          m.originalTitle ?? null,
          m.synopsis,
          m.durationMinutes,
          m.ageRating,
          m.releaseStatus,
          m.releaseDate,
          m.director,
          m.castNames,
          m.language,
          m.subtitles,
          m.posterUrl,
          m.backdropUrl,
          contentHash,
          m.isPublished,
        ],
      );

      for (const genreName of m.genres) {
        const genreSlug = normalizeVietnameseText(genreName).replace(/\s+/g, '-');
        const genreId = `gen_${genreSlug}`;
        await client.query(
          `INSERT INTO genres (genre_id, name, slug)
           VALUES ($1, $2, $3)
           ON CONFLICT (name) DO NOTHING`,
          [genreId, genreName, genreSlug],
        );
        await client.query(
          `INSERT INTO movie_genres (movie_id, genre_id)
           SELECT $1, genre_id FROM genres WHERE name = $2
           ON CONFLICT (movie_id, genre_id) DO NOTHING`,
          [m.movieId, genreName],
        );
      }

      for (const fmt of m.formats) {
        const fmtKey = normalizeVietnameseText(fmt).replace(/[^a-z0-9]+/g, '_');
        await client.query(
          `INSERT INTO movie_versions (version_id, movie_id, format, audio_language, subtitle_language)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (version_id) DO NOTHING`,
          [`ver_${m.movieId}_${fmtKey}`, m.movieId, fmt, m.language, m.subtitles],
        );
      }

      const aliasCandidates = Array.from(
        new Set([m.title, m.originalTitle ?? '', ...m.aliases].filter(Boolean)),
      );
      for (let i = 0; i < aliasCandidates.length; i++) {
        const aliasText = aliasCandidates[i]!;
        await client.query(
          `INSERT INTO movie_aliases (alias_id, movie_id, alias_text, normalized_alias, locale)
           VALUES ($1, $2, $3, $4, 'vi')
           ON CONFLICT (alias_id) DO NOTHING`,
          [
            `als_${m.movieId}_${i}`,
            m.movieId,
            aliasText,
            normalizeVietnameseText(aliasText),
          ],
        );
      }

      for (const item of m.media) {
        await client.query(
          `INSERT INTO movie_media (
            media_id, movie_id, media_type, title, url, thumbnail_url,
            duration_seconds, aspect_ratio, sort_order, is_approved
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)
          ON CONFLICT (media_id) DO NOTHING`,
          [
            item.mediaId,
            m.movieId,
            item.mediaType,
            item.title,
            item.url,
            item.thumbnailUrl ?? null,
            item.durationSeconds ?? null,
            item.aspectRatio ?? null,
            item.sortOrder,
          ],
        );
      }

      await client.query(
        `INSERT INTO movie_release_snapshots (
          snapshot_id, movie_id, catalog_version, release_status, snapshot_json
        ) VALUES ($1, $2, 1, $3, $4::jsonb)
        ON CONFLICT (snapshot_id) DO NOTHING`,
        [
          `snap_${m.movieId}_v1`,
          m.movieId,
          m.releaseStatus,
          JSON.stringify({
            movieId: m.movieId,
            slug: m.slug,
            title: m.title,
            releaseStatus: m.releaseStatus,
            isPublished: m.isPublished,
          }),
        ],
      );

      await client.query(
        `INSERT INTO outbox_events (
          event_id, aggregate_type, aggregate_id, event_type, payload_json
        ) VALUES ($1, 'Movie', $2, $3, $4::jsonb)
        ON CONFLICT (event_id) DO NOTHING`,
        [
          `evt_seed_${m.movieId}_v1`,
          m.movieId,
          m.isPublished ? 'MOVIE_PUBLICATION_UPSERT' : 'MOVIE_PUBLICATION_TOMBSTONE',
          JSON.stringify({
            eventId: `evt_seed_${m.movieId}_v1`,
            eventType: m.isPublished ? 'MOVIE_PUBLICATION_UPSERT' : 'MOVIE_PUBLICATION_TOMBSTONE',
            movieId: m.movieId,
            catalogVersion: 1,
            contentHash,
            targetGeneration: 1,
            modelName: '@cf/qwen/qwen3-embedding-0.6b',
            preprocessVersion: 'v1',
            vectorSpace: 'qwen3-1024-cosine',
            isTombstone: !m.isPublished,
            occurredAt: '2026-12-01T00:00:00.000Z',
          }),
        ],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
