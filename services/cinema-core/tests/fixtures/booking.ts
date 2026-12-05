import crypto from 'node:crypto';
import type pg from 'pg';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import Redis from 'ioredis';
import { assertSafeEphemeralTestDbUrl } from '@platform/test-harness';

/**
 * Isolated test fixture catalog, halls (64-seat & >64-seat), Sweetbox pairs,
 * showtimes (active, T-5 cutoff, suspended), pricing rules, automatic campaigns,
 * chain/cinema combos, shifts, and voucher seeds for B-01 verification (T002).
 *
 * Uses strictly isolated IDs and refuses any non-test database URL.
 */

export const TEST_IDS = {
  // Subjects (synthetic isolated UUIDs)
  subjectAlice: '11111111-1111-4111-8111-111111111101',
  subjectBob: '11111111-1111-4111-8111-111111111102',
  subjectCarolPendingClosure: '11111111-1111-4111-8111-111111111103',
  subjectUnverified: '11111111-1111-4111-8111-111111111104',
  // Sessions
  sessionAlice1: '22222222-2222-4222-8222-222222222101',
  sessionAlice2: '22222222-2222-4222-8222-222222222102',
  sessionBob1: '22222222-2222-4222-8222-222222222201',
  sessionCarol1: '22222222-2222-4222-8222-222222222301',
  // Cinemas & Auditoriums
  cinemaDongKhoi: 'cinema-test-dk',
  cinemaLandmark: 'cinema-test-lm',
  auditorium64: 'aud-test-64',
  auditorium96: 'aud-test-96',
  // Seat layouts
  layout64v1: 'layout-test-64-v1',
  layout96v1: 'layout-test-96-v1',
  // Showtimes
  showtimeActive64: 'st-test-64-active',
  showtimeActive96: 'st-test-96-active',
  showtimeCutoffExact: 'st-test-64-cutoff-exact',
  showtimeSuspended: 'st-test-64-suspended',
  // Pricing & Campaign versions
  pricingVersionV1: 'price-v1',
  comboMenuVersionV1: 'combo-menu-v1',
  campaignAuto20k: 'camp-auto-20k',
  campaignAuto10kStackable: 'camp-auto-10k-stack',
  campaignAuto25kNonStack: 'camp-auto-25k-nostack',
  // Vouchers
  voucherLimitedOneId: 'voucher-test-limit-1',
  voucherLimitedOneCode: 'TESTSAVE30',
  voucherPersonalId: 'voucher-test-personal-alice',
  voucherPersonalCode: 'ALICEONLY10',
} as const;

export interface FixtureSeatDefinition {
  seatId: string;
  rowLabel: string;
  colNumber: number;
  seatType: 'standard' | 'vip' | 'sweetbox';
  pairId: string | null;
  isMaintenance: boolean;
}

export interface FixtureSweetboxPair {
  pairId: string;
  firstSeatId: string;
  secondSeatId: string;
}

export interface FixtureLayoutDefinition {
  layoutId: string;
  layoutVersion: number;
  auditoriumId: string;
  auditoriumName: string;
  cinemaId: string;
  cinemaName: string;
  totalRows: number;
  totalCols: number;
  totalSeats: number;
  seats: FixtureSeatDefinition[];
  sweetboxPairs: FixtureSweetboxPair[];
}

