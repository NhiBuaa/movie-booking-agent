/**
 * B-03 Add Order Combos — Protocol-Compliant Source Writers (T008).
 *
 * Implements transactional M-08 (chain catalog), M-09 (cinema combo availability),
 * and Cinema Service Shift / Showtime-Shift link writers participating in the
 * canonical shared source lock protocol (`combo-source-locks.ts`).
 */

import type pg from 'pg';
import type { StoredComboComponent } from './combo.schema.ts';
import {
  D04_DEFAULT_LOCK_BUDGET,
  runSourceLockTransaction,
  sourceAnchor,
  SourceLockProtocolError,
  type SourceLockBudget,
  type SourceLockHookEvents,
  type SourceLockRequest,
} from './combo-source-locks.ts';

export interface WriteChainComboCatalogInput {
  readonly comboId: string;
  readonly name: string;
  readonly description: string;
  readonly components: readonly StoredComboComponent[];
  readonly unitPriceVnd: bigint;
  readonly fulfillmentMethod: string;
  readonly isChainActive: boolean;
  readonly menuVersion: string;
}

export interface WriteCinemaComboAvailabilityInput {
  readonly cinemaId: string;
  readonly comboId: string;
  readonly action: 'UPSERT' | 'DELETE';
  readonly isAvailable?: boolean;
  readonly menuVersion: string;
  /** When true, acquires COMBO_CATALOG(comboId) SHARED before CINEMA_COMBO(cinemaId, comboId) EXCLUSIVE and enforces chain row existence/active status. */
  readonly requireActiveCatalog?: boolean;
}

export interface UpsertCinemaShiftInput {
  readonly shiftId: string;
  readonly cinemaId: string;
  readonly businessDate: string;
  readonly timezone: string;
  readonly opensAtUtc: string;
  readonly closesAtUtc: string;
}

export interface RelinkShowtimeShiftInput {
  readonly showtimeId: string;
  readonly targetCinemaId: string;
  readonly targetBusinessDate: string;
  readonly targetShiftId: string;
}

export interface WriteCinemaShiftAndLinksInput {
  readonly shifts: readonly UpsertCinemaShiftInput[];
  readonly showtimeLinks?: readonly RelinkShowtimeShiftInput[];
  /** Additional old `(cinemaId, businessDate)` scopes impacted (e.g. moving shift definitions). */
  readonly additionalAffectedScopes?: ReadonlyArray<{
    readonly cinemaId: string;
    readonly businessDate: string;
  }>;
}

export interface SourceWriteResult {
  readonly sourceRevision: string;
  readonly dbClockIsoUtc: string;
  readonly attempts: number;
}

export interface SourceWriterHooks {
  readonly lockHooks?: SourceLockHookEvents;
  readonly beforeCommit?: (client: pg.PoolClient) => Promise<void>;
  readonly budget?: SourceLockBudget;
}

/**
 * M-08 Chain Combo Catalog writer.
 * Locks `COMBO_CATALOG (comboId)` EXCLUSIVE before mutating `booking_combos`.
 * Preserves `comboId` identity when setting `isChainActive = false`.
 */
