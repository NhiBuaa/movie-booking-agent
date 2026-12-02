/**
 * B-03 Add Order Combos — Authoritative Snapshot & Source Lookup (T011).
 *
 * Uses Cinema Core showtime metadata to look up M-08 chain catalog, M-09 per-cinema
 * offerings, and published Cinema Service Shifts. Strictly distinguishes:
 * - `AVAILABLE`: at least one active+available combo with valid published pickupWindow.
 * - `EMPTY`: verified source confirms 0 eligible combos (missing M-09 / inactive / no shift).
 * - `UNVERIFIED`: read failure or corrupt/unverified source metadata (blocks confirmation -> 503).
 */

import type pg from 'pg';
import type {
  ComboAvailabilityStatus,
  ComboOffer,
  ComboServiceShift,
} from '../../../../packages/contracts/src/booking/combo.ts';
import type { StoredComboComponent } from './combo.schema.ts';
import {
  D04_DEFAULT_LOCK_BUDGET,
  runSourceLockTransaction,
  sourceAnchor,
  type SourceLockBudget,
  type SourceLockHookEvents,
} from './combo-source-locks.ts';

export interface AuthoritativeShowtimeContext {
  readonly showtimeId: string;
  readonly cinemaId: string;
  readonly auditoriumId: string;
  readonly startsAtUtc: string;
  readonly saleCutoffAtUtc: string;
  readonly saleStatus: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  readonly pricingVersion: string;
  readonly comboMenuVersion: string;
  readonly businessDate: string | null;
  readonly shiftId: string | null;
  readonly showtimeShiftRevision: bigint | null;
  readonly pickupWindow: ComboServiceShift | null;
  readonly shiftRevision: bigint | null;
}

export interface AuthoritativeComboSourceRecord {
  readonly comboId: string;
  readonly name: string;
  readonly components: readonly StoredComboComponent[];
  readonly unitPriceVnd: bigint;
  readonly fulfillmentMethod: string;
  readonly isChainActive: boolean;
  readonly menuVersion: string;
  readonly comboSourceRevision: bigint;
  readonly cinemaRowExists: boolean;
  readonly isCinemaAvailable: boolean;
  readonly cinemaComboSourceRevision: bigint | null;
}

export interface ComboSnapshotReadResult {
  readonly showtimeFound: boolean;
  readonly cinemaId: string | null;
  readonly comboAvailability: ComboAvailabilityStatus;
  readonly comboMenuVersion: string | null;
  readonly pickupWindow: ComboServiceShift | null;
  readonly comboOffers: readonly ComboOffer[];
  readonly serverTimeUtc: string;
  readonly unverifiedReason?: string;
}

/** Formats canonical version token tying M-08, M-09, and shift source revisions cleanly. */
export function buildComboOfferVersionToken(
  comboRevision: bigint,
  cinemaComboRevision: bigint,
  shiftRevision: bigint,
  showtimeShiftRevision: bigint
): string {
  return `c${comboRevision.toString()}-cc${cinemaComboRevision.toString()}-s${shiftRevision.toString()}-ss${showtimeShiftRevision.toString()}`;
}

function parseStoredComponents(raw: unknown): readonly StoredComboComponent[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }
  const parsed: StoredComboComponent[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as StoredComboComponent).name !== 'string' ||
      (entry as StoredComboComponent).name.length === 0 ||
      typeof (entry as StoredComboComponent).unit !== 'string' ||
      (entry as StoredComboComponent).unit.length === 0 ||
      typeof (entry as StoredComboComponent).quantity !== 'number' ||
      !Number.isInteger((entry as StoredComboComponent).quantity) ||
      (entry as StoredComboComponent).quantity < 1
    ) {
      return null;
    }
    parsed.push({
      name: (entry as StoredComboComponent).name,
      quantity: (entry as StoredComboComponent).quantity,
      unit: (entry as StoredComboComponent).unit,
    });
  }
  return parsed;
}

