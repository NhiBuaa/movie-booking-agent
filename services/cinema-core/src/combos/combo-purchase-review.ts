/**
 * B-03 Add Order Combos — Method B Pre-Purchase Review Guard for B-05 & Purchase/Release Boundaries (T021).
 *
 * Implements the B-05 pre-purchase review seam across BOTH `POSITIVE` and `ZERO` payment branches:
 * - Derives expected anchors from immutable `expectedRevision` snapshot BEFORE locking.
 * - Acquires ordered source locks (`SHOWTIME -> COMBO_CATALOG -> CINEMA_COMBO -> CINEMA_SHIFT`),
 *   order/hold/voucher locks, and re-reads DB `clock_timestamp()` after final wait.
 * - Blocks start-purchase (`409 COMBO_REVIEW_REQUIRED`) with 0 gateway calls and 0 purchase operations
 *   whenever M-08 chain active is false, M-09 cinema available is missing/false, shift is unavailable,
 *   or combo components/pickupWindow materially changed (even when price/total remained equal!).
 * - Allows unrevised pending orders to keep locked-in price & discount allocation when ONLY list price
 *   or promotional pricing changed (`isChainActive && isCinemaAvailable && components & shift unchanged`).
 * - Flags legacy revisions missing combo snapshots (`booking_order_priced_lines` has COMBO without
 *   `booking_combo_order_line_snapshots`) as `503 BOOKING_TEMPORARILY_UNAVAILABLE` rather than guessing.
 */

import crypto from 'node:crypto';
import type pg from 'pg';
import {
  sanitizeComboLineChangeDetail,
  type ComboLineChangeDetail,
  type ComboLineChangeReasonCode,
  type ComboServiceShift,
} from '../../../../packages/contracts/src/booking/combo.ts';
import { bookingComboLineEqualShift, deepEqualComponents } from './combo-equality.ts';
import { readComboSourceRecordsByIds, readShowtimeAndShiftContext } from './combo-offers.ts';
import {
  canonicalAnchorSetsMatch,
  canonicalizeAndOrderSourceAnchors,
  D04_DEFAULT_LOCK_BUDGET,
  reReadDbClockTimestamp,
  runSourceLockTransaction,
  sourceAnchor,
  SourceLockProtocolError,
  type SourceLockBudget,
  type SourceLockHookEvents,
  type SourceLockRequest,
} from './combo-source-locks.ts';

export interface StartPurchaseComboGuardCommand {
  readonly subjectUserId: string;
  readonly operationId: string;
  readonly orderId: string;
  readonly expectedRevision: number;
  readonly expectedPurchaseGeneration: number;
  readonly callerCanReadOffer?: boolean;
  /** Optional simulated payment gateway hook for test verification (NEVER called on ZERO branch). */
  readonly onPositiveGatewayCall?: (ctx: {
    readonly purchaseOpId: string;
    readonly payableVnd: bigint;
  }) => Promise<void>;
  /** Optional subject revocation check inside lock boundary (per ADR-0008 / B01-R6). */
  readonly assertSessionNotRevoked?: () => Promise<boolean>;
}

export type StartPurchaseComboGuardOutcome =
  | {
      readonly ok: true;
      readonly purchaseOpId: string;
      readonly orderId: string;
      readonly revision: number;
      readonly generation: number;
      readonly branch: 'POSITIVE' | 'ZERO';
      readonly payableVnd: string;
      readonly gatewayCalled: boolean;
      readonly dbClockIsoUtc: string;
    }
  | {
      readonly ok: false;
      readonly httpStatus: 401 | 403 | 404 | 409 | 503;
      readonly code:
        | 'SESSION_REVOKED'
        | 'RESOURCE_FORBIDDEN'
        | 'ORDER_NOT_FOUND'
        | 'HOLD_EXPIRED'
        | 'ORDER_REVISION_CHANGED'
        | 'PURCHASE_LOCKED'
        | 'COMBO_REVIEW_REQUIRED'
        | 'VOUCHER_UNAVAILABLE'
        | 'BOOKING_TEMPORARILY_UNAVAILABLE';
      readonly message: string;
      readonly lineChanges: readonly ComboLineChangeDetail[];
      readonly orderRef?: {
        readonly orderId: string;
        readonly revision: number;
        readonly purchaseGeneration: number;
      };
    };