export async function writeChainComboCatalog(
  pool: pg.Pool,
  input: WriteChainComboCatalogInput,
  hooks: SourceWriterHooks = {}
): Promise<SourceWriteResult> {
  if (input.unitPriceVnd < 0n) {
    throw new SourceLockProtocolError(
      'INVALID_ANCHOR_KEY',
      'unitPriceVnd must be >= 0.',
      false
    );
  }
  if (input.components.length === 0) {
    throw new SourceLockProtocolError(
      'INVALID_ANCHOR_KEY',
      'Combo catalog components must be non-empty.',
      false
    );
  }

  const res = await runSourceLockTransaction(pool, {
    budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
    hooks: hooks.lockHooks,
    buildExpectedRequests: async () => [sourceAnchor.comboCatalog(input.comboId, 'EXCLUSIVE')],
    executeInTx: async ({ client }) => {
      const upsert = await client.query<{ source_revision: string }>(
        `INSERT INTO "booking_combos" (
           "combo_id", "name", "description", "components_json", "unit_price_vnd",
           "fulfillment_method", "is_chain_active", "menu_version", "source_revision", "updated_at"
         )
         VALUES ($1, $2, $3, $4::jsonb, $5::bigint, $6, $7, $8, 1, clock_timestamp())
         ON CONFLICT ("combo_id") DO UPDATE SET
           "name" = EXCLUDED."name",
           "description" = EXCLUDED."description",
           "components_json" = EXCLUDED."components_json",
           "unit_price_vnd" = EXCLUDED."unit_price_vnd",
           "fulfillment_method" = EXCLUDED."fulfillment_method",
           "is_chain_active" = EXCLUDED."is_chain_active",
           "menu_version" = EXCLUDED."menu_version",
           "source_revision" = "booking_combos"."source_revision" + 1,
           "updated_at" = clock_timestamp()
         RETURNING "source_revision"::text AS "source_revision"`,
        [
          input.comboId,
          input.name,
          input.description,
          JSON.stringify(input.components),
          input.unitPriceVnd.toString(),
          input.fulfillmentMethod,
          input.isChainActive,
          input.menuVersion,
        ]
      );

      if (hooks.beforeCommit) {
        await hooks.beforeCommit(client);
      }

      return { kind: 'COMMIT', value: upsert.rows[0]!.source_revision };
    },
  });

  return {
    sourceRevision: res.value,
    dbClockIsoUtc: res.finalDbClockIsoUtc,
    attempts: res.attempts,
  };
}

/**
 * M-09 Per-Cinema Combo Availability writer.
 * Locks `COMBO_CATALOG (comboId)` SHARED (when checking/linking catalog) BEFORE
 * `CINEMA_COMBO (cinemaId, comboId)` EXCLUSIVE. Supports both UPSERT and physical DELETE.
 */
export async function writeCinemaComboAvailability(
  pool: pg.Pool,
  input: WriteCinemaComboAvailabilityInput,
  hooks: SourceWriterHooks = {}
): Promise<SourceWriteResult> {
  const res = await runSourceLockTransaction(pool, {
    budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
    hooks: hooks.lockHooks,
    buildExpectedRequests: async () => {
      const reqs: SourceLockRequest[] = [];
      if (input.requireActiveCatalog || input.action === 'UPSERT') {
        reqs.push(sourceAnchor.comboCatalog(input.comboId, 'SHARED'));
      }
      reqs.push(sourceAnchor.cinemaCombo(input.cinemaId, input.comboId, 'EXCLUSIVE'));
      return reqs;
    },
    executeInTx: async ({ client }) => {
      if (input.action === 'DELETE') {
        const deleted = await client.query<{ source_revision: string }>(
          `DELETE FROM "booking_cinema_combos"
           WHERE "cinema_id" = $1 AND "combo_id" = $2
           RETURNING "source_revision"::text AS "source_revision"`,
          [input.cinemaId, input.comboId]
        );
        if (hooks.beforeCommit) {
          await hooks.beforeCommit(client);
        }
        return {
          kind: 'COMMIT',
          value: deleted.rows[0]?.source_revision ?? '0',
        };
      }

      if (input.requireActiveCatalog) {
        const catalogRow = await client.query<{ is_chain_active: boolean }>(
          `SELECT "is_chain_active" FROM "booking_combos" WHERE "combo_id" = $1`,
          [input.comboId]
        );
        if (catalogRow.rows.length === 0 || !catalogRow.rows[0]!.is_chain_active) {
          throw new SourceLockProtocolError(
            'SOURCE_UNAVAILABLE',
            `Cannot enable cinema combo (${input.cinemaId}, ${input.comboId}): chain catalog missing or inactive.`,
            false
          );
        }
      }

      const upsert = await client.query<{ source_revision: string }>(
        `INSERT INTO "booking_cinema_combos" (
           "cinema_id", "combo_id", "is_available", "menu_version", "source_revision", "updated_at"
         )
         VALUES ($1, $2, $3, $4, 1, clock_timestamp())
         ON CONFLICT ("cinema_id", "combo_id") DO UPDATE SET
           "is_available" = EXCLUDED."is_available",
           "menu_version" = EXCLUDED."menu_version",
           "source_revision" = "booking_cinema_combos"."source_revision" + 1,
           "updated_at" = clock_timestamp()
         RETURNING "source_revision"::text AS "source_revision"`,
        [input.cinemaId, input.comboId, input.isAvailable ?? true, input.menuVersion]
      );

      if (hooks.beforeCommit) {
        await hooks.beforeCommit(client);
      }

      return { kind: 'COMMIT', value: upsert.rows[0]!.source_revision };
    },
  });

  return {
    sourceRevision: res.value,
    dbClockIsoUtc: res.finalDbClockIsoUtc,
    attempts: res.attempts,
  };
}

