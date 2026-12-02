/**
 * B-03 Add Order Combos — CREATE & REVISE Source Verification, Claim/Fence & Commit Coordinator (T013 & T020).
 *
 * Implements:
 * - Short independent pre-transaction claim + confirmationId binding (`booking_idempotency_records`
 *   + `booking_confirmation_bindings`) surviving rollbacks, preventing confirmation reuse across
 *   operations, and protecting concurrent workers with monotonic `fence_token`.
 * - Outcome lookup (`lookupComboOperationOutcome`) prior to ambiguous retries.
 * - Pre-tx expected source anchor derivation (CREATE = target combos; REVISE = baseRevision UNION target).
 * - In-tx lock order (`SHOWTIME -> COMBO_CATALOG -> CINEMA_COMBO -> CINEMA_SHIFT`), post-lock
 *   anchor/link re-verification with full rollback-and-reevaluate retry (never out-of-order locking),
 *   post-wait DB `clock_timestamp()` checks, full quote/source equality checks (including equal-total
 *   edits), voucher reservation atomic swap/preserve, and atomic quote consumption on commit.
 */

import crypto from 'node:crypto';
import type pg from 'pg';
import {
  sanitizeComboLineChangeDetail,
  type ComboLineChangeDetail,
  type ComboLineChangeReasonCode,
  type ComboPendingOrderLine,
  type ComboPendingOrderView,
  type ComboQuoteLineAllocation,
  type ComboServiceShift,
} from '../../../../packages/contracts/src/booking/combo.ts';
import { bookingComboLineEqualShift, deepEqualComponents } from './combo-equality.ts';
import {
  deterministicOrderAllocationCalculator,
  type AllocatableComboLineInput,
  type AllocatableTicketLineInput,
  type AutoDiscountCampaignRule,
  type OrderAllocationCalculator,
  type VoucherDiscountSpec,
} from './combo-quote.ts';
import {
  buildComboOfferVersionToken,
  readComboSourceRecordsByIds,
  readShowtimeAndShiftContext,
} from './combo-offers.ts';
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

export type ComboWriteOperationType = 'CREATE_ORDER' | 'REVISE_ORDER';

export interface ComboCreateConfirmInput {
  readonly subjectUserId: string;
  readonly operationId: string;
  readonly confirmationId: string;
  readonly quoteId: string;
  readonly quoteVersion: number;
  readonly admissionPolicyVersion: number;
  readonly acknowledgedGroupEligibility: true;
  readonly callerCanReadOffer?: boolean;
}

export interface ComboReviseConfirmInput {
  readonly subjectUserId: string;
  readonly operationId: string;
  readonly confirmationId: string;
  readonly orderId: string;
  readonly baseRevision: number;
  readonly quoteId: string;
  readonly quoteVersion: number;
  readonly callerCanReadOffer?: boolean;
}

export interface ComboConfirmErrorOutcome {
  readonly ok: false;
  readonly httpStatus: 400 | 401 | 403 | 404 | 409 | 410 | 503;
  readonly code: string;
  readonly message: string;
  readonly operationId: string;
  readonly confirmationId: string;
  readonly lineChanges: readonly ComboLineChangeDetail[];
  readonly replayed: boolean;
  readonly currentOrderRef?: {
    readonly orderId: string;
    readonly revision: number;
    readonly purchaseGeneration: number;
  } | null;
}

export interface ComboConfirmSuccessOutcome {
  readonly ok: true;
  readonly httpStatus: 200 | 201;
  readonly operationId: string;
  readonly confirmationId: string;
  readonly order: ComboPendingOrderView;
  readonly voucherReservationId: string | null;
  readonly replayed: boolean;
}

export type ComboConfirmOutcome = ComboConfirmSuccessOutcome | ComboConfirmErrorOutcome;

export interface OperationOutcomeLookupResult {
  readonly found: boolean;
  readonly status: 'PROCESSING' | 'COMMITTED' | 'FAILED' | null;
  readonly orderId: string | null;
  readonly holdId: string | null;
  readonly orderRevision: number | null;
  readonly errorCode: string | null;
  readonly outcome: ComboConfirmOutcome | null;
}

export interface ComboConfirmExecutionHooks {
  readonly calculator?: OrderAllocationCalculator;
  readonly autoCampaign?: AutoDiscountCampaignRule | null;
  readonly eligibilityResolver?: (ctx: {
    readonly quoteId: string;
    readonly showtimeId: string;
    readonly ticketLines: readonly { lineId: string; seatIds: readonly string[] }[];
    readonly comboLines: readonly { lineId: string; comboId: string }[];
  }) => Promise<{
    readonly ticketLineEligibility?: Readonly<Record<string, boolean>>;
    readonly comboLineEligibility?: Readonly<Record<string, boolean>>;
  }>;
  readonly budget?: SourceLockBudget;
  readonly lockHooks?: SourceLockHookEvents;
  readonly afterPostWaitClockRead?: (ctx: {
    readonly client: pg.PoolClient;
    readonly attempt: number;
    readonly dbClock: Date;
  }) => Promise<void>;
  readonly beforeBusinessCommit?: (ctx: {
    readonly client: pg.PoolClient;
    readonly attempt: number;
  }) => Promise<void>;
  readonly simulateCrashBeforeCommit?: boolean;
  readonly simulateFenceLoss?: boolean;
  readonly workerInstanceId?: string;
  readonly clockNow?: () => Date;
  readonly allowExpiredLeaseTakeover?: boolean;
  readonly leaseSeconds?: number;
}

interface StoredQuoteRow {
  readonly quote_id: string;
  readonly quote_version: number;
  readonly kind: 'CREATE' | 'REVISE';
  readonly subject_user_id: string;
  readonly showtime_id: string;
  readonly order_id: string | null;
  readonly hold_id: string | null;
  readonly base_revision: number | null;
  readonly seat_ids_json: string[];
  readonly combo_selections_json: Array<{ comboId: string; quantity: number }>;
  readonly voucher_id: string | null;
  readonly canonical_digest: string;
  readonly lines_json: {
    readonly ticketLines: Array<{
      lineId: string;
      seatIds: string[];
      label: string;
      baseAmountVnd: string;
      autoDiscountVnd: string;
      autoDiscountCampaignId: string | null;
      voucherDiscountVnd: string;
      payableAmountVnd: string;
      eligibleForVoucher?: boolean;
    }>;
    readonly comboLines: ComboQuoteLineAllocation[];
    readonly comboLineEligibility?: Readonly<Record<string, boolean>>;
    readonly autoCampaignId: string | null;
    readonly autoCampaign?: {
      readonly campaignId: string;
      readonly targetKind: 'ALL' | 'TICKET' | 'COMBO';
      readonly amountVnd: string;
    } | null;
  };
  readonly total_base_vnd: string;
  readonly total_auto_discount_vnd: string;
  readonly total_voucher_discount_vnd: string;
  readonly total_payable_vnd: string;
  readonly status: 'ACTIVE' | 'CONSUMED' | 'EXPIRED';
  readonly expires_at: Date;
}

