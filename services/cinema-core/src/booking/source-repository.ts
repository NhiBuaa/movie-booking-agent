import type pg from 'pg';
import type { BookingShowtimeSaleStatus } from '@platform/contracts';

export interface AuthoritativeShowtimeRecord {
  showtimeId: string;
  layoutId: string;
  layoutVersion: number;
  cinemaId: string;
  cinemaName: string;
  auditoriumId: string;
  auditoriumName: string;
  totalSeats: number;
  startsAtUtc: Date;
  saleCutoffAtUtc: Date;
  saleStatus: BookingShowtimeSaleStatus;
  pricingVersion: string;
  comboMenuVersion: string;
  admissionPolicyVersion: number;
  admissionAgeRating: string;
  admissionChildCurfewNotice: string;
  admissionIdRequirementNotice: string;
  dbNow: Date;
}

export interface AuthoritativeLayoutSeatRecord {
  seatId: string;
  rowLabel: string;
  colNumber: number;
  seatType: 'standard' | 'vip' | 'sweetbox';
  pairId: string | null;
  isMaintenance: boolean;
}

export interface AuthoritativeSweetboxPairRecord {
  pairId: string;
  firstSeatId: string;
  secondSeatId: string;
}

export interface AuthoritativeTicketPriceRule {
  seatType: 'standard' | 'vip' | 'sweetbox';
  priceVnd: bigint;
}

export interface AuthoritativeDiscountCampaign {
  campaignId: string;
  pricingVersion: string;
  targetKind: 'TICKET' | 'COMBO' | 'ALL';
  seatTypeFilter: 'standard' | 'vip' | 'sweetbox' | null;
  discountKind: 'FIXED' | 'PERCENT';
  discountValue: bigint;
  maxDiscountVnd: bigint | null;
  stackableWithVoucher: boolean;
}

export interface AuthoritativeComboRecord {
  comboId: string;
  name: string;
  description: string;
  components: Array<{ name: string; quantity: number; unit: string }>;
  unitPriceVnd: bigint;
  fulfillmentMethod: string;
  isChainActive: boolean;
  isCinemaAvailable: boolean;
  menuVersion: string;
  shifts: Array<{
    shiftId: string;
    businessDate: string;
    timezone: string;
    opensAtUtc: Date;
    closesAtUtc: Date;
  }>;
}

export type DbReader = Pick<pg.Pool, 'query'>;

export async function loadShowtimeById(
  db: DbReader,
  showtimeId: string,
  options: { forShare?: boolean; forUpdate?: boolean } = {}
): Promise<AuthoritativeShowtimeRecord | null> {
  const lockClause = options.forUpdate ? 'FOR UPDATE OF s' : options.forShare ? 'FOR SHARE OF s' : '';
  const res = await db.query<{
    showtime_id: string;
    layout_id: string;
    layout_version: number;
    cinema_id: string;
    cinema_name: string;
    auditorium_id: string;
    auditorium_name: string;
    total_seats: number;
    starts_at_utc: Date;
    sale_cutoff_at_utc: Date;
    sale_status: BookingShowtimeSaleStatus;
    pricing_version: string;
    combo_menu_version: string;
    admission_policy_version: number;
    admission_age_rating: string;
    admission_child_curfew_notice: string;
    admission_id_requirement_notice: string;
    db_now: Date;
  }>(
    `SELECT s.showtime_id, s.layout_id, s.layout_version, s.cinema_id, l.cinema_name,
            s.auditorium_id, l.auditorium_name, l.total_seats,
            s.starts_at_utc, s.sale_cutoff_at_utc, s.sale_status,
            s.pricing_version, s.combo_menu_version,
            s.admission_policy_version, s.admission_age_rating,
            s.admission_child_curfew_notice, s.admission_id_requirement_notice,
            clock_timestamp() AS db_now
     FROM booking_showtimes s
     JOIN booking_seat_layouts l ON l.layout_id = s.layout_id
     WHERE s.showtime_id = $1
     ${lockClause}`,
    [showtimeId]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    showtimeId: row.showtime_id,
    layoutId: row.layout_id,
    layoutVersion: row.layout_version,
    cinemaId: row.cinema_id,
    cinemaName: row.cinema_name,
    auditoriumId: row.auditorium_id,
    auditoriumName: row.auditorium_name,
    totalSeats: row.total_seats,
    startsAtUtc: row.starts_at_utc,
    saleCutoffAtUtc: row.sale_cutoff_at_utc,
    saleStatus: row.sale_status,
    pricingVersion: row.pricing_version,
    comboMenuVersion: row.combo_menu_version,
    admissionPolicyVersion: row.admission_policy_version,
    admissionAgeRating: row.admission_age_rating,
    admissionChildCurfewNotice: row.admission_child_curfew_notice,
    admissionIdRequirementNotice: row.admission_id_requirement_notice,
    dbNow: row.db_now,
  };
}