function buildAuditoriumLayout(options: {
  layoutId: string;
  auditoriumId: string;
  auditoriumName: string;
  cinemaId: string;
  cinemaName: string;
  colsPerRow: number;
  maintenanceSeatIds?: readonly string[];
}): FixtureLayoutDefinition {
  const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
  const maintenanceSet = new Set(options.maintenanceSeatIds ?? []);
  const seats: FixtureSeatDefinition[] = [];
  const sweetboxPairs: FixtureSweetboxPair[] = [];

  for (const row of rows) {
    for (let col = 1; col <= options.colsPerRow; col += 1) {
      const seatId = `${row}${col}`;
      let seatType: 'standard' | 'vip' | 'sweetbox' = 'standard';
      let pairId: string | null = null;
      if (row === 'E' || row === 'F' || row === 'G') {
        seatType = 'vip';
      } else if (row === 'H') {
        seatType = 'sweetbox';
        const firstCol = col % 2 === 1 ? col : col - 1;
        const secondCol = firstCol + 1;
        pairId = `${row}${firstCol}-${row}${secondCol}`;
        if (col % 2 === 1) {
          sweetboxPairs.push({
            pairId,
            firstSeatId: `${row}${firstCol}`,
            secondSeatId: `${row}${secondCol}`,
          });
        }
      }

      seats.push({
        seatId,
        rowLabel: row,
        colNumber: col,
        seatType,
        pairId,
        isMaintenance: maintenanceSet.has(seatId),
      });
    }
  }

  return {
    layoutId: options.layoutId,
    layoutVersion: 1,
    auditoriumId: options.auditoriumId,
    auditoriumName: options.auditoriumName,
    cinemaId: options.cinemaId,
    cinemaName: options.cinemaName,
    totalRows: rows.length,
    totalCols: options.colsPerRow,
    totalSeats: seats.length,
    seats,
    sweetboxPairs,
  };
}

export const LAYOUT_FIXTURE_64 = buildAuditoriumLayout({
  layoutId: TEST_IDS.layout64v1,
  auditoriumId: TEST_IDS.auditorium64,
  auditoriumName: 'Phòng Chiếu 01 (Test 64 ghế)',
  cinemaId: TEST_IDS.cinemaDongKhoi,
  cinemaName: 'Cinora Đồng Khởi Test',
  colsPerRow: 8,
  maintenanceSeatIds: ['B8'],
});

export const LAYOUT_FIXTURE_96 = buildAuditoriumLayout({
  layoutId: TEST_IDS.layout96v1,
  auditoriumId: TEST_IDS.auditorium96,
  auditoriumName: 'Phòng Chiếu 02 IMAX (Test 96 ghế)',
  cinemaId: TEST_IDS.cinemaLandmark,
  cinemaName: 'Cinora Landmark Test',
  colsPerRow: 12,
  maintenanceSeatIds: ['B5', 'C12'],
});

export interface FixturePricingProfile {
  pricingVersion: string;
  standardPriceVnd: string;
  vipPriceVnd: string;
  sweetboxPairPriceVnd: string;
}

export const DEFAULT_PRICING_FIXTURE: FixturePricingProfile = {
  pricingVersion: TEST_IDS.pricingVersionV1,
  standardPriceVnd: '100000',
  vipPriceVnd: '130000',
  sweetboxPairPriceVnd: '250000',
};

export interface FixtureComboDefinition {
  comboId: string;
  name: string;
  description: string;
  components: Array<{ name: string; quantity: number; unit: string }>;
  unitPriceVnd: string;
  fulfillmentMethod: string;
  chainActive: boolean;
  cinemaAvailability: Record<string, boolean>;
}

export const COMBO_FIXTURES: readonly FixtureComboDefinition[] = [
  {
    comboId: 'combo-single-test',
    name: 'Combo Bắp Nước Đơn (Test)',
    description: '1 bắp lớn + 1 nước ngọt 22oz',
    components: [
      { name: 'Bắp ngọt lớn', quantity: 1, unit: 'hộp' },
      { name: 'Nước ngọt 22oz', quantity: 1, unit: 'ly' },
    ],
    unitPriceVnd: '50000',
    fulfillmentMethod: 'COUNTER_PICKUP_ALL_AT_ONCE',
    chainActive: true,
    cinemaAvailability: {
      [TEST_IDS.cinemaDongKhoi]: true,
      [TEST_IDS.cinemaLandmark]: false,
    },
  },
  {
    comboId: 'combo-duo-test',
    name: 'Combo Đôi Midnight (Test)',
    description: '1 bắp caramel + 2 nước ngọt',
    components: [
      { name: 'Bắp caramel lớn', quantity: 1, unit: 'hộp' },
      { name: 'Nước ngọt 22oz', quantity: 2, unit: 'ly' },
    ],
    unitPriceVnd: '100000',
    fulfillmentMethod: 'COUNTER_PICKUP_ALL_AT_ONCE',
    chainActive: true,
    cinemaAvailability: {
      [TEST_IDS.cinemaDongKhoi]: true,
      [TEST_IDS.cinemaLandmark]: true,
    },
  },
];

