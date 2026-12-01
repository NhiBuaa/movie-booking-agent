import type { Pool, PoolClient } from 'pg';

export async function seedCinemaCoreDiscoveryFixtures(pool: Pool): Promise<void> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    const cinemas = [
      {
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        slug: 'cgv-vincom-dong-khoi',
        name: 'CGV Vincom Đồng Khởi',
        brand: 'CGV',
        city: 'TP.HCM',
        district: 'Quận 1',
        address: 'Tầng 3, Vincom Center Đồng Khởi, 72 Lê Thánh Tôn, Quận 1, TP.HCM',
        timezone: 'Asia/Ho_Chi_Minh',
        imageUrl: '/images/cinemas/cgv-dong-khoi-billboard.png',
        galleryUrls: [
          '/images/cinemas/cgv-dong-khoi-billboard.png',
          '/images/cinemas/cgv-dong-khoi-lounge.png',
          '/images/cinemas/grand-auditorium-hero.png',
        ],
        amenities: ['IMAX Laser', 'Dolby Atmos', 'Ghế Sweetbox', 'Bãi xe B3'],
      },
      {
        cinemaId: 'cin_cgv_landmark_81',
        slug: 'cgv-landmark-81',
        name: 'CGV Vincom Center Landmark 81',
        brand: 'CGV',
        city: 'TP.HCM',
        district: 'Bình Thạnh',
        address: 'Tầng B1, Vinhomes Central Park, Bình Thạnh, TP.HCM',
        timezone: 'Asia/Ho_Chi_Minh',
        imageUrl: '/images/cinemas/grand-auditorium-hero.png',
        galleryUrls: [
          '/images/cinemas/grand-auditorium-hero.png',
          '/images/cinemas/cgv-dong-khoi-lounge.png',
        ],
        amenities: ['IMAX', 'Gold Class', 'Dolby Atmos'],
      },
      {
        cinemaId: 'cin_bhd_bitexco',
        slug: 'bhd-star-bitexco',
        name: 'BHD Star Cineplex Bitexco',
        brand: 'BHD Star',
        city: 'TP.HCM',
        district: 'Quận 1',
        address: 'Tầng 3-4, Icon68 Shopping Center, 2 Hải Triều, Quận 1, TP.HCM',
        timezone: 'Asia/Ho_Chi_Minh',
        imageUrl: '/images/cinemas/bhd-bitexco-lobby.png',
        galleryUrls: ['/images/cinemas/bhd-bitexco-lobby.png'],
        amenities: ['First Class', '2D Digital', 'Quầy bắp nước nhanh'],
      },
      {
        cinemaId: 'cin_lotte_nam_sai_gon',
        slug: 'lotte-nam-sai-gon',
        name: 'Lotte Cinema Nam Sài Gòn',
        brand: 'Lotte Cinema',
        city: 'TP.HCM',
        district: 'Quận 7',
        address: 'Tầng 3, Lotte Mart, 469 Nguyễn Hữu Thọ, Quận 7, TP.HCM',
        timezone: 'Asia/Ho_Chi_Minh',
        imageUrl: '/images/cinemas/lotte-nam-sai-gon-superplex.jpg',
        galleryUrls: ['/images/cinemas/lotte-nam-sai-gon-superplex.jpg'],
        amenities: ['Superplex', '3D Digital', 'Dolby Atmos'],
      },
    ];

    for (const c of cinemas) {
      await client.query(
        `INSERT INTO cinemas (
          cinema_id, slug, name, brand, city, district, address, timezone,
          image_url, gallery_urls, amenities, is_active
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, TRUE)
        ON CONFLICT (cinema_id) DO NOTHING`,
        [
          c.cinemaId,
          c.slug,
          c.name,
          c.brand,
          c.city,
          c.district,
          c.address,
          c.timezone,
          c.imageUrl,
          c.galleryUrls,
          c.amenities,
        ],
      );
    }

    const auditoriums = [
      { id: 'aud_dk_01', cinemaId: 'cin_cgv_vincom_dong_khoi', name: 'Phòng chiếu 01', format: '2D', totalSeats: 64 },
      { id: 'aud_dk_imax', cinemaId: 'cin_cgv_vincom_dong_khoi', name: 'Phòng chiếu 03 (IMAX Laser)', format: 'IMAX Laser', totalSeats: 64 },
      { id: 'aud_lm_imax', cinemaId: 'cin_cgv_landmark_81', name: 'IMAX Stadium', format: 'IMAX', totalSeats: 64 },
      { id: 'aud_bhd_02', cinemaId: 'cin_bhd_bitexco', name: 'Rạp 02', format: '2D', totalSeats: 64 },
      { id: 'aud_lt_sp', cinemaId: 'cin_lotte_nam_sai_gon', name: 'Superplex 01', format: 'Dolby Atmos', totalSeats: 64 },
    ];

    for (const a of auditoriums) {
      await client.query(
        `INSERT INTO auditoriums (auditorium_id, cinema_id, name, format, total_seats)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (auditorium_id) DO NOTHING`,
        [a.id, a.cinemaId, a.name, a.format, a.totalSeats],
      );
    }

    const showtimes = [
      {
        showtimeId: 'st_evening_1205',
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        auditoriumId: 'aud_dk_imax',
        startTime: '2026-12-05T19:30:00+07:00',
        format: 'IMAX Laser',
        basePriceVnd: 185000,
        priceConfirmed: true,
        availableSeatsCount: 24,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_matinee_1205',
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        auditoriumId: 'aud_dk_01',
        startTime: '2026-12-05T14:15:00+07:00',
        format: '2D',
        basePriceVnd: 115000,
        priceConfirmed: true,
        availableSeatsCount: 6,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_late_1206',
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        auditoriumId: 'aud_dk_01',
        startTime: '2026-12-06T01:00:00+07:00',
        format: '2D',
        basePriceVnd: 110000,
        priceConfirmed: true,
        availableSeatsCount: 40,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_upcoming_ctch_lm81',
        movieId: 'mov_chuyen_tau_cuoi_he',
        cinemaId: 'cin_cgv_landmark_81',
        auditoriumId: 'aud_lm_imax',
        startTime: '2026-12-07T20:00:00+07:00',
        format: 'IMAX',
        basePriceVnd: 195000,
        priceConfirmed: true,
        availableSeatsCount: 31,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_early_1205',
        movieId: 'mov_thanh_pho_khong_ngu',
        cinemaId: 'cin_cgv_landmark_81',
        auditoriumId: 'aud_lm_imax',
        startTime: '2026-12-05T01:15:00+07:00',
        format: 'IMAX',
        basePriceVnd: 190000,
        priceConfirmed: true,
        availableSeatsCount: 18,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_tpkn_dk_1205',
        movieId: 'mov_thanh_pho_khong_ngu',
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        auditoriumId: 'aud_dk_imax',
        startTime: '2026-12-05T21:15:00+07:00',
        format: 'Dolby Atmos',
        basePriceVnd: 175000,
        priceConfirmed: true,
        availableSeatsCount: 15,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_dalat_bhd_1205',
        movieId: 'mov_mot_ngay_o_da_lat',
        cinemaId: 'cin_bhd_bitexco',
        auditoriumId: 'aud_bhd_02',
        startTime: '2026-12-05T16:45:00+07:00',
        format: '2D',
        basePriceVnd: 95000,
        priceConfirmed: true,
        availableSeatsCount: 42,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_horizon_lotte_1205',
        movieId: 'mov_ben_kia_bau_troi',
        cinemaId: 'cin_lotte_nam_sai_gon',
        auditoriumId: 'aud_lt_sp',
        startTime: '2026-12-05T18:30:00+07:00',
        format: 'IMAX Laser',
        basePriceVnd: 180000,
        priceConfirmed: true,
        availableSeatsCount: 28,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_unconfirmed_price',
        movieId: 'mov_soi_nang_cuoi_ngay',
        cinemaId: 'cin_lotte_nam_sai_gon',
        auditoriumId: 'aud_lt_sp',
        startTime: '2026-12-06T19:00:00+07:00',
        format: 'Dolby Atmos',
        basePriceVnd: null,
        priceConfirmed: false,
        availableSeatsCount: 50,
        salesState: 'OPEN',
      },
      {
        showtimeId: 'st_for_unpublished',
        movieId: 'mov_phim_tam_ngung',
        cinemaId: 'cin_cgv_vincom_dong_khoi',
        auditoriumId: 'aud_dk_01',
        startTime: '2026-12-05T17:00:00+07:00',
        format: '2D',
        basePriceVnd: 120000,
        priceConfirmed: true,
        availableSeatsCount: 50,
        salesState: 'OPEN',
      },
    ];

    for (const s of showtimes) {
      await client.query(
        `INSERT INTO showtimes (
          showtime_id, movie_id, cinema_id, auditorium_id, start_time,
          format, base_price_vnd, price_confirmed, available_seats_count,
          sales_state, booking_cutoff_minutes
        ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, 5)
        ON CONFLICT (showtime_id) DO NOTHING`,
        [
          s.showtimeId,
          s.movieId,
          s.cinemaId,
          s.auditoriumId,
          s.startTime,
          s.format,
          s.basePriceVnd,
          s.priceConfirmed,
          s.availableSeatsCount,
          s.salesState,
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