function hashOperationPayload(payload: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function effectiveNow(dbClock: Date, clockNow?: () => Date): Date {
  return clockNow ? clockNow() : dbClock;
}

/** Looks up prior idempotent outcome BEFORE resending a lost or timed-out CREATE/REVISE command. */
export async function lookupComboOperationOutcome(
  pool: pg.Pool,
  params: {
    readonly subjectUserId: string;
    readonly operationType: ComboWriteOperationType;
    readonly operationId: string;
  }
): Promise<OperationOutcomeLookupResult> {
  const res = await pool.query<{
    status: 'PROCESSING' | 'COMMITTED' | 'FAILED';
    order_id: string | null;
    hold_id: string | null;
    order_revision: number | null;
    error_code: string | null;
    outcome_json: ComboConfirmOutcome | null;
  }>(
    `SELECT "status", "order_id", "hold_id", "order_revision", "error_code", "outcome_json"
     FROM "booking_idempotency_records"
     WHERE "subject_user_id" = $1::uuid
       AND "operation_type" = $2
       AND "operation_id" = $3::uuid`,
    [params.subjectUserId, params.operationType, params.operationId]
  );

  if (res.rows.length === 0) {
    return {
      found: false,
      status: null,
      orderId: null,
      holdId: null,
      orderRevision: null,
      errorCode: null,
      outcome: null,
    };
  }
  const row = res.rows[0]!;
  return {
    found: true,
    status: row.status,
    orderId: row.order_id,
    holdId: row.hold_id,
    orderRevision: row.order_revision,
    errorCode: row.error_code,
    outcome: row.outcome_json
      ? {
          ...row.outcome_json,
          replayed: true,
        }
      : null,
  };
}

type ClaimStepResult =
  | { readonly kind: 'CLAIMED'; readonly fenceToken: bigint }
  | { readonly kind: 'REPLAY'; readonly outcome: ComboConfirmOutcome }
  | { readonly kind: 'REJECT'; readonly errorOutcome: ComboConfirmErrorOutcome };

/** Short independent claim & confirmation binding transaction (survives business rollbacks). */
async function claimOperationAndBindConfirmation(
  pool: pg.Pool,
  params: {
    readonly subjectUserId: string;
    readonly operationType: ComboWriteOperationType;
    readonly operationId: string;
    readonly confirmationId: string;
    readonly quoteId: string;
    readonly quoteVersion: number;
    readonly requestHash: string;
    readonly canonicalDigest: string;
    readonly workerInstanceId: string;
    readonly allowExpiredLeaseTakeover: boolean;
    readonly leaseSeconds: number;
    readonly clockNow?: () => Date;
  }
): Promise<ClaimStepResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const clockRes = await client.query<{ db_now: Date }>(`SELECT clock_timestamp() AS "db_now"`);
    const nowDate = effectiveNow(clockRes.rows[0]!.db_now, params.clockNow);
    const issuedIso = nowDate.toISOString();
    const admissionUntilIso = new Date(nowDate.getTime() + 24 * 3600 * 1000).toISOString();
    const retainUntilIso = admissionUntilIso;
    const lockedUntilIso = new Date(nowDate.getTime() + params.leaseSeconds * 1000).toISOString();

    const existingOpRes = await client.query<{
      request_hash: string;
      confirmation_id: string | null;
      status: 'PROCESSING' | 'COMMITTED' | 'FAILED';
      fence_token: string;
      locked_until: Date;
      outcome_json: ComboConfirmOutcome | null;
    }>(
      `SELECT "request_hash", "confirmation_id"::text AS "confirmation_id", "status",
              "fence_token"::text AS "fence_token", "locked_until", "outcome_json"
       FROM "booking_idempotency_records"
       WHERE "subject_user_id" = $1::uuid
         AND "operation_type" = $2
         AND "operation_id" = $3::uuid
       FOR UPDATE`,
      [params.subjectUserId, params.operationType, params.operationId]
    );

    if (existingOpRes.rows.length > 0) {
      const opRow = existingOpRes.rows[0]!;
      if (
        opRow.request_hash !== params.requestHash ||
        (opRow.confirmation_id &&
          opRow.confirmation_id.toLowerCase() !== params.confirmationId.toLowerCase())
      ) {
        await client.query('COMMIT');
        return {
          kind: 'REJECT',
          errorOutcome: {
            ok: false,
            httpStatus: 409,
            code: 'OPERATION_MISMATCH',
            message: 'Mã thao tác đã dùng cho nội dung hoặc xác nhận khác.',
            operationId: params.operationId,
            confirmationId: params.confirmationId,
            lineChanges: [],
            replayed: false,
          },
        };
      }

      if ((opRow.status === 'COMMITTED' || opRow.status === 'FAILED') && opRow.outcome_json) {
        await client.query('COMMIT');
        return {
          kind: 'REPLAY',
          outcome: { ...opRow.outcome_json, replayed: true },
        };
      }

      const leaseExpired = opRow.locked_until.getTime() <= nowDate.getTime();
      if (!leaseExpired && !params.allowExpiredLeaseTakeover) {
        await client.query('COMMIT');
        return {
          kind: 'REJECT',
          errorOutcome: {
            ok: false,
            httpStatus: 409,
            code: 'OPERATION_MISMATCH',
            message: 'Thao tác đang được xử lý; vui lòng tra cứu kết quả trước khi gửi lại.',
            operationId: params.operationId,
            confirmationId: params.confirmationId,
            lineChanges: [],
            replayed: false,
          },
        };
      }

      const nextFenceRes = await client.query<{ fence_token: string }>(
        `UPDATE "booking_idempotency_records"
         SET "owner_instance_id" = $4,
             "fence_token" = "fence_token" + 1,
             "locked_until" = $5::timestamptz,
             "updated_at" = $6::timestamptz
         WHERE "subject_user_id" = $1::uuid
           AND "operation_type" = $2
           AND "operation_id" = $3::uuid
         RETURNING "fence_token"::text AS "fence_token"`,
        [
          params.subjectUserId,
          params.operationType,
          params.operationId,
          params.workerInstanceId,
          lockedUntilIso,
          issuedIso,
        ]
      );
      await client.query('COMMIT');
      return { kind: 'CLAIMED', fenceToken: BigInt(nextFenceRes.rows[0]!.fence_token) };
    }

    const existingConfRes = await client.query<{
      operation_type: string;
      operation_id: string;
    }>(
      `SELECT "operation_type", "operation_id"::text AS "operation_id"
       FROM "booking_confirmation_bindings"
       WHERE "subject_user_id" = $1::uuid
         AND "confirmation_id" = $2::uuid
       FOR UPDATE`,
      [params.subjectUserId, params.confirmationId]
    );

    if (existingConfRes.rows.length > 0) {
      const bound = existingConfRes.rows[0]!;
      if (
        bound.operation_id.toLowerCase() !== params.operationId.toLowerCase() ||
        bound.operation_type !== params.operationType
      ) {
        await client.query('COMMIT');
        return {
          kind: 'REJECT',
          errorOutcome: {
            ok: false,
            httpStatus: 409,
            code: 'CONFIRMATION_ALREADY_BOUND',
            message: 'Mã xác nhận đã được gắn với một lệnh trước đó.',
            operationId: params.operationId,
            confirmationId: params.confirmationId,
            lineChanges: [],
            replayed: false,
          },
        };
      }
    } else {
      await client.query(
        `INSERT INTO "booking_confirmation_bindings" (
           "subject_user_id", "confirmation_id", "operation_type", "operation_id",
           "quote_id", "quote_version", "canonical_digest", "issued_at", "retain_until", "created_at"
         ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8::timestamptz, $9::timestamptz, $8::timestamptz)`,
        [
          params.subjectUserId,
          params.confirmationId,
          params.operationType,
          params.operationId,
          params.quoteId,
          params.quoteVersion,
          params.canonicalDigest,
          issuedIso,
          retainUntilIso,
        ]
      );
    }

    await client.query(
      `INSERT INTO "booking_idempotency_records" (
         "subject_user_id", "operation_type", "operation_id", "request_hash",
         "confirmation_id", "status", "owner_instance_id", "fence_token",
         "locked_until", "issued_at", "admission_until", "created_at", "updated_at"
       ) VALUES ($1::uuid, $2, $3::uuid, $4, $5::uuid, 'PROCESSING', $6, 1, $7::timestamptz, $8::timestamptz, $9::timestamptz, $8::timestamptz, $8::timestamptz)`,
      [
        params.subjectUserId,
        params.operationType,
        params.operationId,
        params.requestHash,
        params.confirmationId,
        params.workerInstanceId,
        lockedUntilIso,
        issuedIso,
        admissionUntilIso,
      ]
    );

    await client.query('COMMIT');
    return { kind: 'CLAIMED', fenceToken: 1n };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Records rejected terminal business outcome under fence guard after business tx rollback. */
async function recordFailedOperationOutcome(
  pool: pg.Pool,
  params: {
    readonly subjectUserId: string;
    readonly operationType: ComboWriteOperationType;
    readonly operationId: string;
    readonly expectedFenceToken: bigint;
    readonly outcome: ComboConfirmErrorOutcome;
    readonly clockNow?: () => Date;
  }
): Promise<void> {
  const clockNowIso = (params.clockNow ? params.clockNow() : new Date()).toISOString();
  const cleanupAfterIso = new Date(Date.parse(clockNowIso) + 25 * 3600 * 1000).toISOString();
  await pool.query(
    `UPDATE "booking_idempotency_records"
     SET "status" = 'FAILED',
         "terminal_at" = $5::timestamptz,
         "cleanup_after" = GREATEST("admission_until", $6::timestamptz),
         "http_status" = $7,
         "error_code" = $8,
         "outcome_json" = $9::jsonb,
         "updated_at" = $5::timestamptz
     WHERE "subject_user_id" = $1::uuid
       AND "operation_type" = $2
       AND "operation_id" = $3::uuid
       AND "fence_token" = $4::bigint`,
    [
      params.subjectUserId,
      params.operationType,
      params.operationId,
      params.expectedFenceToken.toString(),
      clockNowIso,
      cleanupAfterIso,
      params.outcome.httpStatus,
      params.outcome.code,
      JSON.stringify(params.outcome),
    ]
  );
}

interface PreTxQuoteVerificationState {
  readonly quoteFound: boolean;
  readonly quoteId: string;
  readonly showtimePricingVersion: string | null;
  readonly seatPricesBySeatId: Readonly<Record<string, string>>;
  readonly ticketPricingComplete: boolean;
  readonly voucherSpec: VoucherDiscountSpec | null;
  readonly pickupWindow: ComboServiceShift | null;
  readonly comboLiveSnapshots: Readonly<
    Record<
      string,
      {
        readonly isChainActive: boolean;
        readonly isCinemaAvailable: boolean;
        readonly name: string;
        readonly unitPriceVnd: string;
        readonly fulfillmentMethod: string;
        readonly components: readonly { name: string; quantity: number; unit: string }[];
      }
    >
  >;
  readonly expectedAllocation: {
    readonly totalBaseVnd: string;
    readonly totalAutoDiscountVnd: string;
    readonly totalVoucherDiscountVnd: string;
    readonly totalPayableVnd: string;
    readonly ticketLines: readonly {
      readonly lineId: string;
      readonly baseAmountVnd: string;
      readonly autoDiscountVnd: string;
      readonly voucherDiscountVnd: string;
      readonly payableAmountVnd: string;
    }[];
    readonly comboLines: readonly {
      readonly lineId: string;
      readonly comboId: string;
      readonly name: string;
      readonly unitPriceVnd: string;
      readonly baseAmountVnd: string;
      readonly autoDiscountVnd: string;
      readonly autoDiscountCampaignId: string | null;
      readonly voucherDiscountVnd: string;
      readonly payableAmountVnd: string;
      readonly discountBreakdown: readonly {
        readonly sourceKind: 'AUTO_CAMPAIGN' | 'VOUCHER';
        readonly sourceId: string;
        readonly amountVnd: string;
      }[];
    }[];
  } | null;
}

async function readLiveSeatPricesMap(
  client: pg.PoolClient,
  showtimeId: string,
  seatIds: readonly string[]
): Promise<{
  readonly pricesBySeatId: Readonly<Record<string, string>>;
  readonly complete: boolean;
}> {
  if (seatIds.length === 0) {
    return { pricesBySeatId: {}, complete: true };
  }
  const res = await client.query<{ seat_id: string; price_vnd: string }>(
    `SELECT ls."seat_id", tpr."price_vnd"::text AS "price_vnd"
     FROM "booking_showtimes" st
     INNER JOIN "booking_layout_seats" ls
       ON ls."layout_id" = st."layout_id"
      AND ls."seat_id" = ANY($2::text[])
     INNER JOIN "booking_ticket_pricing_rules" tpr
       ON tpr."showtime_id" = st."showtime_id"
      AND tpr."pricing_version" = st."pricing_version"
      AND tpr."seat_type" = ls."seat_type"
     WHERE st."showtime_id" = $1
     ORDER BY ls."seat_id" ASC`,
    [showtimeId, [...seatIds]]
  );
  const prices: Record<string, string> = {};
  for (const row of res.rows) {
    prices[row.seat_id] = row.price_vnd;
  }
  const complete = seatIds.every((sid) => prices[sid] !== undefined);
  return { pricesBySeatId: prices, complete };
}

function sameVoucherSpec(a: VoucherDiscountSpec | null, b: VoucherDiscountSpec | null): boolean {
  if (a === null && b === null) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.voucherId === b.voucherId &&
    a.code === b.code &&
    a.targetScope === b.targetScope &&
    a.discountKind === b.discountKind &&
    a.discountValue === b.discountValue &&
    a.maxDiscountVnd === b.maxDiscountVnd
  );
}

function sameDiscountBreakdown(
  a: readonly { sourceKind: 'AUTO_CAMPAIGN' | 'VOUCHER'; sourceId: string; amountVnd: string }[],
  b: readonly { sourceKind: 'AUTO_CAMPAIGN' | 'VOUCHER'; sourceId: string; amountVnd: string }[]
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.sourceKind !== y.sourceKind || x.sourceId !== y.sourceId || x.amountVnd !== y.amountVnd) {
      return false;
    }
  }
  return true;
}

/**
 * Computes authoritative order allocation STRICTLY OUTSIDE write-lock transactions (D04/B01-R11).
 * Resolves ticket pricing, live combo offers/shifts, voucher terms, and line-level voucher
 * eligibility in a consistent read-only snapshot, then runs `OrderAllocationCalculator` before locking.
 */