/**
 * Published Cinema Service Shift & Showtime-Shift Link writer.
 * Discovers currently linked old `(cinemaId, businessDate)` scopes before locking,
 * locks ALL SHOWTIME anchors EXCLUSIVE then ALL old+new CINEMA_SHIFT anchors EXCLUSIVE
 * in canonical UTF-8 order, and verifies after locking that no showtime link moved mid-flight.
 */
export async function writeCinemaShiftAndLinks(
  pool: pg.Pool,
  input: WriteCinemaShiftAndLinksInput,
  hooks: SourceWriterHooks = {}
): Promise<SourceWriteResult> {
  const showtimeLinks = input.showtimeLinks ?? [];

  const res = await runSourceLockTransaction(pool, {
    budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
    hooks: hooks.lockHooks,
    buildExpectedRequests: async () => {
      const reqs: SourceLockRequest[] = [];

      for (const link of showtimeLinks) {
        reqs.push(sourceAnchor.showtime(link.showtimeId, 'EXCLUSIVE'));
        reqs.push(
          sourceAnchor.cinemaShift(link.targetCinemaId, link.targetBusinessDate, 'EXCLUSIVE')
        );
      }

      for (const shift of input.shifts) {
        reqs.push(sourceAnchor.cinemaShift(shift.cinemaId, shift.businessDate, 'EXCLUSIVE'));
      }
      for (const scope of input.additionalAffectedScopes ?? []) {
        reqs.push(sourceAnchor.cinemaShift(scope.cinemaId, scope.businessDate, 'EXCLUSIVE'));
      }

      // Pre-read current linked scopes & showtime cinema/businessDate before locking
      if (showtimeLinks.length > 0) {
        const ids = showtimeLinks.map((l) => l.showtimeId);
        const existingLinks = await pool.query<{
          showtime_id: string;
          cinema_id: string;
          business_date: string;
        }>(
          `SELECT "showtime_id", "cinema_id", "business_date"::text AS "business_date"
           FROM "booking_showtime_combo_shifts"
           WHERE "showtime_id" = ANY($1::text[])`,
          [ids]
        );
        for (const row of existingLinks.rows) {
          reqs.push(sourceAnchor.cinemaShift(row.cinema_id, row.business_date, 'EXCLUSIVE'));
        }
      }

      if (input.shifts.length > 0) {
        const shiftIds = input.shifts.map((s) => s.shiftId);
        const existingShifts = await pool.query<{
          cinema_id: string;
          business_date: string;
        }>(
          `SELECT "cinema_id", "business_date"::text AS "business_date"
           FROM "booking_cinema_shifts"
           WHERE "shift_id" = ANY($1::text[])`,
          [shiftIds]
        );
        for (const row of existingShifts.rows) {
          reqs.push(sourceAnchor.cinemaShift(row.cinema_id, row.business_date, 'EXCLUSIVE'));
        }
      }

      return reqs;
    },
    executeInTx: async ({ client, lockedAnchors }) => {
      const lockedSet = new Set(lockedAnchors.map((a) => `${a.kind}\0${a.canonicalKey}`));

      // Re-verify existing links/shifts under lock before mutating
      if (showtimeLinks.length > 0) {
        const ids = showtimeLinks.map((l) => l.showtimeId);
        const currentLinks = await client.query<{
          cinema_id: string;
          business_date: string;
        }>(
          `SELECT "cinema_id", "business_date"::text AS "business_date"
           FROM "booking_showtime_combo_shifts"
           WHERE "showtime_id" = ANY($1::text[])`,
          [ids]
        );
        for (const row of currentLinks.rows) {
          const k = `CINEMA_SHIFT\0${JSON.stringify([row.cinema_id, row.business_date])}`;
          if (!lockedSet.has(k)) {
            return {
              kind: 'RETRY_REEVALUATE',
              reason: `Showtime current shift scope (${row.cinema_id}, ${row.business_date}) changed before lock.`,
            };
          }
        }
      }

      let maxRevision = 0n;
      for (const shift of input.shifts) {
        const existing = await client.query<{
          cinema_id: string;
          business_date: string;
        }>(
          `SELECT "cinema_id", "business_date"::text AS "business_date"
           FROM "booking_cinema_shifts"
           WHERE "shift_id" = $1`,
          [shift.shiftId]
        );
        for (const row of existing.rows) {
          const k = `CINEMA_SHIFT\0${JSON.stringify([row.cinema_id, row.business_date])}`;
          if (!lockedSet.has(k)) {
            return {
              kind: 'RETRY_REEVALUATE',
              reason: `Existing shift scope (${row.cinema_id}, ${row.business_date}) changed before lock.`,
            };
          }
        }

        const upsertedShift = await client.query<{ source_revision: string }>(
          `INSERT INTO "booking_cinema_shifts" (
             "shift_id", "cinema_id", "business_date", "timezone", "opens_at_utc", "closes_at_utc",
             "source_revision", "updated_at"
           )
           VALUES ($1, $2, $3::date, $4, $5::timestamptz, $6::timestamptz, 1, clock_timestamp())
           ON CONFLICT ("shift_id") DO UPDATE SET
             "cinema_id" = EXCLUDED."cinema_id",
             "business_date" = EXCLUDED."business_date",
             "timezone" = EXCLUDED."timezone",
             "opens_at_utc" = EXCLUDED."opens_at_utc",
             "closes_at_utc" = EXCLUDED."closes_at_utc",
             "source_revision" = "booking_cinema_shifts"."source_revision" + 1,
             "updated_at" = clock_timestamp()
           RETURNING "source_revision"::text AS "source_revision"`,
          [
            shift.shiftId,
            shift.cinemaId,
            shift.businessDate,
            shift.timezone,
            shift.opensAtUtc,
            shift.closesAtUtc,
          ]
        );
        const rev = BigInt(upsertedShift.rows[0]!.source_revision);
        if (rev > maxRevision) {
          maxRevision = rev;
        }
      }

      for (const link of showtimeLinks) {
        const upsertedLink = await client.query<{ source_revision: string }>(
          `INSERT INTO "booking_showtime_combo_shifts" (
             "showtime_id", "cinema_id", "business_date", "shift_id", "source_revision", "updated_at"
           )
           VALUES ($1, $2, $3::date, $4, 1, clock_timestamp())
           ON CONFLICT ("showtime_id") DO UPDATE SET
             "cinema_id" = EXCLUDED."cinema_id",
             "business_date" = EXCLUDED."business_date",
             "shift_id" = EXCLUDED."shift_id",
             "source_revision" = "booking_showtime_combo_shifts"."source_revision" + 1,
             "updated_at" = clock_timestamp()
           RETURNING "source_revision"::text AS "source_revision"`,
          [link.showtimeId, link.targetCinemaId, link.targetBusinessDate, link.targetShiftId]
        );
        const rev = BigInt(upsertedLink.rows[0]!.source_revision);
        if (rev > maxRevision) {
          maxRevision = rev;
        }
      }

      if (hooks.beforeCommit) {
        await hooks.beforeCommit(client);
      }

      return { kind: 'COMMIT', value: maxRevision.toString() };
    },
  });

  return {
    sourceRevision: res.value,
    dbClockIsoUtc: res.finalDbClockIsoUtc,
    attempts: res.attempts,
  };
}