export interface PurchaseGuardExecutionHooks {
  readonly budget?: SourceLockBudget;
  readonly lockHooks?: SourceLockHookEvents;
  readonly clockNow?: () => Date;
  readonly afterPostWaitClockRead?: (ctx: {
    readonly client: pg.PoolClient;
    readonly attempt: number;
    readonly dbClock: Date;
  }) => Promise<void>;
}

interface ComboSnapshotRow {
  readonly line_id: string;
  readonly combo_id: string;
  readonly combo_name: string;
  readonly components_json: readonly { name: string; quantity: number; unit: string }[];
  readonly fulfillment_method: string;
  readonly pickup_shift_id: string;
  readonly pickup_business_date: string;
  readonly pickup_timezone: string;
  readonly pickup_opens_at_utc: Date;
  readonly pickup_closes_at_utc: Date;
}

/** Pre-tx expected anchors derived solely from immutable `expectedRevision` & Core showtime shift. */
async function buildPurchaseExpectedAnchors(
  pool: pg.Pool,
  orderId: string,
  expectedRevision: number
): Promise<readonly SourceLockRequest[]> {
  const oRes = await pool.query<{
    showtime_id: string;
    cinema_id: string;
    business_date: string | null;
  }>(
    `SELECT o."showtime_id", st."cinema_id", scs."business_date"::text AS "business_date"
     FROM "booking_orders" o
     INNER JOIN "booking_showtimes" st ON st."showtime_id" = o."showtime_id"
     LEFT JOIN "booking_showtime_combo_shifts" scs
       ON scs."showtime_id" = st."showtime_id" AND scs."cinema_id" = st."cinema_id"
     WHERE o."order_id" = $1`,
    [orderId]
  );
  if (oRes.rows.length === 0) {
    return [];
  }
  const ctx = oRes.rows[0]!;
  const snapCombos = await pool.query<{ combo_id: string }>(
    `SELECT "combo_id" FROM "booking_combo_order_line_snapshots"
     WHERE "order_id" = $1 AND "revision" = $2`,
    [orderId, expectedRevision]
  );

  const reqs: SourceLockRequest[] = [sourceAnchor.showtime(ctx.showtime_id, 'SHARED')];
  for (const row of snapCombos.rows) {
    reqs.push(sourceAnchor.comboCatalog(row.combo_id, 'SHARED'));
    reqs.push(sourceAnchor.cinemaCombo(ctx.cinema_id, row.combo_id, 'SHARED'));
  }
  if (snapCombos.rows.length > 0 && ctx.business_date) {
    reqs.push(sourceAnchor.cinemaShift(ctx.cinema_id, ctx.business_date, 'SHARED'));
  }
  return reqs;
}

/**
 * Verifies Method B readiness and initiates a `booking_order_purchase_operations` attempt
 * under shared source + order + hold + voucher locks. Applies equally to `POSITIVE` and `ZERO` branches.
 */