async function preparePreTxQuoteVerificationState(
  pool: pg.Pool,
  quoteId: string,
  hooks: ComboConfirmExecutionHooks
): Promise<PreTxQuoteVerificationState> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const qRes = await client.query<StoredQuoteRow>(
      `SELECT * FROM "booking_quotes" WHERE "quote_id" = $1`,
      [quoteId]
    );
    if (qRes.rows.length === 0) {
      await client.query('COMMIT');
      return {
        quoteFound: false,
        quoteId,
        showtimePricingVersion: null,
        seatPricesBySeatId: {},
        ticketPricingComplete: false,
        voucherSpec: null,
        pickupWindow: null,
        comboLiveSnapshots: {},
        expectedAllocation: null,
      };
    }

    const quote = qRes.rows[0]!;
    const showtime = await readShowtimeAndShiftContext(client, quote.showtime_id);
    const { pricesBySeatId, complete: ticketPricingComplete } = await readLiveSeatPricesMap(
      client,
      quote.showtime_id,
      quote.seat_ids_json
    );

    let voucherSpec: VoucherDiscountSpec | null = null;
    if (quote.voucher_id) {
      const vRes = await client.query<{
        voucher_id: string;
        code: string;
        target_scope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
        discount_kind: 'FIXED' | 'PERCENT';
        discount_value: string;
        max_discount_vnd: string | null;
      }>(
        `SELECT "voucher_id", "code", "target_scope", "discount_kind",
                "discount_value"::text AS "discount_value", "max_discount_vnd"::text AS "max_discount_vnd"
         FROM "booking_vouchers" WHERE "voucher_id" = $1`,
        [quote.voucher_id]
      );
      if (vRes.rows.length > 0) {
        const v = vRes.rows[0]!;
        voucherSpec = {
          voucherId: v.voucher_id,
          code: v.code,
          targetScope: v.target_scope,
          discountKind: v.discount_kind,
          discountValue: BigInt(v.discount_value),
          maxDiscountVnd: v.max_discount_vnd ? BigInt(v.max_discount_vnd) : null,
        };
      }
    }

    const comboLines = quote.lines_json.comboLines ?? [];
    const liveMap =
      showtime && comboLines.length > 0
        ? await readComboSourceRecordsByIds(
            client,
            showtime.cinemaId,
            comboLines.map((c) => c.comboId)
          )
        : new Map();

    await client.query('COMMIT');

    const resolvedEligibility = hooks.eligibilityResolver
      ? await hooks.eligibilityResolver({
          quoteId: quote.quote_id,
          showtimeId: quote.showtime_id,
          ticketLines: quote.lines_json.ticketLines.map((t) => ({
            lineId: t.lineId,
            seatIds: t.seatIds,
          })),
          comboLines: comboLines.map((c) => ({
            lineId: c.lineId,
            comboId: c.comboId,
          })),
        })
      : null;

    const comboLiveSnapshots: Record<
      string,
      {
        readonly isChainActive: boolean;
        readonly isCinemaAvailable: boolean;
        readonly name: string;
        readonly unitPriceVnd: string;
        readonly fulfillmentMethod: string;
        readonly components: readonly { name: string; quantity: number; unit: string }[];
      }
    > = {};

    const comboInputs: AllocatableComboLineInput[] = [];
    let allCombosComputable = true;

    for (const qCombo of comboLines) {
      const live = liveMap.get(qCombo.comboId);
      if (live) {
        comboLiveSnapshots[qCombo.comboId] = {
          isChainActive: live.isChainActive,
          isCinemaAvailable: live.cinemaRowExists && live.isCinemaAvailable,
          name: live.name,
          unitPriceVnd: live.unitPriceVnd.toString(),
          fulfillmentMethod: live.fulfillmentMethod,
          components: live.components,
        };
      }

      if (
        !live ||
        !live.isChainActive ||
        !live.cinemaRowExists ||
        !live.isCinemaAvailable ||
        !live.cinemaComboSourceRevision ||
        !showtime?.pickupWindow ||
        !showtime.shiftRevision ||
        !showtime.showtimeShiftRevision
      ) {
        allCombosComputable = false;
        continue;
      }

      const persistedComboElig = quote.lines_json.comboLineEligibility?.[qCombo.lineId] ?? true;
      const effectiveComboElig =
        resolvedEligibility?.comboLineEligibility?.[qCombo.lineId] ?? persistedComboElig;

      comboInputs.push({
        lineId: qCombo.lineId,
        comboId: qCombo.comboId,
        comboVersion: buildComboOfferVersionToken(
          live.comboSourceRevision,
          live.cinemaComboSourceRevision,
          showtime.shiftRevision,
          showtime.showtimeShiftRevision
        ),
        name: live.name,
        components: live.components,
        quantity: qCombo.quantity,
        unitPriceVnd: live.unitPriceVnd,
        pickupWindow: showtime.pickupWindow,
        fulfillmentMethod: live.fulfillmentMethod,
        baseAmountVnd: live.unitPriceVnd * BigInt(qCombo.quantity),
        eligibleForVoucher: effectiveComboElig,
      });
    }

    const ticketInputs: AllocatableTicketLineInput[] = quote.lines_json.ticketLines.map((t) => {
      const persistedTicketElig = t.eligibleForVoucher ?? true;
      const effectiveTicketElig =
        resolvedEligibility?.ticketLineEligibility?.[t.lineId] ?? persistedTicketElig;
      let liveBase = 0n;
      let hasAllSeats = true;
      for (const sid of t.seatIds) {
        const p = pricesBySeatId[sid];
        if (p === undefined) {
          hasAllSeats = false;
          break;
        }
        liveBase += BigInt(p);
      }
      return {
        lineId: t.lineId,
        seatIds: t.seatIds,
        label: t.label,
        baseAmountVnd: hasAllSeats ? liveBase : BigInt(t.baseAmountVnd),
        eligibleForVoucher: effectiveTicketElig,
      };
    });

    const effectiveAutoCampaign: AutoDiscountCampaignRule | null =
      hooks.autoCampaign !== undefined
        ? hooks.autoCampaign
        : quote.lines_json.autoCampaign
          ? {
              campaignId: quote.lines_json.autoCampaign.campaignId,
              targetKind: quote.lines_json.autoCampaign.targetKind,
              amountVnd: BigInt(quote.lines_json.autoCampaign.amountVnd),
            }
          : null;

    let expectedAllocation: PreTxQuoteVerificationState['expectedAllocation'] = null;
    if (allCombosComputable && (!quote.voucher_id || voucherSpec !== null)) {
      const calculator = hooks.calculator ?? deterministicOrderAllocationCalculator;
      const allocated = calculator.allocate({
        ticketLines: ticketInputs,
        comboLines: comboInputs,
        autoCampaign: effectiveAutoCampaign,
        voucher: voucherSpec,
      });

      expectedAllocation = {
        totalBaseVnd: allocated.totalBaseVnd.toString(),
        totalAutoDiscountVnd: allocated.totalAutoDiscountVnd.toString(),
        totalVoucherDiscountVnd: allocated.totalVoucherDiscountVnd.toString(),
        totalPayableVnd: allocated.totalPayableVnd.toString(),
        ticketLines: allocated.ticketLines.map((t) => ({
          lineId: t.lineId,
          baseAmountVnd: t.baseAmountVnd.toString(),
          autoDiscountVnd: t.autoDiscountVnd.toString(),
          voucherDiscountVnd: t.voucherDiscountVnd.toString(),
          payableAmountVnd: t.payableAmountVnd.toString(),
        })),
        comboLines: allocated.comboLines.map((c) => ({
          lineId: c.lineId,
          comboId: c.comboId,
          name: c.name,
          unitPriceVnd: c.unitPriceVnd.toString(),
          baseAmountVnd: c.baseAmountVnd.toString(),
          autoDiscountVnd: c.autoDiscountVnd.toString(),
          autoDiscountCampaignId: c.autoDiscountCampaignId,
          voucherDiscountVnd: c.voucherDiscountVnd.toString(),
          payableAmountVnd: c.payableAmountVnd.toString(),
          discountBreakdown: [...c.discountBreakdown],
        })),
      };
    }

    return {
      quoteFound: true,
      quoteId: quote.quote_id,
      showtimePricingVersion: showtime?.pricingVersion ?? null,
      seatPricesBySeatId: pricesBySeatId,
      ticketPricingComplete,
      voucherSpec,
      pickupWindow: showtime?.pickupWindow ?? null,
      comboLiveSnapshots,
      expectedAllocation,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Pure O(n) locked verification against live M-08, M-09, Shift, ticket pricing rules, voucher
 * terms, and pre-transaction outside-lock allocation results (executes 0 allocation math inside lock).
 */
async function evaluateLockedQuoteComboContent(
  client: pg.PoolClient,
  quote: StoredQuoteRow,
  showtime: NonNullable<Awaited<ReturnType<typeof readShowtimeAndShiftContext>>>,
  preTxState: PreTxQuoteVerificationState | null,
  callerCanReadOffer: boolean,
  voucherSpec: VoucherDiscountSpec | null
): Promise<
  | {
      readonly kind: 'OK';
      readonly sourceVersions: ReadonlyMap<
        string,
        {
          readonly comboRev: bigint;
          readonly cinemaComboRev: bigint;
          readonly shiftRev: bigint;
          readonly showtimeShiftRev: bigint;
        }
      >;
    }
  | {
      readonly kind: 'RETRY_REEVALUATE';
      readonly reason: string;
    }
  | {
      readonly kind: 'REJECT';
      readonly code: 'QUOTE_STALE' | 'BOOKING_TEMPORARILY_UNAVAILABLE';
      readonly httpStatus: 409 | 503;
      readonly message: string;
      readonly lineChanges: readonly ComboLineChangeDetail[];
    }
> {
  if (!preTxState || !preTxState.quoteFound || preTxState.quoteId !== quote.quote_id) {
    return {
      kind: 'RETRY_REEVALUATE',
      reason: 'Missing outside-lock precomputation snapshot before source commit.',
    };
  }

  const comboLines = quote.lines_json.comboLines ?? [];
  const sourceVersions = new Map<
    string,
    {
      readonly comboRev: bigint;
      readonly cinemaComboRev: bigint;
      readonly shiftRev: bigint;
      readonly showtimeShiftRev: bigint;
    }
  >();

  let liveMap = new Map<string, Awaited<ReturnType<typeof readComboSourceRecordsByIds>> extends Map<string, infer V> ? V : never>();
  if (comboLines.length > 0) {
    try {
      liveMap = await readComboSourceRecordsByIds(
        client,
        showtime.cinemaId,
        comboLines.map((l) => l.comboId)
      );
    } catch (err) {
      return {
        kind: 'REJECT',
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        httpStatus: 503,
        message: (err as Error).message,
        lineChanges: [],
      };
    }

    const lineChanges: ComboLineChangeDetail[] = [];

    for (const quotedLine of comboLines) {
      const live = liveMap.get(quotedLine.comboId);
      const reasons: ComboLineChangeReasonCode[] = [];

      if (!live) {
        reasons.push('CATALOG_INACTIVE');
      } else {
        if (!live.isChainActive) {
          reasons.push('CATALOG_INACTIVE');
        }
        if (!live.cinemaRowExists || !live.isCinemaAvailable || !live.cinemaComboSourceRevision) {
          reasons.push('CINEMA_UNAVAILABLE');
        }
        if (
          live.name !== quotedLine.name ||
          !deepEqualComponents(live.components, quotedLine.components) ||
          live.fulfillmentMethod !== quotedLine.fulfillmentMethod
        ) {
          reasons.push('COMPONENTS_CHANGED');
        }
        if (live.unitPriceVnd.toString() !== quotedLine.unitPriceVnd) {
          reasons.push('PRICE_CHANGED');
        }
      }

      if (!showtime.pickupWindow || !showtime.shiftRevision || !showtime.showtimeShiftRevision) {
        reasons.push('PICKUP_WINDOW_UNAVAILABLE');
      } else if (!bookingComboLineEqualShift(showtime.pickupWindow, quotedLine.pickupWindow)) {
        reasons.push('PICKUP_WINDOW_CHANGED');
      }

      if (
        reasons.length > 0 ||
        !live ||
        !showtime.pickupWindow ||
        !live.cinemaComboSourceRevision ||
        !showtime.shiftRevision ||
        !showtime.showtimeShiftRevision
      ) {
        lineChanges.push(
          sanitizeComboLineChangeDetail(
            {
              comboId: quotedLine.comboId,
              reasonCodes: reasons.length > 0 ? reasons : ['COMBO_UNVERIFIED'],
              currentName: live?.name ?? null,
              currentUnitPriceVnd:
                live && live.isChainActive && live.isCinemaAvailable
                  ? live.unitPriceVnd.toString()
                  : null,
              currentPickupWindow: showtime.pickupWindow,
            },
            {
              callerCanReadOffer,
              coreVerifiedCurrentSource: true,
            }
          )
        );
        continue;
      }

      sourceVersions.set(quotedLine.comboId, {
        comboRev: live.comboSourceRevision,
        cinemaComboRev: live.cinemaComboSourceRevision,
        shiftRev: showtime.shiftRevision,
        showtimeShiftRev: showtime.showtimeShiftRevision,
      });
    }

    if (lineChanges.length > 0) {
      return {
        kind: 'REJECT',
        code: 'QUOTE_STALE',
        httpStatus: 409,
        message: 'Thông tin combo hoặc ca nhận đã thay đổi kể từ lúc báo giá.',
        lineChanges,
      };
    }

    // Re-evaluate strictly outside locks if any combo/shift source drifted between pre-tx read and acquiring lock.
    for (const quotedLine of comboLines) {
      const live = liveMap.get(quotedLine.comboId);
      const preSnap = preTxState.comboLiveSnapshots[quotedLine.comboId];
      if (
        !live ||
        !preSnap ||
        live.name !== preSnap.name ||
        live.unitPriceVnd.toString() !== preSnap.unitPriceVnd ||
        live.fulfillmentMethod !== preSnap.fulfillmentMethod ||
        live.isChainActive !== preSnap.isChainActive ||
        (live.cinemaRowExists && live.isCinemaAvailable) !== preSnap.isCinemaAvailable ||
        !deepEqualComponents(live.components, preSnap.components) ||
        !preTxState.pickupWindow ||
        !showtime.pickupWindow ||
        !bookingComboLineEqualShift(showtime.pickupWindow, preTxState.pickupWindow)
      ) {
        return {
          kind: 'RETRY_REEVALUATE',
          reason: 'Combo catalog or shift drifted between outside-lock precompute and source locks.',
        };
      }
    }
  }

  // Verify live ticket prices under locked showtime match BOTH pre-tx snapshot AND confirmed quote.
  const lockedTicketPrices = await readLiveSeatPricesMap(
    client,
    showtime.showtimeId,
    quote.seat_ids_json
  );
  if (!lockedTicketPrices.complete || !preTxState.ticketPricingComplete) {
    return {
      kind: 'REJECT',
      code: 'QUOTE_STALE',
      httpStatus: 409,
      message: 'Quy tắc giá vé của suất chiếu không còn đầy đủ như lúc báo giá.',
      lineChanges: [],
    };
  }
  for (const sid of quote.seat_ids_json) {
    if (
      lockedTicketPrices.pricesBySeatId[sid] !== preTxState.seatPricesBySeatId[sid] ||
      showtime.pricingVersion !== preTxState.showtimePricingVersion
    ) {
      return {
        kind: 'RETRY_REEVALUATE',
        reason: 'Ticket pricing rule drifted between outside-lock precompute and showtime lock.',
      };
    }
  }
  for (const qTicket of quote.lines_json.ticketLines) {
    let lockedSeatSum = 0n;
    for (const sid of qTicket.seatIds) {
      lockedSeatSum += BigInt(lockedTicketPrices.pricesBySeatId[sid]!);
    }
    if (lockedSeatSum.toString() !== qTicket.baseAmountVnd) {
      return {
        kind: 'REJECT',
        code: 'QUOTE_STALE',
        httpStatus: 409,
        message: 'Giá vé trên suất chiếu đã thay đổi kể từ lúc báo giá.',
        lineChanges: [],
      };
    }
  }

  // Verify locked voucher terms match the voucher terms used in outside-lock precomputation.
  if (!sameVoucherSpec(voucherSpec, preTxState.voucherSpec)) {
    return {
      kind: 'RETRY_REEVALUATE',
      reason: 'Voucher discount rule changed between outside-lock precompute and voucher lock.',
    };
  }

  // Compare O(n) precomputed outside-lock allocation against confirmed quote totals and per-line amounts.
  const preAlloc = preTxState.expectedAllocation;
  if (!preAlloc) {
    return {
      kind: 'REJECT',
      code: 'QUOTE_STALE',
      httpStatus: 409,
      message: 'Báo giá không còn khớp chính sách phân bổ hoặc mã ưu đãi hiện hành.',
      lineChanges: [],
    };
  }

  if (
    preAlloc.totalBaseVnd !== quote.total_base_vnd ||
    preAlloc.totalAutoDiscountVnd !== quote.total_auto_discount_vnd ||
    preAlloc.totalVoucherDiscountVnd !== quote.total_voucher_discount_vnd ||
    preAlloc.totalPayableVnd !== quote.total_payable_vnd
  ) {
    return {
      kind: 'REJECT',
      code: 'QUOTE_STALE',
      httpStatus: 409,
      message: 'Tổng tiền hoặc phân bổ ưu đãi trên báo giá đã thay đổi.',
      lineChanges: comboLines.map((c) =>
        sanitizeComboLineChangeDetail(
          {
            comboId: c.comboId,
            reasonCodes: ['PRICE_CHANGED'],
            currentName: c.name,
            currentUnitPriceVnd: c.unitPriceVnd,
            currentPickupWindow: showtime.pickupWindow,
          },
          { callerCanReadOffer, coreVerifiedCurrentSource: true }
        )
      ),
    };
  }

  if (preAlloc.ticketLines.length !== quote.lines_json.ticketLines.length) {
    return {
      kind: 'REJECT',
      code: 'QUOTE_STALE',
      httpStatus: 409,
      message: 'Cơ cấu dòng vé trên báo giá đã thay đổi.',
      lineChanges: [],
    };
  }
  for (let i = 0; i < quote.lines_json.ticketLines.length; i += 1) {
    const qt = quote.lines_json.ticketLines[i]!;
    const pt = preAlloc.ticketLines[i];
    if (
      !pt ||
      pt.lineId !== qt.lineId ||
      pt.baseAmountVnd !== qt.baseAmountVnd ||
      pt.autoDiscountVnd !== qt.autoDiscountVnd ||
      pt.voucherDiscountVnd !== qt.voucherDiscountVnd ||
      pt.payableAmountVnd !== qt.payableAmountVnd
    ) {
      return {
        kind: 'REJECT',
        code: 'QUOTE_STALE',
        httpStatus: 409,
        message: 'Phân bổ giảm giá hoặc số phải trả từng dòng vé đã thay đổi.',
        lineChanges: [],
      };
    }
  }

  if (preAlloc.comboLines.length !== comboLines.length) {
    return {
      kind: 'REJECT',
      code: 'QUOTE_STALE',
      httpStatus: 409,
      message: 'Cơ cấu dòng combo trên báo giá đã thay đổi.',
      lineChanges: [],
    };
  }
  for (let i = 0; i < comboLines.length; i += 1) {
    const qLine = comboLines[i]!;
    const aLine = preAlloc.comboLines[i];
    if (
      !aLine ||
      aLine.lineId !== qLine.lineId ||
      aLine.comboId !== qLine.comboId ||
      aLine.baseAmountVnd !== qLine.baseAmountVnd ||
      aLine.payableAmountVnd !== qLine.payableAmountVnd ||
      aLine.autoDiscountVnd !== qLine.autoDiscountVnd ||
      aLine.autoDiscountCampaignId !== qLine.autoDiscountCampaignId ||
      aLine.voucherDiscountVnd !== qLine.voucherDiscountVnd ||
      !sameDiscountBreakdown(aLine.discountBreakdown, qLine.discountBreakdown)
    ) {
      return {
        kind: 'REJECT',
        code: 'QUOTE_STALE',
        httpStatus: 409,
        message: 'Phân bổ giảm giá hoặc số phải trả từng dòng combo đã thay đổi.',
        lineChanges: [
          sanitizeComboLineChangeDetail(
            {
              comboId: qLine.comboId,
              reasonCodes: ['PRICE_CHANGED'],
              currentName: aLine?.name ?? qLine.name,
              currentUnitPriceVnd: aLine ? aLine.unitPriceVnd : qLine.unitPriceVnd,
              currentPickupWindow: showtime.pickupWindow,
            },
            { callerCanReadOffer, coreVerifiedCurrentSource: true }
          ),
        ],
      };
    }
  }

  return { kind: 'OK', sourceVersions };
}

/** Builds CREATE expected source lock anchors before business transaction from quote + Core showtime shift. */
async function buildCreateExpectedAnchors(
  pool: pg.Pool,
  quoteId: string
): Promise<{
  readonly requests: readonly SourceLockRequest[];
  readonly quoteFound: boolean;
}> {
  const qRes = await pool.query<{
    showtime_id: string;
    combo_selections_json: Array<{ comboId: string }>;
  }>(
    `SELECT "showtime_id", "combo_selections_json" FROM "booking_quotes" WHERE "quote_id" = $1`,
    [quoteId]
  );
  if (qRes.rows.length === 0) {
    return { requests: [], quoteFound: false };
  }
  const q = qRes.rows[0]!;
  const stRes = await pool.query<{
    cinema_id: string;
    business_date: string | null;
  }>(
    `SELECT st."cinema_id", scs."business_date"::text AS "business_date"
     FROM "booking_showtimes" st
     LEFT JOIN "booking_showtime_combo_shifts" scs
       ON scs."showtime_id" = st."showtime_id" AND scs."cinema_id" = st."cinema_id"
     WHERE st."showtime_id" = $1`,
    [q.showtime_id]
  );
  const reqs: SourceLockRequest[] = [sourceAnchor.showtime(q.showtime_id, 'SHARED')];
  const st = stRes.rows[0];
  if (st && q.combo_selections_json.length > 0) {
    for (const item of q.combo_selections_json) {
      reqs.push(sourceAnchor.comboCatalog(item.comboId, 'SHARED'));
      reqs.push(sourceAnchor.cinemaCombo(st.cinema_id, item.comboId, 'SHARED'));
    }
    if (st.business_date) {
      reqs.push(sourceAnchor.cinemaShift(st.cinema_id, st.business_date, 'SHARED'));
    }
  }
  return { requests: reqs, quoteFound: true };
}

/** Builds REVISE expected source lock anchors = union of baseRevision comboIds and target quote comboIds. */
async function buildReviseExpectedAnchors(
  pool: pg.Pool,
  orderId: string,
  baseRevision: number,
  quoteId: string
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
  const orderCtx = oRes.rows[0]!;
  const reqs: SourceLockRequest[] = [sourceAnchor.showtime(orderCtx.showtime_id, 'SHARED')];

  const baseCombos = await pool.query<{ combo_id: string }>(
    `SELECT "combo_id" FROM "booking_combo_order_line_snapshots"
     WHERE "order_id" = $1 AND "revision" = $2`,
    [orderId, baseRevision]
  );
  const quoteCombos = await pool.query<{
    combo_selections_json: Array<{ comboId: string }>;
  }>(
    `SELECT "combo_selections_json" FROM "booking_quotes" WHERE "quote_id" = $1`,
    [quoteId]
  );

  const unionIds = new Set<string>();
  for (const r of baseCombos.rows) {
    unionIds.add(r.combo_id);
  }
  for (const r of quoteCombos.rows[0]?.combo_selections_json ?? []) {
    unionIds.add(r.comboId);
  }

  for (const cid of unionIds) {
    reqs.push(sourceAnchor.comboCatalog(cid, 'SHARED'));
    reqs.push(sourceAnchor.cinemaCombo(orderCtx.cinema_id, cid, 'SHARED'));
  }
  if (unionIds.size > 0 && orderCtx.business_date) {
    reqs.push(sourceAnchor.cinemaShift(orderCtx.cinema_id, orderCtx.business_date, 'SHARED'));
  }

  return reqs;
}

/** Reads and constructs ComboPendingOrderView for an existing order revision inside an active client. */
export async function loadPendingOrderViewInTx(
  client: pg.PoolClient,
  orderId: string,
  serverTimeUtc: string
): Promise<ComboPendingOrderView> {
  const oRes = await client.query<{
    order_id: string;
    showtime_id: string;
    cinema_id: string;
    current_revision: number;
    purchase_generation: number;
    order_status: ComboPendingOrderView['orderStatus'];
    hold_id: string;
    hold_status: ComboPendingOrderView['holdStatus'];
    hold_expires_at: Date;
    total_base_vnd: string;
    total_discount_vnd: string;
    total_payable_vnd: string;
    branch: 'POSITIVE' | 'ZERO';
    rev_created_at: Date;
  }>(
    `SELECT o."order_id", o."showtime_id", st."cinema_id", o."current_revision",
            o."purchase_generation", o."order_status",
            h."hold_id", h."status" AS "hold_status", h."expires_at" AS "hold_expires_at",
            r."total_base_vnd"::text AS "total_base_vnd",
            r."total_discount_vnd"::text AS "total_discount_vnd",
            r."total_payable_vnd"::text AS "total_payable_vnd",
            r."branch", r."created_at" AS "rev_created_at"
     FROM "booking_orders" o
     INNER JOIN "booking_showtimes" st ON st."showtime_id" = o."showtime_id"
     INNER JOIN "booking_seat_holds" h ON h."hold_id" = o."hold_id"
     INNER JOIN "booking_order_revisions" r
       ON r."order_id" = o."order_id" AND r."revision" = o."current_revision"
     WHERE o."order_id" = $1`,
    [orderId]
  );

  const o = oRes.rows[0]!;
  const snapRes = await client.query<{
    line_id: string;
    combo_id: string;
    combo_name: string;
    components_json: ComboPendingOrderLine['components'];
    quantity: number;
    unit_price_vnd: string;
    fulfillment_method: string;
    pickup_shift_id: string;
    pickup_business_date: string;
    pickup_timezone: string;
    pickup_opens_at_utc: Date;
    pickup_closes_at_utc: Date;
    base_amount_vnd: string;
    discount_breakdown_json: ComboPendingOrderLine['discountBreakdown'];
    payable_amount_vnd: string;
    source_combo_revision: string;
    source_cinema_combo_revision: string;
    source_shift_revision: string;
    source_showtime_shift_revision: string;
  }>(
    `SELECT *, "pickup_business_date"::text AS "pickup_business_date"
     FROM "booking_combo_order_line_snapshots"
     WHERE "order_id" = $1 AND "revision" = $2
     ORDER BY "combo_id" ASC`,
    [o.order_id, o.current_revision]
  );

  let orderPickupWindow: ComboServiceShift | null = null;
  const comboLines: ComboPendingOrderLine[] = snapRes.rows.map((s) => {
    const pw: ComboServiceShift = {
      shiftId: s.pickup_shift_id,
      businessDate: s.pickup_business_date,
      timezone: s.pickup_timezone,
      opensAtUtc: s.pickup_opens_at_utc.toISOString(),
      closesAtUtc: s.pickup_closes_at_utc.toISOString(),
    };
    if (!orderPickupWindow) {
      orderPickupWindow = pw;
    }
    return {
      lineId: s.line_id,
      lineKind: 'COMBO',
      comboId: s.combo_id,
      comboVersion: buildComboOfferVersionToken(
        BigInt(s.source_combo_revision),
        BigInt(s.source_cinema_combo_revision),
        BigInt(s.source_shift_revision),
        BigInt(s.source_showtime_shift_revision)
      ),
      name: s.combo_name,
      components: s.components_json,
      quantity: s.quantity,
      unitPriceVnd: s.unit_price_vnd,
      pickupWindow: pw,
      fulfillmentMethod: s.fulfillment_method,
      baseAmountVnd: s.base_amount_vnd,
      discountBreakdown: s.discount_breakdown_json,
      payableAmountVnd: s.payable_amount_vnd,
    };
  });

  return {
    orderId: o.order_id,
    showtimeId: o.showtime_id,
    cinemaId: o.cinema_id,
    currentRevision: o.current_revision,
    purchaseGeneration: o.purchase_generation,
    orderStatus: o.order_status,
    holdId: o.hold_id,
    holdStatus: o.hold_status,
    holdExpiresAt: o.hold_expires_at.toISOString(),
    serverTime: serverTimeUtc,
    totalBaseVnd: o.total_base_vnd,
    totalDiscountVnd: o.total_discount_vnd,
    totalPayableVnd: o.total_payable_vnd,
    branch: o.branch,
    pickupWindow: orderPickupWindow,
    comboLines,
    revisionCreatedAt: o.rev_created_at.toISOString(),
  };
}

/**
 * CREATE_ORDER Confirmation Coordinator (T013).
 * Verifies quote, claims idempotency/confirmation binding in short separate tx,
 * acquires ordered source locks, re-checks anchors & post-wait DB clock, rejects stale
 * edits (including equal-total) with 0 side effects, and commits hold + order + revision + snapshots.
 */
export async function confirmComboCreateOrder(
  pool: pg.Pool,
  cmd: ComboCreateConfirmInput,
  hooks: ComboConfirmExecutionHooks = {}
): Promise<ComboConfirmOutcome> {
  const quoteSummaryRes = await pool.query<{
    subject_user_id: string;
    canonical_digest: string;
    kind: string;
  }>(
    `SELECT "subject_user_id"::text AS "subject_user_id", "canonical_digest", "kind"
     FROM "booking_quotes" WHERE "quote_id" = $1`,
    [cmd.quoteId]
  );

  const quoteDigest = quoteSummaryRes.rows[0]?.canonical_digest ?? `missing:${cmd.quoteId}`;
  const requestHash = hashOperationPayload({
    op: 'CREATE_ORDER',
    quoteId: cmd.quoteId,
    quoteVersion: cmd.quoteVersion,
    admissionPolicyVersion: cmd.admissionPolicyVersion,
    ack: cmd.acknowledgedGroupEligibility,
  });

  const claim = await claimOperationAndBindConfirmation(pool, {
    subjectUserId: cmd.subjectUserId,
    operationType: 'CREATE_ORDER',
    operationId: cmd.operationId,
    confirmationId: cmd.confirmationId,
    quoteId: cmd.quoteId,
    quoteVersion: cmd.quoteVersion,
    requestHash,
    canonicalDigest: quoteDigest,
    workerInstanceId: hooks.workerInstanceId ?? 'worker-core-1',
    allowExpiredLeaseTakeover: hooks.allowExpiredLeaseTakeover ?? false,
    leaseSeconds: hooks.leaseSeconds ?? 30,
    clockNow: hooks.clockNow,
  });

  if (claim.kind === 'REPLAY') {
    return claim.outcome;
  }
  if (claim.kind === 'REJECT') {
    return claim.errorOutcome;
  }
  const claimedFence = claim.fenceToken;

  const rejectAndRecord = async (
    err: Omit<ComboConfirmErrorOutcome, 'ok' | 'operationId' | 'confirmationId' | 'replayed'>
  ): Promise<ComboConfirmErrorOutcome> => {
    const out: ComboConfirmErrorOutcome = {
      ok: false,
      operationId: cmd.operationId,
      confirmationId: cmd.confirmationId,
      replayed: false,
      ...err,
    };
    await recordFailedOperationOutcome(pool, {
      subjectUserId: cmd.subjectUserId,
      operationType: 'CREATE_ORDER',
      operationId: cmd.operationId,
      expectedFenceToken: claimedFence,
      outcome: out,
      clockNow: hooks.clockNow,
    });
    return out;
  };

  if (quoteSummaryRes.rows.length === 0) {
    return rejectAndRecord({
      httpStatus: 404,
      code: 'QUOTE_NOT_FOUND',
      message: 'Không tìm thấy báo giá.',
      lineChanges: [],
    });
  }

  try {
    let latestPreTxState: PreTxQuoteVerificationState | null = null;
    const txOut = await runSourceLockTransaction<ComboConfirmOutcome>(pool, {
      budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
      hooks: hooks.lockHooks,
      buildExpectedRequests: async () => {
        const expected = await buildCreateExpectedAnchors(pool, cmd.quoteId);
        latestPreTxState = await preparePreTxQuoteVerificationState(pool, cmd.quoteId, hooks);
        return expected.requests;
      },
      executeInTx: async ({ client, attempt, lockedAnchors, lockResult }) => {
        const idempRes = await client.query<{ fence_token: string }>(
          `SELECT "fence_token"::text AS "fence_token"
           FROM "booking_idempotency_records"
           WHERE "subject_user_id" = $1::uuid AND "operation_type" = 'CREATE_ORDER' AND "operation_id" = $2::uuid
           FOR UPDATE`,
          [cmd.subjectUserId, cmd.operationId]
        );
        const currentFence = idempRes.rows[0] ? BigInt(idempRes.rows[0].fence_token) : 0n;
        if (hooks.simulateFenceLoss || currentFence !== claimedFence) {
          throw new SourceLockProtocolError(
            'LOCK_CONTENTION_TIMEOUT',
            'Worker lost fencing token before business commit.',
            false
          );
        }

        const qRes = await client.query<StoredQuoteRow>(
          `SELECT * FROM "booking_quotes" WHERE "quote_id" = $1 FOR UPDATE`,
          [cmd.quoteId]
        );
        if (qRes.rows.length === 0) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 404,
              code: 'QUOTE_NOT_FOUND',
              message: 'Không tìm thấy báo giá.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        const quote = qRes.rows[0]!;
        if (quote.subject_user_id !== cmd.subjectUserId || quote.kind !== 'CREATE') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 403,
              code: 'RESOURCE_FORBIDDEN',
              message: 'Báo giá không thuộc chủ thể hiện tại hoặc sai thao tác.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        if (quote.quote_version !== cmd.quoteVersion) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_STALE',
              message: 'Phiên bản báo giá không khớp.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        if (quote.status === 'CONSUMED') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_CONSUMED',
              message: 'Báo giá đã được sử dụng cho một đơn khác.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const showtime = await readShowtimeAndShiftContext(client, quote.showtime_id);
        if (!showtime) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 404,
              code: 'SHOWTIME_NOT_FOUND',
              message: 'Suất chiếu không tồn tại.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const verifiedReqs: SourceLockRequest[] = [sourceAnchor.showtime(showtime.showtimeId, 'SHARED')];
        if (quote.combo_selections_json.length > 0) {
          for (const item of quote.combo_selections_json) {
            verifiedReqs.push(sourceAnchor.comboCatalog(item.comboId, 'SHARED'));
            verifiedReqs.push(sourceAnchor.cinemaCombo(showtime.cinemaId, item.comboId, 'SHARED'));
          }
          if (showtime.businessDate) {
            verifiedReqs.push(
              sourceAnchor.cinemaShift(showtime.cinemaId, showtime.businessDate, 'SHARED')
            );
          }
        }
        const verifiedCanonical = canonicalizeAndOrderSourceAnchors(verifiedReqs);
        if (!canonicalAnchorSetsMatch(lockedAnchors, verifiedCanonical)) {
          return {
            kind: 'RETRY_REEVALUATE',
            reason: 'Showtime shift/cinema anchor set changed after source lock.',
          };
        }

        const activeHoldRes = await client.query<{ hold_id: string }>(
          `SELECT "hold_id" FROM "booking_seat_holds"
           WHERE "subject_user_id" = $1::uuid AND "status" = 'ACTIVE'
           FOR UPDATE`,
          [cmd.subjectUserId]
        );
        if (activeHoldRes.rows.length > 0) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'ACTIVE_HOLD_EXISTS',
              message: 'Khách đã có một giữ ghế đang hoạt động.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const seatIds = quote.seat_ids_json;
        const conflictingSeats = await client.query<{
          seat_id: string;
          allocation_type: string;
          expires_at: Date | null;
        }>(
          `SELECT "seat_id", "allocation_type", "expires_at"
           FROM "booking_showtime_seat_allocations"
           WHERE "showtime_id" = $1 AND "seat_id" = ANY($2::text[])
           ORDER BY "seat_id" ASC
           FOR UPDATE`,
          [showtime.showtimeId, seatIds]
        );

        let voucherSpec: VoucherDiscountSpec | null = null;
        if (quote.voucher_id) {
          const vRes = await client.query<{
            voucher_id: string;
            code: string;
            target_scope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
            discount_kind: 'FIXED' | 'PERCENT';
            discount_value: string;
            max_discount_vnd: string | null;
          }>(
            `SELECT "voucher_id", "code", "target_scope", "discount_kind",
                    "discount_value"::text AS "discount_value", "max_discount_vnd"::text AS "max_discount_vnd"
             FROM "booking_vouchers" WHERE "voucher_id" = $1 FOR UPDATE`,
            [quote.voucher_id]
          );
          if (vRes.rows.length > 0) {
            const v = vRes.rows[0]!;
            voucherSpec = {
              voucherId: v.voucher_id,
              code: v.code,
              targetScope: v.target_scope,
              discountKind: v.discount_kind,
              discountValue: BigInt(v.discount_value),
              maxDiscountVnd: v.max_discount_vnd ? BigInt(v.max_discount_vnd) : null,
            };
          }
        }

        const dbClockRaw = await reReadDbClockTimestamp(client);
        const nowDate = effectiveNow(dbClockRaw, hooks.clockNow);
        if (hooks.afterPostWaitClockRead) {
          await hooks.afterPostWaitClockRead({ client, attempt, dbClock: nowDate });
        }

        if (quote.expires_at.getTime() <= nowDate.getTime() || quote.status === 'EXPIRED') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_EXPIRED',
              message: 'Báo giá đã hết hạn trước khi hoàn tất khóa.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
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
              code: 'SHOWTIME_NOT_BOOKABLE',
              message: 'Suất chiếu đã qua ngưỡng T-5 hoặc ngừng bán sau khi chờ khóa.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        for (const s of conflictingSeats.rows) {
          if (
            s.allocation_type === 'TICKET' ||
            (s.allocation_type === 'HOLD' && s.expires_at && s.expires_at.getTime() > nowDate.getTime())
          ) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'SEATS_UNAVAILABLE',
                message: `Ghế ${s.seat_id} không còn trống.`,
                operationId: cmd.operationId,
                confirmationId: cmd.confirmationId,
                lineChanges: [],
                replayed: false,
              },
            };
          }
        }

        const evalRes = await evaluateLockedQuoteComboContent(
          client,
          quote,
          showtime,
          latestPreTxState,
          cmd.callerCanReadOffer ?? true,
          voucherSpec
        );
        if (evalRes.kind === 'RETRY_REEVALUATE') {
          return {
            kind: 'RETRY_REEVALUATE',
            reason: evalRes.reason,
          };
        }
        if (evalRes.kind === 'REJECT') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: evalRes.httpStatus,
              code: evalRes.code,
              message: evalRes.message,
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: evalRes.lineChanges,
              replayed: false,
            },
          };
        }

        let voucherReservationId: string | null = null;
        if (quote.voucher_id) {
          const vCheck = await client.query<{
            status: string;
            valid_from_utc: Date;
            valid_until_utc: Date;
            total_quota: number;
            used_count: number;
            reserved_count: number;
          }>(
            `SELECT "status", "valid_from_utc", "valid_until_utc", "total_quota", "used_count", "reserved_count"
             FROM "booking_vouchers" WHERE "voucher_id" = $1`,
            [quote.voucher_id]
          );
          const vRow = vCheck.rows[0];
          if (
            !vRow ||
            vRow.status !== 'ACTIVE' ||
            nowDate.getTime() < vRow.valid_from_utc.getTime() ||
            nowDate.getTime() > vRow.valid_until_utc.getTime() ||
            vRow.used_count + vRow.reserved_count >= vRow.total_quota
          ) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'VOUCHER_UNAVAILABLE',
                message: 'Mã ưu đãi đã hết lượt hoặc hết hiệu lực sau khi chờ khóa.',
                operationId: cmd.operationId,
                confirmationId: cmd.confirmationId,
                lineChanges: [],
                replayed: false,
              },
            };
          }
        }

        if (hooks.simulateCrashBeforeCommit) {
          throw new Error('SIMULATED_CRASH_BEFORE_COMMIT');
        }

        const holdId = `hold-${crypto.randomUUID()}`;
        const orderId = `order-${crypto.randomUUID()}`;
        const nowIso = nowDate.toISOString();
        const holdExpiresIso = new Date(nowDate.getTime() + 300_000).toISOString();

        await client.query(
          `INSERT INTO "booking_seat_holds" (
             "hold_id", "subject_user_id", "showtime_id", "seat_count", "created_at", "expires_at", "status"
           ) VALUES ($1, $2::uuid, $3, $4, $5::timestamptz, $6::timestamptz, 'ACTIVE')`,
          [holdId, cmd.subjectUserId, showtime.showtimeId, seatIds.length, nowIso, holdExpiresIso]
        );

        for (const seatId of seatIds) {
          await client.query(
            `INSERT INTO "booking_showtime_seat_allocations" (
               "showtime_id", "seat_id", "allocation_type", "hold_id", "ticket_id", "expires_at", "updated_at"
             ) VALUES ($1, $2, 'HOLD', $3, NULL, $4::timestamptz, $5::timestamptz)
             ON CONFLICT ("showtime_id", "seat_id") DO UPDATE SET
               "allocation_type" = 'HOLD',
               "hold_id" = EXCLUDED."hold_id",
               "ticket_id" = NULL,
               "expires_at" = EXCLUDED."expires_at",
               "updated_at" = EXCLUDED."updated_at"`,
            [showtime.showtimeId, seatId, holdId, holdExpiresIso, nowIso]
          );
        }

        await client.query(
          `INSERT INTO "booking_orders" (
             "order_id", "subject_user_id", "showtime_id", "hold_id",
             "current_revision", "purchase_generation", "order_status", "created_at", "updated_at"
           ) VALUES ($1, $2::uuid, $3, $4, 1, 1, 'OPEN', $5::timestamptz, $5::timestamptz)`,
          [orderId, cmd.subjectUserId, showtime.showtimeId, holdId, nowIso]
        );

        const totalBase = BigInt(quote.total_base_vnd);
        const totalDiscount =
          BigInt(quote.total_auto_discount_vnd) + BigInt(quote.total_voucher_discount_vnd);
        const totalPayable = BigInt(quote.total_payable_vnd);
        const branch: 'POSITIVE' | 'ZERO' = totalPayable === 0n ? 'ZERO' : 'POSITIVE';

        await client.query(
          `INSERT INTO "booking_order_revisions" (
             "revision_id", "order_id", "revision", "quote_id", "canonical_digest",
             "total_base_vnd", "total_discount_vnd", "total_payable_vnd", "branch",
             "admission_policy_version", "confirmed_admission_group_ack", "created_at"
           ) VALUES ($1, $2, 1, $3, $4, $5::bigint, $6::bigint, $7::bigint, $8, $9, true, $10::timestamptz)`,
          [
            `${orderId}-rev1`,
            orderId,
            quote.quote_id,
            quote.canonical_digest,
            totalBase.toString(),
            totalDiscount.toString(),
            totalPayable.toString(),
            branch,
            cmd.admissionPolicyVersion,
            nowIso,
          ]
        );

        let sortOrder = 0;
        for (const t of quote.lines_json.ticketLines) {
          sortOrder += 1;
          await client.query(
            `INSERT INTO "booking_order_priced_lines" (
               "line_pk", "order_id", "revision", "line_id", "line_kind", "ref_id",
               "label", "unit_kind", "quantity", "sort_order",
               "base_amount_vnd", "auto_discount_vnd", "auto_discount_campaign_id",
               "voucher_discount_vnd", "final_amount_vnd"
             ) VALUES ($1, $2, 1, $3, 'TICKET', $4, $5, 'SEAT', 1, $6, $7::bigint, $8::bigint, $9, $10::bigint, $11::bigint)`,
            [
              `${orderId}-r1-${t.lineId}`,
              orderId,
              t.lineId,
              t.seatIds[0] ?? t.lineId,
              t.label,
              sortOrder,
              t.baseAmountVnd,
              t.autoDiscountVnd,
              t.autoDiscountCampaignId,
              t.voucherDiscountVnd,
              t.payableAmountVnd,
            ]
          );
        }

        for (const c of quote.lines_json.comboLines ?? []) {
          sortOrder += 1;
          const revLineId = `r1-${c.comboId}`;
          await client.query(
            `INSERT INTO "booking_order_priced_lines" (
               "line_pk", "order_id", "revision", "line_id", "line_kind", "ref_id",
               "label", "unit_kind", "quantity", "sort_order",
               "base_amount_vnd", "auto_discount_vnd", "auto_discount_campaign_id",
               "voucher_discount_vnd", "final_amount_vnd"
             ) VALUES ($1, $2, 1, $3, 'COMBO', $4, $5, NULL, $6, $7, $8::bigint, $9::bigint, $10, $11::bigint, $12::bigint)`,
            [
              `${orderId}-${revLineId}`,
              orderId,
              revLineId,
              c.comboId,
              c.name,
              c.quantity,
              sortOrder,
              c.baseAmountVnd,
              c.autoDiscountVnd,
              c.autoDiscountCampaignId,
              c.voucherDiscountVnd,
              c.payableAmountVnd,
            ]
          );

          const sv = evalRes.sourceVersions.get(c.comboId)!;
          await client.query(
            `INSERT INTO "booking_combo_order_line_snapshots" (
               "order_id", "revision", "line_id", "combo_id", "combo_name", "components_json",
               "quantity", "unit_price_vnd", "fulfillment_method",
               "pickup_shift_id", "pickup_business_date", "pickup_timezone", "pickup_opens_at_utc", "pickup_closes_at_utc",
               "base_amount_vnd", "discount_breakdown_json", "payable_amount_vnd",
               "source_combo_revision", "source_cinema_combo_revision", "source_shift_revision", "source_showtime_shift_revision",
               "created_at"
             ) VALUES (
               $1, 1, $2, $3, $4, $5::jsonb, $6, $7::bigint, $8,
               $9, $10::date, $11, $12::timestamptz, $13::timestamptz,
               $14::bigint, $15::jsonb, $16::bigint, $17::bigint, $18::bigint, $19::bigint, $20::bigint, $21::timestamptz
             )`,
            [
              orderId,
              revLineId,
              c.comboId,
              c.name,
              JSON.stringify(c.components),
              c.quantity,
              c.unitPriceVnd,
              c.fulfillmentMethod,
              c.pickupWindow.shiftId,
              c.pickupWindow.businessDate,
              c.pickupWindow.timezone,
              c.pickupWindow.opensAtUtc,
              c.pickupWindow.closesAtUtc,
              c.baseAmountVnd,
              JSON.stringify(c.discountBreakdown),
              c.payableAmountVnd,
              sv.comboRev.toString(),
              sv.cinemaComboRev.toString(),
              sv.shiftRev.toString(),
              sv.showtimeShiftRev.toString(),
              nowIso,
            ]
          );
        }

        if (quote.voucher_id) {
          voucherReservationId = `vres-${crypto.randomUUID()}`;
          await client.query(
            `UPDATE "booking_vouchers"
             SET "reserved_count" = "reserved_count" + 1
             WHERE "voucher_id" = $1`,
            [quote.voucher_id]
          );
          await client.query(
            `INSERT INTO "booking_order_voucher_reservations" (
               "reservation_id", "voucher_id", "order_id", "revision", "subject_user_id",
               "status", "expires_at", "created_at", "updated_at"
             ) VALUES ($1, $2, $3, 1, $4::uuid, 'RESERVED', $5::timestamptz, $6::timestamptz, $6::timestamptz)`,
            [voucherReservationId, quote.voucher_id, orderId, cmd.subjectUserId, holdExpiresIso, nowIso]
          );
        }

        await client.query(
          `UPDATE "booking_quotes"
           SET "status" = 'CONSUMED',
               "consumed_by_operation_id" = $2::uuid,
               "consumed_order_id" = $3,
               "consumed_revision" = 1
           WHERE "quote_id" = $1`,
          [quote.quote_id, cmd.operationId, orderId]
        );

        const orderView = await loadPendingOrderViewInTx(
          client,
          orderId,
          lockResult.dbClockIsoUtc
        );
        const successOutcome: ComboConfirmSuccessOutcome = {
          ok: true,
          httpStatus: 201,
          operationId: cmd.operationId,
          confirmationId: cmd.confirmationId,
          order: orderView,
          voucherReservationId,
          replayed: false,
        };

        const cleanupAfterIso = new Date(nowDate.getTime() + 25 * 3600 * 1000).toISOString();
        await client.query(
          `UPDATE "booking_idempotency_records"
           SET "status" = 'COMMITTED',
               "terminal_at" = $4::timestamptz,
               "cleanup_after" = GREATEST("admission_until", $5::timestamptz),
               "http_status" = 201,
               "order_id" = $6,
               "hold_id" = $7,
               "order_revision" = 1,
               "outcome_json" = $8::jsonb,
               "updated_at" = $4::timestamptz
           WHERE "subject_user_id" = $1::uuid
             AND "operation_type" = 'CREATE_ORDER'
             AND "operation_id" = $2::uuid
             AND "fence_token" = $3::bigint`,
          [
            cmd.subjectUserId,
            cmd.operationId,
            claimedFence.toString(),
            nowIso,
            cleanupAfterIso,
            orderId,
            holdId,
            JSON.stringify(successOutcome),
          ]
        );

        if (hooks.beforeBusinessCommit) {
          await hooks.beforeBusinessCommit({ client, attempt });
        }

        return { kind: 'COMMIT', value: successOutcome };
      },
    });

    if (!txOut.value.ok) {
      await recordFailedOperationOutcome(pool, {
        subjectUserId: cmd.subjectUserId,
        operationType: 'CREATE_ORDER',
        operationId: cmd.operationId,
        expectedFenceToken: claimedFence,
        outcome: txOut.value,
        clockNow: hooks.clockNow,
      });
    }

    return txOut.value;
  } catch (err) {
    if (err instanceof SourceLockProtocolError) {
      return rejectAndRecord({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: err.message,
        lineChanges: [],
      });
    }
    throw err;
  }
}