export async function loadLayoutSeatsAndPairs(
  db: DbReader,
  layoutId: string
): Promise<{
  seats: AuthoritativeLayoutSeatRecord[];
  pairs: AuthoritativeSweetboxPairRecord[];
}> {
  const [seatRes, pairRes] = await Promise.all([
    db.query<{
      seat_id: string;
      row_label: string;
      col_number: number;
      seat_type: 'standard' | 'vip' | 'sweetbox';
      pair_id: string | null;
      is_maintenance: boolean;
    }>(
      `SELECT seat_id, row_label, col_number, seat_type, pair_id, is_maintenance
       FROM booking_layout_seats
       WHERE layout_id = $1
       ORDER BY row_label ASC, col_number ASC`,
      [layoutId]
    ),
    db.query<{
      pair_id: string;
      first_seat_id: string;
      second_seat_id: string;
    }>(
      `SELECT pair_id, first_seat_id, second_seat_id
       FROM booking_sweetbox_pairs
       WHERE layout_id = $1
       ORDER BY pair_id ASC`,
      [layoutId]
    ),
  ]);

  return {
    seats: seatRes.rows.map((r) => ({
      seatId: r.seat_id,
      rowLabel: r.row_label,
      colNumber: r.col_number,
      seatType: r.seat_type,
      pairId: r.pair_id,
      isMaintenance: r.is_maintenance,
    })),
    pairs: pairRes.rows.map((p) => ({
      pairId: p.pair_id,
      firstSeatId: p.first_seat_id,
      secondSeatId: p.second_seat_id,
    })),
  };
}

export async function loadPricingRulesAndCampaigns(
  db: DbReader,
  showtimeId: string,
  pricingVersion: string
): Promise<{
  ticketPricesBySeatType: Map<'standard' | 'vip' | 'sweetbox', bigint>;
  activeCampaigns: AuthoritativeDiscountCampaign[];
}> {
  const [rulesRes, campRes] = await Promise.all([
    db.query<{ seat_type: 'standard' | 'vip' | 'sweetbox'; price_vnd: string }>(
      `SELECT seat_type, price_vnd::text
       FROM booking_ticket_pricing_rules
       WHERE showtime_id = $1 AND pricing_version = $2`,
      [showtimeId, pricingVersion]
    ),
    db.query<{
      campaign_id: string;
      pricing_version: string;
      target_kind: 'TICKET' | 'COMBO' | 'ALL';
      seat_type_filter: 'standard' | 'vip' | 'sweetbox' | null;
      discount_kind: 'FIXED' | 'PERCENT';
      discount_value: string;
      max_discount_vnd: string | null;
      stackable_with_voucher: boolean;
    }>(
      `SELECT campaign_id, pricing_version, target_kind, seat_type_filter,
              discount_kind, discount_value::text, max_discount_vnd::text, stackable_with_voucher
       FROM booking_discount_campaigns
       WHERE pricing_version = $1 AND is_active = true
       ORDER BY campaign_id ASC`,
      [pricingVersion]
    ),
  ]);

  const ticketPricesBySeatType = new Map<'standard' | 'vip' | 'sweetbox', bigint>();
  for (const r of rulesRes.rows) {
    ticketPricesBySeatType.set(r.seat_type, BigInt(r.price_vnd));
  }

  const activeCampaigns: AuthoritativeDiscountCampaign[] = campRes.rows.map((c) => ({
    campaignId: c.campaign_id,
    pricingVersion: c.pricing_version,
    targetKind: c.target_kind,
    seatTypeFilter: c.seat_type_filter,
    discountKind: c.discount_kind,
    discountValue: BigInt(c.discount_value),
    maxDiscountVnd: c.max_discount_vnd !== null ? BigInt(c.max_discount_vnd) : null,
    stackableWithVoucher: c.stackable_with_voucher,
  }));

  return { ticketPricesBySeatType, activeCampaigns };
}

export async function loadCombosForCinema(
  db: DbReader,
  cinemaId: string,
  comboMenuVersion: string
): Promise<AuthoritativeComboRecord[]> {
  const [comboRes, shiftRes] = await Promise.all([
    db.query<{
      combo_id: string;
      name: string;
      description: string;
      components_json: Array<{ name: string; quantity: number; unit: string }>;
      unit_price_vnd: string;
      fulfillment_method: string;
      is_chain_active: boolean;
      is_available: boolean | null;
      menu_version: string;
    }>(
      `SELECT c.combo_id, c.name, c.description, c.components_json, c.unit_price_vnd::text,
              c.fulfillment_method, c.is_chain_active, cc.is_available, c.menu_version
       FROM booking_combos c
       LEFT JOIN booking_cinema_combos cc
         ON cc.combo_id = c.combo_id AND cc.cinema_id = $1
       WHERE c.menu_version = $2
       ORDER BY c.combo_id ASC`,
      [cinemaId, comboMenuVersion]
    ),
    db.query<{
      shift_id: string;
      business_date: string;
      timezone: string;
      opens_at_utc: Date;
      closes_at_utc: Date;
    }>(
      `SELECT shift_id, business_date::text, timezone, opens_at_utc, closes_at_utc
       FROM booking_cinema_shifts
       WHERE cinema_id = $1
       ORDER BY opens_at_utc ASC`,
      [cinemaId]
    ),
  ]);

  const shifts = shiftRes.rows.map((s) => ({
    shiftId: s.shift_id,
    businessDate: s.business_date,
    timezone: s.timezone,
    opensAtUtc: s.opens_at_utc,
    closesAtUtc: s.closes_at_utc,
  }));

  return comboRes.rows.map((c) => ({
    comboId: c.combo_id,
    name: c.name,
    description: c.description,
    components: c.components_json,
    unitPriceVnd: BigInt(c.unit_price_vnd),
    fulfillmentMethod: c.fulfillment_method,
    isChainActive: c.is_chain_active,
    isCinemaAvailable: Boolean(c.is_chain_active && (c.is_available ?? false)),
    menuVersion: c.menu_version,
    shifts,
  }));
}