export async function executeComboPurchaseStartWithMethodBGuard(
  pool: pg.Pool,
  cmd: StartPurchaseComboGuardCommand,
  hooks: PurchaseGuardExecutionHooks = {}
): Promise<StartPurchaseComboGuardOutcome> {
  if (cmd.assertSessionNotRevoked) {
    const valid = await cmd.assertSessionNotRevoked();
    if (!valid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'SESSION_REVOKED',
        message: 'Phiên đăng nhập đã bị thu hồi.',
        lineChanges: [],
      };
    }
  }

  try {
    const txRes = await runSourceLockTransaction<StartPurchaseComboGuardOutcome>(pool, {
      budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
      hooks: hooks.lockHooks,
      buildExpectedRequests: () =>
        buildPurchaseExpectedAnchors(pool, cmd.orderId, cmd.expectedRevision),
      executeInTx: async ({ client, attempt, lockedAnchors, lockResult }) => {
        const orderRes = await client.query<{
          order_id: string;
          subject_user_id: string;
          showtime_id: string;
          hold_id: string;
          current_revision: number;
          purchase_generation: number;
          order_status: string;
          hold_status: string;
          hold_expires_at: Date;
          total_payable_vnd: string;
          branch: 'POSITIVE' | 'ZERO';
        }>(
          `SELECT o."order_id", o."subject_user_id"::text AS "subject_user_id",
                  o."showtime_id", o."hold_id", o."current_revision",
                  o."purchase_generation", o."order_status",
                  h."status" AS "hold_status", h."expires_at" AS "hold_expires_at",
                  r."total_payable_vnd"::text AS "total_payable_vnd", r."branch"
           FROM "booking_orders" o
           INNER JOIN "booking_seat_holds" h ON h."hold_id" = o."hold_id"
           INNER JOIN "booking_order_revisions" r
             ON r."order_id" = o."order_id" AND r."revision" = o."current_revision"
           WHERE o."order_id" = $1
           FOR UPDATE OF o, h`,
          [cmd.orderId]
        );

        if (orderRes.rows.length === 0) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 404,
              code: 'ORDER_NOT_FOUND',
              message: 'Không tìm thấy đơn đặt vé.',
              lineChanges: [],
            },
          };
        }
        const order = orderRes.rows[0]!;
        if (order.subject_user_id !== cmd.subjectUserId) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 403,
              code: 'RESOURCE_FORBIDDEN',
              message: 'Không có quyền bắt đầu mua đơn của chủ thể khác.',
              lineChanges: [],
            },
          };
        }
        if (
          order.current_revision !== cmd.expectedRevision ||
          order.purchase_generation !== cmd.expectedPurchaseGeneration
        ) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'ORDER_REVISION_CHANGED',
              message: 'Phiên bản đơn hoặc thế hệ mua đã thay đổi.',
              lineChanges: [],
              orderRef: {
                orderId: order.order_id,
                revision: order.current_revision,
                purchaseGeneration: order.purchase_generation,
              },
            },
          };
        }
        if (order.order_status !== 'OPEN') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'PURCHASE_LOCKED',
              message: 'Đơn đang xử lý mua hoặc đã hoàn tất.',
              lineChanges: [],
              orderRef: {
                orderId: order.order_id,
                revision: order.current_revision,
                purchaseGeneration: order.purchase_generation,
              },
            },
          };
        }

        const showtime = await readShowtimeAndShiftContext(client, order.showtime_id);
        if (!showtime) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: 'Không thể xác minh suất chiếu tại mốc bắt đầu mua.',
              lineChanges: [],
            },
          };
        }

        const pricedComboCountRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS "cnt"
           FROM "booking_order_priced_lines"
           WHERE "order_id" = $1 AND "revision" = $2 AND "line_kind" = 'COMBO'`,
          [order.order_id, order.current_revision]
        );
        const pricedComboCount = Number.parseInt(pricedComboCountRes.rows[0]!.cnt, 10);

        const snapsRes = await client.query<ComboSnapshotRow>(
          `SELECT "line_id", "combo_id", "combo_name", "components_json", "fulfillment_method",
                  "pickup_shift_id", "pickup_business_date"::text AS "pickup_business_date",
                  "pickup_timezone", "pickup_opens_at_utc", "pickup_closes_at_utc"
           FROM "booking_combo_order_line_snapshots"
           WHERE "order_id" = $1 AND "revision" = $2
           ORDER BY "combo_id" ASC`,
          [order.order_id, order.current_revision]
        );
        if (pricedComboCount > snapsRes.rows.length) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message:
                'Bản chốt combo thiếu dữ liệu ca hoặc thành phần đã lưu (unverified historical snapshot).',
              lineChanges: [],
            },
          };
        }

        const verifiedReqs: SourceLockRequest[] = [sourceAnchor.showtime(showtime.showtimeId, 'SHARED')];
        for (const s of snapsRes.rows) {
          verifiedReqs.push(sourceAnchor.comboCatalog(s.combo_id, 'SHARED'));
          verifiedReqs.push(sourceAnchor.cinemaCombo(showtime.cinemaId, s.combo_id, 'SHARED'));
        }
        if (snapsRes.rows.length > 0 && showtime.businessDate) {
          verifiedReqs.push(
            sourceAnchor.cinemaShift(showtime.cinemaId, showtime.businessDate, 'SHARED')
          );
        }
        const verifiedCanonical = canonicalizeAndOrderSourceAnchors(verifiedReqs);
        if (!canonicalAnchorSetsMatch(lockedAnchors, verifiedCanonical)) {
          return {
            kind: 'RETRY_REEVALUATE',
            reason: 'Order revision or showtime shift anchor changed before B-05 purchase guard.',
          };
        }

        const vResQuery = await client.query<{
          reservation_id: string;
          voucher_id: string;
          status: string;
          v_status: string;
          valid_from_utc: Date;
          valid_until_utc: Date;
        }>(
          `SELECT r."reservation_id", r."voucher_id", r."status",
                  v."status" AS "v_status", v."valid_from_utc", v."valid_until_utc"
           FROM "booking_order_voucher_reservations" r
           INNER JOIN "booking_vouchers" v ON v."voucher_id" = r."voucher_id"
           WHERE r."order_id" = $1 AND r."status" = 'RESERVED'
           FOR UPDATE OF r, v`,
          [order.order_id]
        );

        const rawDbClock = await reReadDbClockTimestamp(client);
        const nowDate = hooks.clockNow ? hooks.clockNow() : rawDbClock;
        if (hooks.afterPostWaitClockRead) {
          await hooks.afterPostWaitClockRead({ client, attempt, dbClock: nowDate });
        }

        if (cmd.assertSessionNotRevoked) {
          const stillValid = await cmd.assertSessionNotRevoked();
          if (!stillValid) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 401,
                code: 'SESSION_REVOKED',
                message: 'Phiên đăng nhập đã bị thu hồi trước khi bắt đầu mua.',
                lineChanges: [],
              },
            };
          }
        }

        if (order.hold_status !== 'ACTIVE' || order.hold_expires_at.getTime() <= nowDate.getTime()) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'HOLD_EXPIRED',
              message: 'Thời hạn giữ ghế đã hết trước khi bắt đầu mua.',
              lineChanges: [],
            },
          };
        }

        if (
          showtime.saleStatus !== 'ACTIVE' ||
          nowDate.getTime() >= Date.parse(showtime.saleCutoffAtUtc)
        ) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'ORDER_REVISION_CHANGED',
              message: 'Suất chiếu không còn hợp lệ để bắt đầu mua.',
              lineChanges: [],
            },
          };
        }

        if (vResQuery.rows.length > 0) {
          const vr = vResQuery.rows[0]!;
          if (
            vr.v_status !== 'ACTIVE' ||
            nowDate.getTime() < vr.valid_from_utc.getTime() ||
            nowDate.getTime() > vr.valid_until_utc.getTime()
          ) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'VOUCHER_UNAVAILABLE',
                message: 'Mã ưu đãi trên đơn đã hết hiệu lực hoặc bị thu hồi.',
                lineChanges: [],
              },
            };
          }
        }

        if (snapsRes.rows.length > 0) {
          let liveMap: Awaited<ReturnType<typeof readComboSourceRecordsByIds>>;
          try {
            liveMap = await readComboSourceRecordsByIds(
              client,
              showtime.cinemaId,
              snapsRes.rows.map((s) => s.combo_id)
            );
          } catch (err) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 503,
                code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
                message: (err as Error).message,
                lineChanges: [],
              },
            };
          }

          const lineChanges: ComboLineChangeDetail[] = [];
          for (const snap of snapsRes.rows) {
            const live = liveMap.get(snap.combo_id);
            const reasons: ComboLineChangeReasonCode[] = [];

            if (!live || !live.isChainActive) {
              reasons.push('CATALOG_INACTIVE');
            } else {
              if (!live.cinemaRowExists || !live.isCinemaAvailable) {
                reasons.push('CINEMA_UNAVAILABLE');
              }
              if (
                live.name !== snap.combo_name ||
                !deepEqualComponents(live.components, snap.components_json) ||
                live.fulfillmentMethod !== snap.fulfillment_method
              ) {
                reasons.push('COMPONENTS_CHANGED');
              }
            }

            const snapShift: ComboServiceShift = {
              shiftId: snap.pickup_shift_id,
              businessDate: snap.pickup_business_date,
              timezone: snap.pickup_timezone,
              opensAtUtc: snap.pickup_opens_at_utc.toISOString(),
              closesAtUtc: snap.pickup_closes_at_utc.toISOString(),
            };
            if (!showtime.pickupWindow) {
              reasons.push('PICKUP_WINDOW_UNAVAILABLE');
            } else if (!bookingComboLineEqualShift(showtime.pickupWindow, snapShift)) {
              reasons.push('PICKUP_WINDOW_CHANGED');
            }

            if (reasons.length > 0) {
              lineChanges.push(
                sanitizeComboLineChangeDetail(
                  {
                    comboId: snap.combo_id,
                    reasonCodes: reasons,
                    currentName: live?.name ?? null,
                    currentUnitPriceVnd:
                      live && live.isChainActive && live.isCinemaAvailable
                        ? live.unitPriceVnd.toString()
                        : null,
                    currentPickupWindow: showtime.pickupWindow,
                  },
                  {
                    callerCanReadOffer: cmd.callerCanReadOffer ?? true,
                    coreVerifiedCurrentSource: true,
                  }
                )
              );
            }
          }

          if (lineChanges.length > 0) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'COMBO_REVIEW_REQUIRED',
                message:
                  'Combo hoặc ca nhận trên đơn đã thay đổi thực chất; vui lòng xem lại trước khi bắt đầu mua.',
                lineChanges,
                orderRef: {
                  orderId: order.order_id,
                  revision: order.current_revision,
                  purchaseGeneration: order.purchase_generation,
                },
              },
            };
          }
        }

        const nowIso = nowDate.toISOString();
        const purchaseOpId = `pop-${crypto.randomUUID()}`;
        const payableBig = BigInt(order.total_payable_vnd);

        await client.query(
          `UPDATE "booking_orders"
           SET "order_status" = 'PURCHASE_IN_PROGRESS', "updated_at" = $2::timestamptz
           WHERE "order_id" = $1`,
          [order.order_id, nowIso]
        );

        if (vResQuery.rows.length > 0) {
          await client.query(
            `UPDATE "booking_order_voucher_reservations"
             SET "status" = 'HANDED_OFF', "updated_at" = $2::timestamptz
             WHERE "reservation_id" = $1`,
            [vResQuery.rows[0]!.reservation_id, nowIso]
          );
        }

        let gatewayCalled = false;
        if (order.branch === 'POSITIVE' && cmd.onPositiveGatewayCall) {
          gatewayCalled = true;
          await cmd.onPositiveGatewayCall({ purchaseOpId, payableVnd: payableBig });
        }

        await client.query(
          `INSERT INTO "booking_order_purchase_operations" (
             "purchase_op_id", "order_id", "revision", "generation", "payable_vnd", "branch",
             "payment_method", "status", "gateway_call_count", "created_at", "updated_at"
           ) VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, 'PROCESSING', $8, $9::timestamptz, $9::timestamptz)`,
          [
            purchaseOpId,
            order.order_id,
            order.current_revision,
            order.purchase_generation,
            order.total_payable_vnd,
            order.branch,
            order.branch === 'ZERO' ? 'ZERO_DIRECT' : 'PARTNER_GATEWAY',
            gatewayCalled ? 1 : 0,
            nowIso,
          ]
        );

        return {
          kind: 'COMMIT',
          value: {
            ok: true,
            purchaseOpId,
            orderId: order.order_id,
            revision: order.current_revision,
            generation: order.purchase_generation,
            branch: order.branch,
            payableVnd: order.total_payable_vnd,
            gatewayCalled,
            dbClockIsoUtc: lockResult.dbClockIsoUtc,
          },
        };
      },
    });

    return txRes.value;
  } catch (err) {
    if (err instanceof SourceLockProtocolError) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: err.message,
        lineChanges: [],
      };
    }
    throw err;
  }
}

/**
 * B-06 Outcome Settlement Seam (supports both SUCCEEDED purchase confirmation writing immutable
 * `booking_combo_purchased_handovers` and FAILED terminal outcome unlocking REVISE under FR-11).
 */
export async function settlePurchaseOperationOutcome(
  pool: pg.Pool,
  params: {
    readonly purchaseOpId: string;
    readonly result: 'SUCCEEDED' | 'FAILED';
    readonly clockNow?: () => Date;
  }
): Promise<{ readonly settled: boolean; readonly newPurchaseGeneration: number | null }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const clockRes = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
    const nowDate = params.clockNow ? params.clockNow() : clockRes.rows[0]!.db_now;
    const nowIso = nowDate.toISOString();

    const opRes = await client.query<{
      purchase_op_id: string;
      order_id: string;
      revision: number;
      generation: number;
      branch: 'POSITIVE' | 'ZERO';
      status: string;
    }>(
      `SELECT "purchase_op_id", "order_id", "revision", "generation", "branch", "status"
       FROM "booking_order_purchase_operations"
       WHERE "purchase_op_id" = $1
       FOR UPDATE`,
      [params.purchaseOpId]
    );
    if (opRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { settled: false, newPurchaseGeneration: null };
    }
    const op = opRes.rows[0]!;
    if (op.status !== 'PROCESSING' && op.status !== 'AMBIGUOUS') {
      await client.query('COMMIT');
      return { settled: false, newPurchaseGeneration: op.generation };
    }

    const orderRes = await client.query<{
      order_id: string;
      showtime_id: string;
      hold_id: string;
      cinema_id: string;
      purchase_generation: number;
    }>(
      `SELECT o."order_id", o."showtime_id", o."hold_id", st."cinema_id", o."purchase_generation"
       FROM "booking_orders" o
       INNER JOIN "booking_showtimes" st ON st."showtime_id" = o."showtime_id"
       WHERE o."order_id" = $1
       FOR UPDATE OF o`,
      [op.order_id]
    );
    const order = orderRes.rows[0]!;

    await client.query(
      `UPDATE "booking_order_purchase_operations"
       SET "status" = $2, "updated_at" = $3::timestamptz
       WHERE "purchase_op_id" = $1`,
      [op.purchase_op_id, params.result, nowIso]
    );

    if (params.result === 'FAILED') {
      const nextGen = order.purchase_generation + 1;
      await client.query(
        `UPDATE "booking_orders"
         SET "order_status" = 'OPEN',
             "purchase_generation" = $2,
             "updated_at" = $3::timestamptz
         WHERE "order_id" = $1`,
        [order.order_id, nextGen, nowIso]
      );
      await client.query(
        `UPDATE "booking_order_voucher_reservations"
         SET "status" = 'RESERVED', "updated_at" = $2::timestamptz
         WHERE "order_id" = $1 AND "status" = 'HANDED_OFF'`,
        [order.order_id, nowIso]
      );
      await client.query('COMMIT');
      return { settled: true, newPurchaseGeneration: nextGen };
    }

    await client.query(
      `UPDATE "booking_orders"
       SET "order_status" = 'CONFIRMED', "confirmed_at" = $2::timestamptz, "updated_at" = $2::timestamptz
       WHERE "order_id" = $1`,
      [order.order_id, nowIso]
    );
    await client.query(
      `UPDATE "booking_seat_holds" SET "status" = 'CONVERTED' WHERE "hold_id" = $1`,
      [order.hold_id]
    );
    await client.query(
      `UPDATE "booking_showtime_seat_allocations"
       SET "allocation_type" = 'TICKET', "hold_id" = NULL, "ticket_id" = $2, "expires_at" = NULL, "updated_at" = $3::timestamptz
       WHERE "hold_id" = $1`,
      [order.hold_id, `ticket-${order.order_id}`, nowIso]
    );
    const vResUpdate = await client.query<{ voucher_id: string }>(
      `UPDATE "booking_order_voucher_reservations"
       SET "status" = 'CONSUMED', "updated_at" = $2::timestamptz
       WHERE "order_id" = $1 AND "status" = 'HANDED_OFF'
       RETURNING "voucher_id"`,
      [order.order_id, nowIso]
    );
    if (vResUpdate.rows.length > 0) {
      await client.query(
        `UPDATE "booking_vouchers"
         SET "reserved_count" = GREATEST(0, "reserved_count" - 1),
             "used_count" = "used_count" + 1
         WHERE "voucher_id" = $1`,
        [vResUpdate.rows[0]!.voucher_id]
      );
    }

    const snapLines = await client.query<{
      line_id: string;
      combo_id: string;
      combo_name: string;
      components_json: unknown;
      quantity: number;
      unit_price_vnd: string;
      fulfillment_method: string;
      pickup_shift_id: string;
      pickup_business_date: string;
      pickup_timezone: string;
      pickup_opens_at_utc: Date;
      pickup_closes_at_utc: Date;
      base_amount_vnd: string;
      discount_breakdown_json: unknown;
      payable_amount_vnd: string;
    }>(
      `SELECT *, "pickup_business_date"::text AS "pickup_business_date"
       FROM "booking_combo_order_line_snapshots"
       WHERE "order_id" = $1 AND "revision" = $2
       ORDER BY "combo_id" ASC`,
      [order.order_id, op.revision]
    );

    if (snapLines.rows.length > 0) {
      const firstShift = snapLines.rows[0]!;
      let totalComboPaid = 0n;
      for (const s of snapLines.rows) {
        totalComboPaid += BigInt(s.payable_amount_vnd);
      }

      await client.query(
        `INSERT INTO "booking_combo_purchased_handovers" (
           "order_id", "paid_revision", "purchase_generation", "branch", "cinema_id", "showtime_id",
           "pickup_shift_id", "pickup_business_date", "pickup_timezone", "pickup_opens_at_utc", "pickup_closes_at_utc",
           "total_combo_paid_vnd", "claim_status", "claimed_at_utc", "confirmed_at_utc"
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8::date, $9, $10::timestamptz, $11::timestamptz,
           $12::bigint, 'READY_FOR_PICKUP', NULL, $13::timestamptz
         )
         ON CONFLICT ("order_id") DO NOTHING`,
        [
          order.order_id,
          op.revision,
          op.generation,
          op.branch,
          order.cinema_id,
          order.showtime_id,
          firstShift.pickup_shift_id,
          firstShift.pickup_business_date,
          firstShift.pickup_timezone,
          firstShift.pickup_opens_at_utc.toISOString(),
          firstShift.pickup_closes_at_utc.toISOString(),
          totalComboPaid.toString(),
          nowIso,
        ]
      );

      for (const s of snapLines.rows) {
        await client.query(
          `INSERT INTO "booking_combo_purchased_handover_lines" (
             "order_id", "paid_revision", "line_id", "combo_id", "combo_name",
             "components_json", "quantity", "unit_price_vnd", "base_amount_vnd",
             "discount_breakdown_json", "paid_amount_vnd", "fulfillment_method"
           ) VALUES (
             $1, $2, $3, $4, $5, $6::jsonb, $7, $8::bigint, $9::bigint,
             $10::jsonb, $11::bigint, $12
           )
           ON CONFLICT ("order_id", "line_id") DO NOTHING`,
          [
            order.order_id,
            op.revision,
            s.line_id,
            s.combo_id,
            s.combo_name,
            JSON.stringify(s.components_json),
            s.quantity,
            s.unit_price_vnd,
            s.base_amount_vnd,
            JSON.stringify(s.discount_breakdown_json),
            s.payable_amount_vnd,
            s.fulfillment_method,
          ]
        );
      }
    }

    await client.query('COMMIT');
    return { settled: true, newPurchaseGeneration: order.purchase_generation };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Minimal B-08 Release Boundary under order lock verifying stale release rejects cleanly
 * and releases hold/seats/voucher while preserving order auditability.
 */
export async function releasePendingOrderCombos(
  pool: pg.Pool,
  params: {
    readonly subjectUserId: string;
    readonly orderId: string;
    readonly baseRevision: number;
    readonly holdId: string;
    readonly clockNow?: () => Date;
  }
): Promise<
  | { readonly ok: true; readonly orderStatus: 'RELEASED' | 'EXPIRED'; readonly holdStatus: 'RELEASED' | 'EXPIRED' }
  | { readonly ok: false; readonly httpStatus: 403 | 404 | 409; readonly code: string; readonly message: string }
> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const clockRes = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
    const nowDate = params.clockNow ? params.clockNow() : clockRes.rows[0]!.db_now;
    const nowIso = nowDate.toISOString();

    const orderRes = await client.query<{
      order_id: string;
      subject_user_id: string;
      hold_id: string;
      current_revision: number;
      order_status: string;
      hold_expires_at: Date;
    }>(
      `SELECT o."order_id", o."subject_user_id"::text AS "subject_user_id", o."hold_id",
              o."current_revision", o."order_status", h."expires_at" AS "hold_expires_at"
       FROM "booking_orders" o
       INNER JOIN "booking_seat_holds" h ON h."hold_id" = o."hold_id"
       WHERE o."order_id" = $1
       FOR UPDATE OF o, h`,
      [params.orderId]
    );
    if (orderRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, httpStatus: 404, code: 'ORDER_NOT_FOUND', message: 'Không tìm thấy đơn.' };
    }
    const order = orderRes.rows[0]!;
    if (order.subject_user_id !== params.subjectUserId) {
      await client.query('ROLLBACK');
      return { ok: false, httpStatus: 403, code: 'RESOURCE_FORBIDDEN', message: 'Không đủ quyền.' };
    }
    if (order.order_status === 'PURCHASE_IN_PROGRESS' || order.order_status === 'CONFIRMED') {
      await client.query('ROLLBACK');
      return {
        ok: false,
        httpStatus: 409,
        code: 'PURCHASE_LOCKED',
        message: 'Đơn đang mua hoặc đã xác nhận, không thể giải phóng.',
      };
    }
    if (order.current_revision !== params.baseRevision || order.hold_id !== params.holdId) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        httpStatus: 409,
        code: 'ORDER_REVISION_CHANGED',
        message: 'Phiên bản đơn đã thay đổi.',
      };
    }

    const terminalStatus: 'RELEASED' | 'EXPIRED' =
      order.hold_expires_at.getTime() <= nowDate.getTime() ? 'EXPIRED' : 'RELEASED';

    await client.query(
      `UPDATE "booking_orders"
       SET "order_status" = $2, "updated_at" = $3::timestamptz
       WHERE "order_id" = $1`,
      [order.order_id, terminalStatus, nowIso]
    );
    await client.query(
      `UPDATE "booking_seat_holds"
       SET "status" = $2, "released_at" = $3::timestamptz
       WHERE "hold_id" = $1`,
      [order.hold_id, terminalStatus, nowIso]
    );
    await client.query(
      `DELETE FROM "booking_showtime_seat_allocations"
       WHERE "hold_id" = $1 AND "allocation_type" = 'HOLD'`,
      [order.hold_id]
    );
    const vr = await client.query<{ reservation_id: string; voucher_id: string }>(
      `UPDATE "booking_order_voucher_reservations"
       SET "status" = $2, "updated_at" = $3::timestamptz
       WHERE "order_id" = $1 AND "status" = 'RESERVED'
       RETURNING "reservation_id", "voucher_id"`,
      [order.order_id, terminalStatus, nowIso]
    );
    if (vr.rows.length > 0) {
      await client.query(
        `UPDATE "booking_vouchers"
         SET "reserved_count" = GREATEST(0, "reserved_count" - 1)
         WHERE "voucher_id" = $1`,
        [vr.rows[0]!.voucher_id]
      );
    }

    await client.query('COMMIT');
    return { ok: true, orderStatus: terminalStatus, holdStatus: terminalStatus };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