/**
 * REVISE_ORDER Confirmation Coordinator (T020).
 * Preserves original `orderId`, `showtimeId`, seats, `holdId`, and `holdExpiresAt` across
 * valid revisions; retains existing revision & valid voucher reservation if rejected/rolled back.
 */
export async function confirmComboReviseOrder(
  pool: pg.Pool,
  cmd: ComboReviseConfirmInput,
  hooks: ComboConfirmExecutionHooks = {}
): Promise<ComboConfirmOutcome> {
  const quoteSummaryRes = await pool.query<{ canonical_digest: string }>(
    `SELECT "canonical_digest" FROM "booking_quotes" WHERE "quote_id" = $1`,
    [cmd.quoteId]
  );

  const requestHash = hashOperationPayload({
    op: 'REVISE_ORDER',
    orderId: cmd.orderId,
    baseRevision: cmd.baseRevision,
    quoteId: cmd.quoteId,
    quoteVersion: cmd.quoteVersion,
  });

  const claim = await claimOperationAndBindConfirmation(pool, {
    subjectUserId: cmd.subjectUserId,
    operationType: 'REVISE_ORDER',
    operationId: cmd.operationId,
    confirmationId: cmd.confirmationId,
    quoteId: cmd.quoteId,
    quoteVersion: cmd.quoteVersion,
    requestHash,
    canonicalDigest: quoteSummaryRes.rows[0]?.canonical_digest ?? `missing:${cmd.quoteId}`,
    workerInstanceId: hooks.workerInstanceId ?? 'worker-core-1',
    allowExpiredLeaseTakeover: hooks.allowExpiredLeaseTakeover ?? false,
    leaseSeconds: hooks.leaseSeconds ?? 30,
    clockNow: hooks.clockNow,
  });

  if (claim.kind === 'REPLAY') {
    return claim.outcome;
  }
  if (claim.kind === 'REJECT') {
    return claim.errorOutcome;
  }
  const claimedFence = claim.fenceToken;

  const rejectAndRecord = async (
    err: Omit<ComboConfirmErrorOutcome, 'ok' | 'operationId' | 'confirmationId' | 'replayed'>
  ): Promise<ComboConfirmErrorOutcome> => {
    const out: ComboConfirmErrorOutcome = {
      ok: false,
      operationId: cmd.operationId,
      confirmationId: cmd.confirmationId,
      replayed: false,
      ...err,
    };
    await recordFailedOperationOutcome(pool, {
      subjectUserId: cmd.subjectUserId,
      operationType: 'REVISE_ORDER',
      operationId: cmd.operationId,
      expectedFenceToken: claimedFence,
      outcome: out,
      clockNow: hooks.clockNow,
    });
    return out;
  };

  try {
    let latestPreTxState: PreTxQuoteVerificationState | null = null;
    const txOut = await runSourceLockTransaction<ComboConfirmOutcome>(pool, {
      budget: hooks.budget ?? D04_DEFAULT_LOCK_BUDGET,
      hooks: hooks.lockHooks,
      buildExpectedRequests: async () => {
        const reqs = await buildReviseExpectedAnchors(
          pool,
          cmd.orderId,
          cmd.baseRevision,
          cmd.quoteId
        );
        latestPreTxState = await preparePreTxQuoteVerificationState(pool, cmd.quoteId, hooks);
        return reqs;
      },
      executeInTx: async ({ client, attempt, lockedAnchors, lockResult }) => {
        const idempRes = await client.query<{ fence_token: string }>(
          `SELECT "fence_token"::text AS "fence_token"
           FROM "booking_idempotency_records"
           WHERE "subject_user_id" = $1::uuid AND "operation_type" = 'REVISE_ORDER' AND "operation_id" = $2::uuid
           FOR UPDATE`,
          [cmd.subjectUserId, cmd.operationId]
        );
        const currentFence = idempRes.rows[0] ? BigInt(idempRes.rows[0].fence_token) : 0n;
        if (hooks.simulateFenceLoss || currentFence !== claimedFence) {
          throw new SourceLockProtocolError(
            'LOCK_CONTENTION_TIMEOUT',
            'Worker lost fencing token before REVISE commit.',
            false
          );
        }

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
        }>(
          `SELECT o."order_id", o."subject_user_id"::text AS "subject_user_id", o."showtime_id",
                  o."hold_id", o."current_revision", o."purchase_generation", o."order_status",
                  h."status" AS "hold_status", h."expires_at" AS "hold_expires_at"
           FROM "booking_orders" o
           INNER JOIN "booking_seat_holds" h ON h."hold_id" = o."hold_id"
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
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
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
              message: 'Không có quyền sửa đơn của chủ thể khác.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        if (order.order_status === 'PURCHASE_IN_PROGRESS' || order.order_status === 'CONFIRMED') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'PURCHASE_LOCKED',
              message: 'Đơn đang mua hoặc đã mua, không thể sửa combo.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              currentOrderRef: {
                orderId: order.order_id,
                revision: order.current_revision,
                purchaseGeneration: order.purchase_generation,
              },
              replayed: false,
            },
          };
        }
        if (order.current_revision !== cmd.baseRevision) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'ORDER_REVISION_CHANGED',
              message: 'Phiên bản đơn hiện hành đã thay đổi.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              currentOrderRef: {
                orderId: order.order_id,
                revision: order.current_revision,
                purchaseGeneration: order.purchase_generation,
              },
              replayed: false,
            },
          };
        }

        const qRes = await client.query<StoredQuoteRow>(
          `SELECT * FROM "booking_quotes" WHERE "quote_id" = $1 FOR UPDATE`,
          [cmd.quoteId]
        );
        if (qRes.rows.length === 0) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 404,
              code: 'QUOTE_NOT_FOUND',
              message: 'Không tìm thấy báo giá sửa đơn.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        const quote = qRes.rows[0]!;
        if (
          quote.subject_user_id !== cmd.subjectUserId ||
          quote.kind !== 'REVISE' ||
          quote.order_id !== cmd.orderId ||
          quote.base_revision !== cmd.baseRevision ||
          quote.quote_version !== cmd.quoteVersion
        ) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_STALE',
              message: 'Báo giá không khớp đơn hoặc phiên bản nền.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }
        if (quote.status === 'CONSUMED') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_CONSUMED',
              message: 'Báo giá sửa đã được tiêu thụ.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const showtime = await readShowtimeAndShiftContext(client, order.showtime_id);
        if (!showtime) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 404,
              code: 'SHOWTIME_NOT_FOUND',
              message: 'Không tìm thấy suất chiếu của đơn.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const baseCombos = await client.query<{ combo_id: string }>(
          `SELECT "combo_id" FROM "booking_combo_order_line_snapshots"
           WHERE "order_id" = $1 AND "revision" = $2`,
          [order.order_id, order.current_revision]
        );
        const unionIds = new Set<string>();
        for (const b of baseCombos.rows) {
          unionIds.add(b.combo_id);
        }
        for (const c of quote.combo_selections_json) {
          unionIds.add(c.comboId);
        }

        const verifiedReqs: SourceLockRequest[] = [sourceAnchor.showtime(showtime.showtimeId, 'SHARED')];
        for (const cid of unionIds) {
          verifiedReqs.push(sourceAnchor.comboCatalog(cid, 'SHARED'));
          verifiedReqs.push(sourceAnchor.cinemaCombo(showtime.cinemaId, cid, 'SHARED'));
        }
        if (unionIds.size > 0 && showtime.businessDate) {
          verifiedReqs.push(
            sourceAnchor.cinemaShift(showtime.cinemaId, showtime.businessDate, 'SHARED')
          );
        }
        const verifiedCanonical = canonicalizeAndOrderSourceAnchors(verifiedReqs);
        if (!canonicalAnchorSetsMatch(lockedAnchors, verifiedCanonical)) {
          return {
            kind: 'RETRY_REEVALUATE',
            reason: 'Showtime shift/cinema anchor set changed during REVISE lock wait.',
          };
        }

        const existingVRes = await client.query<{
          reservation_id: string;
          voucher_id: string;
          status: string;
          expires_at: Date;
        }>(
          `SELECT "reservation_id", "voucher_id", "status", "expires_at"
           FROM "booking_order_voucher_reservations"
           WHERE "order_id" = $1 AND "status" IN ('RESERVED', 'HANDED_OFF')
           FOR UPDATE`,
          [order.order_id]
        );
        const currentVRes = existingVRes.rows[0] ?? null;

        const voucherIdsToLock = Array.from(
          new Set(
            [currentVRes?.voucher_id, quote.voucher_id].filter((v): v is string => Boolean(v))
          )
        ).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));

        const lockedVouchers = new Map<
          string,
          {
            voucher_id: string;
            code: string;
            target_scope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
            discount_kind: 'FIXED' | 'PERCENT';
            discount_value: string;
            max_discount_vnd: string | null;
            total_quota: number;
            used_count: number;
            reserved_count: number;
            status: string;
            valid_from_utc: Date;
            valid_until_utc: Date;
          }
        >();

        for (const vid of voucherIdsToLock) {
          const vRes = await client.query<{
            voucher_id: string;
            code: string;
            target_scope: 'ALL' | 'TICKET' | 'COMBO_ELIGIBLE';
            discount_kind: 'FIXED' | 'PERCENT';
            discount_value: string;
            max_discount_vnd: string | null;
            total_quota: number;
            used_count: number;
            reserved_count: number;
            status: string;
            valid_from_utc: Date;
            valid_until_utc: Date;
          }>(`SELECT * FROM "booking_vouchers" WHERE "voucher_id" = $1 FOR UPDATE`, [vid]);
          if (vRes.rows.length > 0) {
            lockedVouchers.set(vid, vRes.rows[0]!);
          }
        }

        const dbClockRaw = await reReadDbClockTimestamp(client);
        const nowDate = effectiveNow(dbClockRaw, hooks.clockNow);
        if (hooks.afterPostWaitClockRead) {
          await hooks.afterPostWaitClockRead({ client, attempt, dbClock: nowDate });
        }

        if (order.hold_status !== 'ACTIVE' || order.hold_expires_at.getTime() <= nowDate.getTime()) {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'HOLD_EXPIRED',
              message: 'Thời hạn giữ ghế 300 giây đã hết sau khi chờ khóa.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        if (quote.expires_at.getTime() <= nowDate.getTime() || quote.status === 'EXPIRED') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: 409,
              code: 'QUOTE_EXPIRED',
              message: 'Báo giá sửa đã hết hạn.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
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
              code: 'SHOWTIME_NOT_BOOKABLE',
              message: 'Suất chiếu đã qua ngưỡng T-5 hoặc ngừng bán.',
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: [],
              replayed: false,
            },
          };
        }

        const targetVoucherRow = quote.voucher_id ? lockedVouchers.get(quote.voucher_id) : null;
        const voucherSpec: VoucherDiscountSpec | null = targetVoucherRow
          ? {
              voucherId: targetVoucherRow.voucher_id,
              code: targetVoucherRow.code,
              targetScope: targetVoucherRow.target_scope,
              discountKind: targetVoucherRow.discount_kind,
              discountValue: BigInt(targetVoucherRow.discount_value),
              maxDiscountVnd: targetVoucherRow.max_discount_vnd
                ? BigInt(targetVoucherRow.max_discount_vnd)
                : null,
            }
          : null;

        const evalRes = await evaluateLockedQuoteComboContent(
          client,
          quote,
          showtime,
          latestPreTxState,
          cmd.callerCanReadOffer ?? true,
          voucherSpec
        );
        if (evalRes.kind === 'RETRY_REEVALUATE') {
          return {
            kind: 'RETRY_REEVALUATE',
            reason: evalRes.reason,
          };
        }
        if (evalRes.kind === 'REJECT') {
          return {
            kind: 'COMMIT',
            value: {
              ok: false,
              httpStatus: evalRes.httpStatus,
              code: evalRes.code,
              message: evalRes.message,
              operationId: cmd.operationId,
              confirmationId: cmd.confirmationId,
              lineChanges: evalRes.lineChanges,
              replayed: false,
            },
          };
        }

        let resultingVoucherResId: string | null = currentVRes?.reservation_id ?? null;
        if (quote.voucher_id) {
          const isKeepingSameReservation =
            currentVRes !== null && currentVRes.voucher_id === quote.voucher_id;
          if (!targetVoucherRow) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'VOUCHER_UNAVAILABLE',
                message: 'Mã ưu đãi đích không còn tồn tại.',
                operationId: cmd.operationId,
                confirmationId: cmd.confirmationId,
                lineChanges: [],
                replayed: false,
              },
            };
          }
          if (
            targetVoucherRow.status !== 'ACTIVE' ||
            nowDate.getTime() < targetVoucherRow.valid_from_utc.getTime() ||
            nowDate.getTime() > targetVoucherRow.valid_until_utc.getTime()
          ) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'VOUCHER_UNAVAILABLE',
                message: 'Mã ưu đãi đích đã hết hiệu lực hoặc bị thu hồi.',
                operationId: cmd.operationId,
                confirmationId: cmd.confirmationId,
                lineChanges: [],
                replayed: false,
              },
            };
          }
          if (
            !isKeepingSameReservation &&
            targetVoucherRow.used_count + targetVoucherRow.reserved_count >= targetVoucherRow.total_quota
          ) {
            return {
              kind: 'COMMIT',
              value: {
                ok: false,
                httpStatus: 409,
                code: 'VOUCHER_UNAVAILABLE',
                message: 'Mã ưu đãi đích đã hết lượt khả dụng.',
                operationId: cmd.operationId,
                confirmationId: cmd.confirmationId,
                lineChanges: [],
                replayed: false,
              },
            };
          }
        }

        if (hooks.simulateCrashBeforeCommit) {
          throw new Error('SIMULATED_CRASH_BEFORE_REVISE_COMMIT');
        }

        const newRevision = order.current_revision + 1;
        const nowIso = nowDate.toISOString();
        const holdExpiresIso = order.hold_expires_at.toISOString();

        if (currentVRes && currentVRes.voucher_id !== quote.voucher_id) {
          await client.query(
            `UPDATE "booking_order_voucher_reservations"
             SET "status" = 'RELEASED', "updated_at" = $2::timestamptz
             WHERE "reservation_id" = $1`,
            [currentVRes.reservation_id, nowIso]
          );
          await client.query(
            `UPDATE "booking_vouchers"
             SET "reserved_count" = GREATEST(0, "reserved_count" - 1)
             WHERE "voucher_id" = $1`,
            [currentVRes.voucher_id]
          );
          resultingVoucherResId = null;
        }
        if (quote.voucher_id && (!currentVRes || currentVRes.voucher_id !== quote.voucher_id)) {
          resultingVoucherResId = `vres-${crypto.randomUUID()}`;
          await client.query(
            `UPDATE "booking_vouchers"
             SET "reserved_count" = "reserved_count" + 1
             WHERE "voucher_id" = $1`,
            [quote.voucher_id]
          );
          await client.query(
            `INSERT INTO "booking_order_voucher_reservations" (
               "reservation_id", "voucher_id", "order_id", "revision", "subject_user_id",
               "status", "expires_at", "created_at", "updated_at"
             ) VALUES ($1, $2, $3, $4, $5::uuid, 'RESERVED', $6::timestamptz, $7::timestamptz, $7::timestamptz)`,
            [
              resultingVoucherResId,
              quote.voucher_id,
              order.order_id,
              newRevision,
              cmd.subjectUserId,
              holdExpiresIso,
              nowIso,
            ]
          );
        }

        await client.query(
          `UPDATE "booking_orders"
           SET "current_revision" = $2, "updated_at" = $3::timestamptz
           WHERE "order_id" = $1`,
          [order.order_id, newRevision, nowIso]
        );

        const totalBase = BigInt(quote.total_base_vnd);
        const totalDiscount =
          BigInt(quote.total_auto_discount_vnd) + BigInt(quote.total_voucher_discount_vnd);
        const totalPayable = BigInt(quote.total_payable_vnd);
        const branch: 'POSITIVE' | 'ZERO' = totalPayable === 0n ? 'ZERO' : 'POSITIVE';

        await client.query(
          `INSERT INTO "booking_order_revisions" (
             "revision_id", "order_id", "revision", "quote_id", "canonical_digest",
             "total_base_vnd", "total_discount_vnd", "total_payable_vnd", "branch",
             "admission_policy_version", "confirmed_admission_group_ack", "created_at"
           ) VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9, 1, true, $10::timestamptz)`,
          [
            `${order.order_id}-rev${newRevision}`,
            order.order_id,
            newRevision,
            quote.quote_id,
            quote.canonical_digest,
            totalBase.toString(),
            totalDiscount.toString(),
            totalPayable.toString(),
            branch,
            nowIso,
          ]
        );

        let sortOrder = 0;
        for (const t of quote.lines_json.ticketLines) {
          sortOrder += 1;
          await client.query(
            `INSERT INTO "booking_order_priced_lines" (
               "line_pk", "order_id", "revision", "line_id", "line_kind", "ref_id",
               "label", "unit_kind", "quantity", "sort_order",
               "base_amount_vnd", "auto_discount_vnd", "auto_discount_campaign_id",
               "voucher_discount_vnd", "final_amount_vnd"
             ) VALUES ($1, $2, $3, $4, 'TICKET', $5, $6, 'SEAT', 1, $7, $8::bigint, $9::bigint, $10, $11::bigint, $12::bigint)`,
            [
              `${order.order_id}-r${newRevision}-${t.lineId}`,
              order.order_id,
              newRevision,
              t.lineId,
              t.seatIds[0] ?? t.lineId,
              t.label,
              sortOrder,
              t.baseAmountVnd,
              t.autoDiscountVnd,
              t.autoDiscountCampaignId,
              t.voucherDiscountVnd,
              t.payableAmountVnd,
            ]
          );
        }

        for (const c of quote.lines_json.comboLines ?? []) {
          sortOrder += 1;
          const revLineId = `r${newRevision}-${c.comboId}`;
          await client.query(
            `INSERT INTO "booking_order_priced_lines" (
               "line_pk", "order_id", "revision", "line_id", "line_kind", "ref_id",
               "label", "unit_kind", "quantity", "sort_order",
               "base_amount_vnd", "auto_discount_vnd", "auto_discount_campaign_id",
               "voucher_discount_vnd", "final_amount_vnd"
             ) VALUES ($1, $2, $3, $4, 'COMBO', $5, $6, NULL, $7, $8, $9::bigint, $10::bigint, $11, $12::bigint, $13::bigint)`,
            [
              `${order.order_id}-${revLineId}`,
              order.order_id,
              newRevision,
              revLineId,
              c.comboId,
              c.name,
              c.quantity,
              sortOrder,
              c.baseAmountVnd,
              c.autoDiscountVnd,
              c.autoDiscountCampaignId,
              c.voucherDiscountVnd,
              c.payableAmountVnd,
            ]
          );

          const sv = evalRes.sourceVersions.get(c.comboId)!;
          await client.query(
            `INSERT INTO "booking_combo_order_line_snapshots" (
               "order_id", "revision", "line_id", "combo_id", "combo_name", "components_json",
               "quantity", "unit_price_vnd", "fulfillment_method",
               "pickup_shift_id", "pickup_business_date", "pickup_timezone", "pickup_opens_at_utc", "pickup_closes_at_utc",
               "base_amount_vnd", "discount_breakdown_json", "payable_amount_vnd",
               "source_combo_revision", "source_cinema_combo_revision", "source_shift_revision", "source_showtime_shift_revision",
               "created_at"
             ) VALUES (
               $1, $2, $3, $4, $5, $6::jsonb, $7, $8::bigint, $9,
               $10, $11::date, $12, $13::timestamptz, $14::timestamptz,
               $15::bigint, $16::jsonb, $17::bigint, $18::bigint, $19::bigint, $20::bigint, $21::bigint, $22::timestamptz
             )`,
            [
              order.order_id,
              newRevision,
              revLineId,
              c.comboId,
              c.name,
              JSON.stringify(c.components),
              c.quantity,
              c.unitPriceVnd,
              c.fulfillmentMethod,
              c.pickupWindow.shiftId,
              c.pickupWindow.businessDate,
              c.pickupWindow.timezone,
              c.pickupWindow.opensAtUtc,
              c.pickupWindow.closesAtUtc,
              c.baseAmountVnd,
              JSON.stringify(c.discountBreakdown),
              c.payableAmountVnd,
              sv.comboRev.toString(),
              sv.cinemaComboRev.toString(),
              sv.shiftRev.toString(),
              sv.showtimeShiftRev.toString(),
              nowIso,
            ]
          );
        }

        await client.query(
          `UPDATE "booking_quotes"
           SET "status" = 'CONSUMED',
               "consumed_by_operation_id" = $2::uuid,
               "consumed_order_id" = $3,
               "consumed_revision" = $4
           WHERE "quote_id" = $1`,
          [quote.quote_id, cmd.operationId, order.order_id, newRevision]
        );

        const orderView = await loadPendingOrderViewInTx(
          client,
          order.order_id,
          lockResult.dbClockIsoUtc
        );
        const successOutcome: ComboConfirmSuccessOutcome = {
          ok: true,
          httpStatus: 200,
          operationId: cmd.operationId,
          confirmationId: cmd.confirmationId,
          order: orderView,
          voucherReservationId: resultingVoucherResId,
          replayed: false,
        };

        const cleanupAfterIso = new Date(nowDate.getTime() + 25 * 3600 * 1000).toISOString();
        await client.query(
          `UPDATE "booking_idempotency_records"
           SET "status" = 'COMMITTED',
               "terminal_at" = $4::timestamptz,
               "cleanup_after" = GREATEST("admission_until", $5::timestamptz),
               "http_status" = 200,
               "order_id" = $6,
               "hold_id" = $7,
               "order_revision" = $8,
               "outcome_json" = $9::jsonb,
               "updated_at" = $4::timestamptz
           WHERE "subject_user_id" = $1::uuid
             AND "operation_type" = 'REVISE_ORDER'
             AND "operation_id" = $2::uuid
             AND "fence_token" = $3::bigint`,
          [
            cmd.subjectUserId,
            cmd.operationId,
            claimedFence.toString(),
            nowIso,
            cleanupAfterIso,
            order.order_id,
            order.hold_id,
            newRevision,
            JSON.stringify(successOutcome),
          ]
        );

        if (hooks.beforeBusinessCommit) {
          await hooks.beforeBusinessCommit({ client, attempt });
        }

        return { kind: 'COMMIT', value: successOutcome };
      },
    });

    if (!txOut.value.ok) {
      await recordFailedOperationOutcome(pool, {
        subjectUserId: cmd.subjectUserId,
        operationType: 'REVISE_ORDER',
        operationId: cmd.operationId,
        expectedFenceToken: claimedFence,
        outcome: txOut.value,
        clockNow: hooks.clockNow,
      });
    }

    return txOut.value;
  } catch (err) {
    if (err instanceof SourceLockProtocolError) {
      return rejectAndRecord({
        httpStatus: 503,
        code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
        message: err.message,
        lineChanges: [],
      });
    }
    throw err;
  }
}