/** Reads authoritative showtime + shift context using the provided PoolClient (inside REPEATABLE READ or write-locked tx). */
export async function readShowtimeAndShiftContext(
  client: pg.PoolClient,
  showtimeId: string
): Promise<AuthoritativeShowtimeContext | null> {
  const res = await client.query<{
    showtime_id: string;
    cinema_id: string;
    auditorium_id: string;
    starts_at_utc: Date;
    sale_cutoff_at_utc: Date;
    sale_status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
    pricing_version: string;
    combo_menu_version: string;
    link_business_date: string | null;
    link_shift_id: string | null;
    link_revision: string | null;
    shift_timezone: string | null;
    opens_at_utc: Date | null;
    closes_at_utc: Date | null;
    shift_revision: string | null;
  }>(
    `SELECT
       st."showtime_id",
       st."cinema_id",
       st."auditorium_id",
       st."starts_at_utc",
       st."sale_cutoff_at_utc",
       st."sale_status",
       st."pricing_version",
       st."combo_menu_version",
       scs."business_date"::text AS "link_business_date",
       scs."shift_id" AS "link_shift_id",
       scs."source_revision"::text AS "link_revision",
       sh."timezone" AS "shift_timezone",
       sh."opens_at_utc",
       sh."closes_at_utc",
       sh."source_revision"::text AS "shift_revision"
     FROM "booking_showtimes" st
     LEFT JOIN "booking_showtime_combo_shifts" scs
       ON scs."showtime_id" = st."showtime_id"
      AND scs."cinema_id" = st."cinema_id"
     LEFT JOIN "booking_cinema_shifts" sh
       ON sh."shift_id" = scs."shift_id"
      AND sh."cinema_id" = scs."cinema_id"
      AND sh."business_date" = scs."business_date"
     WHERE st."showtime_id" = $1`,
    [showtimeId]
  );

  if (res.rows.length === 0) {
    return null;
  }

  const row = res.rows[0]!;
  let pickupWindow: ComboServiceShift | null = null;
  if (
    row.link_shift_id &&
    row.link_business_date &&
    row.shift_timezone &&
    row.opens_at_utc &&
    row.closes_at_utc &&
    row.closes_at_utc.getTime() > row.opens_at_utc.getTime()
  ) {
    pickupWindow = {
      shiftId: row.link_shift_id,
      businessDate: row.link_business_date,
      timezone: row.shift_timezone,
      opensAtUtc: row.opens_at_utc.toISOString(),
      closesAtUtc: row.closes_at_utc.toISOString(),
    };
  }

  return {
    showtimeId: row.showtime_id,
    cinemaId: row.cinema_id,
    auditoriumId: row.auditorium_id,
    startsAtUtc: row.starts_at_utc.toISOString(),
    saleCutoffAtUtc: row.sale_cutoff_at_utc.toISOString(),
    saleStatus: row.sale_status,
    pricingVersion: row.pricing_version,
    comboMenuVersion: row.combo_menu_version,
    businessDate: row.link_business_date,
    shiftId: row.link_shift_id,
    showtimeShiftRevision: row.link_revision ? BigInt(row.link_revision) : null,
    pickupWindow,
    shiftRevision: row.shift_revision ? BigInt(row.shift_revision) : null,
  };
}