/**
 * Generates an RFC 9562-compliant UUIDv7 embedding an exact millisecond timestamp.
 */
export function createTestUuidV7(
  issuedAtMs: number = Date.now(),
  randomBytes?: Uint8Array
): string {
  const bytes = new Uint8Array(16);
  const rand = randomBytes && randomBytes.length >= 10 ? randomBytes : crypto.randomBytes(10);
  bytes.set(rand.subarray(0, 10), 6);

  const tsBig = BigInt(Math.max(0, Math.trunc(issuedAtMs)));
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10xx

  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface EphemeralCoreTestStores {
  pgContainer: StartedPostgreSqlContainer;
  redisContainer: StartedRedisContainer;
  databaseUrl: string;
  redisUrl: string;
  pool: pg.Pool;
  redis: Redis;
  cleanup: () => Promise<void>;
}

/**
 * Starts completely isolated PostgreSQL 16 + Redis 7 containers specifically for Cinema Core tests.
 * Validates the target URL through `assertSafeEphemeralTestDbUrl`.
 */
export async function startIsolatedCorePgAndRedis(
  dbName = 'cinema_core_booking_test'
): Promise<EphemeralCoreTestStores> {
  const pgModule = await import('pg');
  const [pgContainer, redisContainer] = await Promise.all([
    new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase(dbName)
      .withUsername('core_test_user')
      .withPassword('core_test_pass')
      .start(),
    new RedisContainer('redis:7-alpine').start(),
  ]);

  const databaseUrl = pgContainer.getConnectionUri();
  assertSafeEphemeralTestDbUrl(databaseUrl);
  const redisUrl = redisContainer.getConnectionUrl();

  const pool = new pgModule.default.Pool({ connectionString: databaseUrl, max: 16 });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });

  return {
    pgContainer,
    redisContainer,
    databaseUrl,
    redisUrl,
    pool,
    redis,
    async cleanup() {
      await Promise.allSettled([redis.quit(), pool.end()]);
      await Promise.allSettled([redisContainer.stop(), pgContainer.stop()]);
    },
  };
}

export interface SeedShowtimeInput {
  showtimeId: string;
  layout: FixtureLayoutDefinition;
  startsAtUtc: Date;
  saleStatus?: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  pricing?: FixturePricingProfile;
  ageRating?: string;
  childCurfewNotice?: string;
  idRequirementNotice?: string;
}

/**
 * Seeds isolated M-03/M-04 layout, seats, M-02 pricing, M-08/M-09 combos/shifts,
 * and showtime fixtures into an ephemeral Cinema Core database.
 * Caller is responsible for having already run Cinema Core migrations (>= 0005).
 */