/** Reads specific combo catalog + cinema availability rows for a showtime's cinema on an active client. */
export async function readComboSourceRecordsByIds(
  client: pg.PoolClient,
  cinemaId: string,
  comboIds: readonly string[]
): Promise<Map<string, AuthoritativeComboSourceRecord>> {
  const map = new Map<string, AuthoritativeComboSourceRecord>();
  if (comboIds.length === 0) {
    return map;
  }

  const res = await client.query<{
    combo_id: string;
    name: string;
    components_json: unknown;
    unit_price_vnd: string;
    fulfillment_method: string;
    is_chain_active: boolean;
    combo_menu_version: string;
    combo_rev: string;
    cc_cinema_id: string | null;
    cc_available: boolean | null;
    cc_rev: string | null;
  }>(
    `SELECT
       c."combo_id",
       c."name",
       c."components_json",
       c."unit_price_vnd"::text AS "unit_price_vnd",
       c."fulfillment_method",
       c."is_chain_active",
       c."menu_version" AS "combo_menu_version",
       c."source_revision"::text AS "combo_rev",
       cc."cinema_id" AS "cc_cinema_id",
       cc."is_available" AS "cc_available",
       cc."source_revision"::text AS "cc_rev"
     FROM "booking_combos" c
     LEFT JOIN "booking_cinema_combos" cc
       ON cc."combo_id" = c."combo_id"
      AND cc."cinema_id" = $1
     WHERE c."combo_id" = ANY($2::text[])`,
    [cinemaId, [...comboIds]]
  );

  for (const row of res.rows) {
    const components = parseStoredComponents(row.components_json);
    if (!components) {
      throw new Error(`Invalid structured components_json for combo ${row.combo_id}.`);
    }
    map.set(row.combo_id, {
      comboId: row.combo_id,
      name: row.name,
      components,
      unitPriceVnd: BigInt(row.unit_price_vnd),
      fulfillmentMethod: row.fulfillment_method,
      isChainActive: row.is_chain_active,
      menuVersion: row.combo_menu_version,
      comboSourceRevision: BigInt(row.combo_rev),
      cinemaRowExists: row.cc_cinema_id !== null,
      isCinemaAvailable: row.cc_available === true,
      cinemaComboSourceRevision: row.cc_rev ? BigInt(row.cc_rev) : null,
    });
  }
  return map;
}

export interface SnapshotLookupOptions {
  /** Optional simulated failure hook for proving UNVERIFIED source behavior cleanly in tests. */
  readonly simulateSourceReadFailure?: () => Promise<void>;
  readonly clockNow?: () => Date;
}

/**
 * Consistent read snapshot of authoritative combo offers for a showtime.
 * Holds NO cross-request locks; distinguishes AVAILABLE vs confirmed EMPTY vs UNVERIFIED.
 */
export async function getAuthoritativeComboSnapshotForShowtime(
  pool: pg.Pool,
  showtimeId: string,
  options: SnapshotLookupOptions = {}
): Promise<ComboSnapshotReadResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const serverTimeRes = await client.query<{ db_now: Date }>(
      `SELECT clock_timestamp() AS "db_now"`
    );
    const serverTimeUtc = (
      options.clockNow ? options.clockNow() : serverTimeRes.rows[0]!.db_now
    ).toISOString();

    const showtime = await readShowtimeAndShiftContext(client, showtimeId);
    if (!showtime) {
      await client.query('COMMIT');
      return {
        showtimeFound: false,
        cinemaId: null,
        comboAvailability: 'EMPTY',
        comboMenuVersion: null,
        pickupWindow: null,
        comboOffers: [],
        serverTimeUtc,
      };
    }

    if (options.simulateSourceReadFailure) {
      await options.simulateSourceReadFailure();
    }

    // Confirmed no published pickup shift for this showtime/cinema -> confirmed EMPTY
    if (!showtime.pickupWindow || !showtime.shiftRevision || !showtime.showtimeShiftRevision) {
      await client.query('COMMIT');
      return {
        showtimeFound: true,
        cinemaId: showtime.cinemaId,
        comboAvailability: 'EMPTY',
        comboMenuVersion: showtime.comboMenuVersion,
        pickupWindow: null,
        comboOffers: [],
        serverTimeUtc,
      };
    }

    const offerRows = await client.query<{
      combo_id: string;
      name: string;
      components_json: unknown;
      unit_price_vnd: string;
      fulfillment_method: string;
      combo_rev: string;
      cc_rev: string;
    }>(
      `SELECT
         c."combo_id",
         c."name",
         c."components_json",
         c."unit_price_vnd"::text AS "unit_price_vnd",
         c."fulfillment_method",
         c."source_revision"::text AS "combo_rev",
         cc."source_revision"::text AS "cc_rev"
       FROM "booking_combos" c
       INNER JOIN "booking_cinema_combos" cc
         ON cc."combo_id" = c."combo_id"
        AND cc."cinema_id" = $1
       WHERE c."is_chain_active" = true
         AND cc."is_available" = true
       ORDER BY c."combo_id" ASC`,
      [showtime.cinemaId]
    );

    const offers: ComboOffer[] = [];
    for (const row of offerRows.rows) {
      const components = parseStoredComponents(row.components_json);
      if (!components) {
        // Unstructured / unverified catalog payload triggers UNVERIFIED safe degrade
        await client.query('ROLLBACK');
        return {
          showtimeFound: true,
          cinemaId: showtime.cinemaId,
          comboAvailability: 'UNVERIFIED',
          comboMenuVersion: null,
          pickupWindow: null,
          comboOffers: [],
          serverTimeUtc,
          unverifiedReason: `Combo ${row.combo_id} has invalid or unstructured components metadata.`,
        };
      }
      offers.push({
        comboId: row.combo_id,
        name: row.name,
        components: [...components],
        unitDisplayPriceVnd: row.unit_price_vnd,
        fulfillmentMethod: row.fulfillment_method,
        pickupWindow: showtime.pickupWindow,
        version: buildComboOfferVersionToken(
          BigInt(row.combo_rev),
          BigInt(row.cc_rev),
          showtime.shiftRevision,
          showtime.showtimeShiftRevision
        ),
      });
    }

    await client.query('COMMIT');
    return {
      showtimeFound: true,
      cinemaId: showtime.cinemaId,
      comboAvailability: offers.length > 0 ? 'AVAILABLE' : 'EMPTY',
      comboMenuVersion: showtime.comboMenuVersion,
      pickupWindow: showtime.pickupWindow,
      comboOffers: offers,
      serverTimeUtc,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const nowUtc = (options.clockNow ? options.clockNow() : new Date()).toISOString();
    return {
      showtimeFound: true,
      cinemaId: null,
      comboAvailability: 'UNVERIFIED',
      comboMenuVersion: null,
      pickupWindow: null,
      comboOffers: [],
      serverTimeUtc: nowUtc,
      unverifiedReason: (err as Error).message,
    };
  } finally {
    client.release();
  }
}

export interface LockedMissingAnchorInspectionResult {
  readonly cinemaRowExists: boolean;
  readonly isAvailable: boolean;
  readonly isChainActive: boolean;
  readonly dbClockIsoUtc: string;
}

/**
 * Internal locked source validator used for SRC-05 absent-anchor race checks when a combo
 * cannot yet be quoted because `(cinemaId, comboId)` does not exist.
 */
export async function inspectCinemaComboWithSharedLock(
  pool: pg.Pool,
  input: {
    readonly cinemaId: string;
    readonly comboId: string;
    readonly budget?: SourceLockBudget;
    readonly lockHooks?: SourceLockHookEvents;
    readonly afterReadInsideLock?: (
      status: { readonly cinemaRowExists: boolean; readonly isAvailable: boolean; readonly isChainActive: boolean }
    ) => Promise<void>;
  }
): Promise<LockedMissingAnchorInspectionResult> {
  const res = await runSourceLockTransaction(pool, {
    budget: input.budget ?? D04_DEFAULT_LOCK_BUDGET,
    hooks: input.lockHooks,
    buildExpectedRequests: async () => [
      sourceAnchor.comboCatalog(input.comboId, 'SHARED'),
      sourceAnchor.cinemaCombo(input.cinemaId, input.comboId, 'SHARED'),
    ],
    executeInTx: async ({ client, lockResult }) => {
      const records = await readComboSourceRecordsByIds(client, input.cinemaId, [input.comboId]);
      const rec = records.get(input.comboId);
      const summary = {
        cinemaRowExists: rec?.cinemaRowExists ?? false,
        isAvailable: rec?.isCinemaAvailable ?? false,
        isChainActive: rec?.isChainActive ?? false,
      };
      if (input.afterReadInsideLock) {
        await input.afterReadInsideLock(summary);
      }
      return {
        kind: 'COMMIT',
        value: {
          ...summary,
          dbClockIsoUtc: lockResult.dbClockIsoUtc,
        },
      };
    },
  });
  return res.value;
}