export async function seedIsolatedBookingDatabase(
  executor: Pick<pg.Pool, 'query'>,
  options: {
    baseTimeUtc?: Date;
    showtimes?: readonly SeedShowtimeInput[];
    seedVouchers?: boolean;
  } = {}
): Promise<void> {
  const baseTime = options.baseTimeUtc ?? new Date();
  const layouts: FixtureLayoutDefinition[] = [LAYOUT_FIXTURE_64, LAYOUT_FIXTURE_96];

  for (const layout of layouts) {
    await executor.query(
      `INSERT INTO booking_seat_layouts (
         layout_id, layout_version, cinema_id, cinema_name, auditorium_id, auditorium_name,
         total_rows, total_cols, total_seats, metadata_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       ON CONFLICT (layout_id) DO NOTHING`,
      [
        layout.layoutId,
        layout.layoutVersion,
        layout.cinemaId,
        layout.cinemaName,
        layout.auditoriumId,
        layout.auditoriumName,
        layout.totalRows,
        layout.totalCols,
        layout.totalSeats,
        JSON.stringify({ fixture: true }),
      ]
    );

    for (const pair of layout.sweetboxPairs) {
      await executor.query(
        `INSERT INTO booking_layout_seats (
           layout_id, seat_id, row_label, col_number, seat_type, pair_id, is_maintenance
         ) VALUES ($1, $2, 'H', $3, 'sweetbox', $4, false)
         ON CONFLICT (layout_id, seat_id) DO NOTHING`,
        [layout.layoutId, pair.firstSeatId, Number(pair.firstSeatId.slice(1)), pair.pairId]
      );
      await executor.query(
        `INSERT INTO booking_layout_seats (
           layout_id, seat_id, row_label, col_number, seat_type, pair_id, is_maintenance
         ) VALUES ($1, $2, 'H', $3, 'sweetbox', $4, false)
         ON CONFLICT (layout_id, seat_id) DO NOTHING`,
        [layout.layoutId, pair.secondSeatId, Number(pair.secondSeatId.slice(1)), pair.pairId]
      );
      await executor.query(
        `INSERT INTO booking_sweetbox_pairs (
           layout_id, pair_id, first_seat_id, second_seat_id
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (layout_id, pair_id) DO NOTHING`,
        [layout.layoutId, pair.pairId, pair.firstSeatId, pair.secondSeatId]
      );
    }

    for (const seat of layout.seats) {
      if (seat.seatType === 'sweetbox') continue;
      await executor.query(
        `INSERT INTO booking_layout_seats (
           layout_id, seat_id, row_label, col_number, seat_type, pair_id, is_maintenance
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (layout_id, seat_id) DO NOTHING`,
        [
          layout.layoutId,
          seat.seatId,
          seat.rowLabel,
          seat.colNumber,
          seat.seatType,
          seat.pairId,
          seat.isMaintenance,
        ]
      );
    }
  }

  const defaultShowtimes: SeedShowtimeInput[] = [
    {
      showtimeId: TEST_IDS.showtimeActive64,
      layout: LAYOUT_FIXTURE_64,
      startsAtUtc: new Date(baseTime.getTime() + 2 * 60 * 60 * 1000),
      saleStatus: 'ACTIVE',
      ageRating: 'T18',
      childCurfewNotice: 'Không áp dụng suất sau 22:00 đối với khách dưới 13 tuổi.',
      idRequirementNotice: 'Xuất trình CCCD/giấy tờ hợp lệ khi được yêu cầu tại cửa rạp.',
    },
    {
      showtimeId: TEST_IDS.showtimeActive96,
      layout: LAYOUT_FIXTURE_96,
      startsAtUtc: new Date(baseTime.getTime() + 3 * 60 * 60 * 1000),
      saleStatus: 'ACTIVE',
      ageRating: 'T13',
      childCurfewNotice: 'Trẻ em dưới 13 tuổi phải có người giám hộ theo quy định rạp.',
      idRequirementNotice: 'Mang theo giấy tờ chứng minh độ tuổi nếu được yêu cầu.',
    },
    {
      showtimeId: TEST_IDS.showtimeSuspended,
      layout: LAYOUT_FIXTURE_64,
      startsAtUtc: new Date(baseTime.getTime() + 4 * 60 * 60 * 1000),
      saleStatus: 'SUSPENDED',
    },
  ];

  const targetShowtimes = options.showtimes ?? defaultShowtimes;
  for (const st of targetShowtimes) {
    const pricing = st.pricing ?? DEFAULT_PRICING_FIXTURE;
    const cutoffAt = new Date(st.startsAtUtc.getTime() - 5 * 60 * 1000);
    await executor.query(
      `INSERT INTO booking_showtimes (
         showtime_id, layout_id, layout_version, cinema_id, auditorium_id,
         starts_at_utc, sale_cutoff_at_utc, sale_status,
         pricing_version, combo_menu_version,
         admission_policy_version, admission_age_rating,
         admission_child_curfew_notice, admission_id_requirement_notice,
         source_updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12, $13, clock_timestamp())
       ON CONFLICT (showtime_id) DO NOTHING`,
      [
        st.showtimeId,
        st.layout.layoutId,
        st.layout.layoutVersion,
        st.layout.cinemaId,
        st.layout.auditoriumId,
        st.startsAtUtc,
        cutoffAt,
        st.saleStatus ?? 'ACTIVE',
        pricing.pricingVersion,
        TEST_IDS.comboMenuVersionV1,
        st.ageRating ?? 'T16',
        st.childCurfewNotice ?? 'Tuân thủ giới hạn giờ chiếu dành cho trẻ em của Bộ VHTTDL.',
        st.idRequirementNotice ?? 'Kiểm tra độ tuổi tại quầy soát vé theo nhóm.',
      ]
    );

    const ruleRows: Array<['standard' | 'vip' | 'sweetbox', string]> = [
      ['standard', pricing.standardPriceVnd],
      ['vip', pricing.vipPriceVnd],
      ['sweetbox', pricing.sweetboxPairPriceVnd],
    ];
    for (const [seatType, priceVnd] of ruleRows) {
      await executor.query(
        `INSERT INTO booking_ticket_pricing_rules (
           showtime_id, pricing_version, seat_type, price_vnd
         ) VALUES ($1, $2, $3, $4::bigint)
         ON CONFLICT (showtime_id, pricing_version, seat_type) DO NOTHING`,
        [st.showtimeId, pricing.pricingVersion, seatType, priceVnd]
      );
    }
  }

  // M-08/M-09 Combo & Shift seed
  for (const combo of COMBO_FIXTURES) {
    await executor.query(
      `INSERT INTO booking_combos (
         combo_id, name, description, components_json, unit_price_vnd,
         fulfillment_method, is_chain_active, menu_version
       ) VALUES ($1, $2, $3, $4::jsonb, $5::bigint, $6, $7, $8)
       ON CONFLICT (combo_id) DO NOTHING`,
      [
        combo.comboId,
        combo.name,
        combo.description,
        JSON.stringify(combo.components),
        combo.unitPriceVnd,
        combo.fulfillmentMethod,
        combo.chainActive,
        TEST_IDS.comboMenuVersionV1,
      ]
    );

    for (const [cinemaId, isAvailable] of Object.entries(combo.cinemaAvailability)) {
      await executor.query(
        `INSERT INTO booking_cinema_combos (
           cinema_id, combo_id, is_available, menu_version
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (cinema_id, combo_id) DO NOTHING`,
        [cinemaId, combo.comboId, isAvailable, TEST_IDS.comboMenuVersionV1]
      );
    }
  }

  // Midnight-crossing shift seed (22:00 ICT day D to 02:00 ICT day D+1)
  const businessDate = new Date(baseTime.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const shiftOpenUtc = new Date(`${businessDate}T15:00:00.000Z`); // 22:00 Asia/Ho_Chi_Minh
  const shiftCloseUtc = new Date(shiftOpenUtc.getTime() + 4 * 60 * 60 * 1000); // 02:00 next day ICT
  for (const cinemaId of [TEST_IDS.cinemaDongKhoi, TEST_IDS.cinemaLandmark]) {
    await executor.query(
      `INSERT INTO booking_cinema_shifts (
         shift_id, cinema_id, business_date, timezone, opens_at_utc, closes_at_utc
       ) VALUES ($1, $2, $3::date, 'Asia/Ho_Chi_Minh', $4, $5)
       ON CONFLICT (shift_id) DO NOTHING`,
      [`shift-overnight-${cinemaId}`, cinemaId, businessDate, shiftOpenUtc, shiftCloseUtc]
    );
  }

  if (options.seedVouchers) {
    const validFrom = new Date(baseTime.getTime() - 60 * 60 * 1000);
    const validUntil = new Date(baseTime.getTime() + 24 * 60 * 60 * 1000);
    await executor.query(
      `INSERT INTO booking_vouchers (
         voucher_id, code, owner_user_id, is_personal, is_points_exchange,
         discount_kind, discount_value, max_discount_vnd, min_spend_after_auto_vnd,
         total_quota, used_count, reserved_count, status, condition_version,
         valid_from_utc, valid_until_utc
       ) VALUES ($1, $2, NULL, false, false, 'FIXED', 30000, NULL, 0, 1, 0, 0, 'ACTIVE', 1, $3, $4)
       ON CONFLICT (voucher_id) DO NOTHING`,
      [TEST_IDS.voucherLimitedOneId, TEST_IDS.voucherLimitedOneCode, validFrom, validUntil]
    );
  }
}
