import crypto from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import {
  ActiveHoldLookupResponseSchema,
  BookingOperationTypeSchema,
  CreateOrderCommandSchema,
  OperationViewSchema,
  OrderViewSchema,
  ReleaseOrderCommandSchema,
  ReleaseOrderResponseSchema,
  UuidV7Schema,
  type ActiveHoldLookupResponse,
  type AdmissionPolicySnapshot,
  type BookingApiError,
  type BookingOperationType,
  type CreateOrderCommand,
  type OperationView,
  type OrderView,
  type QuoteLineAllocation,
  type ReleaseOrderCommand,
  type ReleaseOrderResponse,
} from '@platform/contracts';
import {
  CORE_IDENTITY_AUTHORIZE_TIMEOUT_MS,
  type CoreLiveDecisionEvidence,
  type SessionFreshnessGuard,
} from '../auth/session-freshness.guard.ts';
import {
  BookingAuditPersistenceError,
  recordPreClaimDenialAudit,
  recordSensitiveMutationAuditTx,
  type AuditGapSignal,
  type AuditWriteInput,
} from './audit.ts';
import { calculateLinesWithAutomaticDiscounts } from './discount-allocation.ts';
import {
  buildBookingErrorResult,
  mapGuardDenialToBookingError,
  type CoreBookingFailure,
  type CoreBookingResult,
} from './errors.ts';
import {
  reclaimExpiredSubjectHoldTx,
  REDIS_SEAT_LEASE_MS,
  releaseRedisSeatFastLocks,
  tryAcquireRedisSeatFastLocks,
} from './hold-expiry.ts';
import {
  claimOperation,
  commitOperationOutcome,
  computeCanonicalBookingRequestHash,
  failOperationOutcome,
  lookupMatchingOperationOutcome,
  lookupOperation,
} from './operation-store.ts';
import { inspectOrderPurchaseBoundary } from './purchase-readiness.ts';
import { buildCanonicalQuoteDigest } from './quote-service.ts';
import { releaseHoldAllocationsTx, claimSeatsAtomicForHoldTx } from './seat-allocation.ts';
import {
  BookingSeatEventBus,
  buildShowtimeOutboxEvent,
  recordShowtimeOutboxEventTx,
} from './seat-events.ts';
import { buildAdmissionAcknowledgmentText } from './snapshot.ts';
import {
  loadLayoutSeatsAndPairs,
  loadPricingRulesAndCampaigns,
  loadShowtimeById,
  type DbReader,
} from './source-repository.ts';
import { buildPricedTicketUnits } from './ticket-pricing.ts';
import {
  BOOKING_COMMIT_TAIL_RESERVE_MS,
  BOOKING_TX_BUDGET_MS,
  BookingLiveEvidenceExpired,
  BookingSeatLeaseExpired,
  BookingTransactionError,
  runBookingWriteTransaction,
  runWithHardDeadline,
  type BookingWriteTxFaultHooks,
} from './transaction.ts';

// Allow one uncoordinated contender per pool and shed the rest without queueing.
const redisFallbackInUse = new WeakSet<pg.Pool>();

async function persistPreClaimDenialSafe(
  pool: pg.Pool,
  input: AuditWriteInput,
  onAuditGap?: (signal: AuditGapSignal) => void
): Promise<{ persisted: boolean; gapSignalEmitted: boolean }> {
  return await recordPreClaimDenialAudit(pool, input, { onGapSignal: onAuditGap });
}

export interface BookingWriteFaultHooks extends BookingWriteTxFaultHooks {
  /** Test-only hook invoked inside tx immediately before commitOperationOutcome / failOperationOutcome. */
  beforeOutcomeWrite?: (client: pg.PoolClient) => Promise<void>;
}

async function loadOrderViewFromDb(
  db: DbReader,
  whereSql: string,
  values: unknown[]
): Promise<OrderView | null> {
  const res = await db.query<{
    order_id: string;
    subject_user_id: string;
    showtime_id: string;
    current_revision: number;
    purchase_generation: number;
    order_status: 'OPEN' | 'PURCHASE_IN_PROGRESS' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED';
    hold_id: string;
    hold_status: 'ACTIVE' | 'RELEASED' | 'CONVERTED' | 'EXPIRED';
    hold_expires_at: Date;
    total_base_vnd: string;
    total_discount_vnd: string;
    total_payable_vnd: string;
    branch: 'POSITIVE' | 'ZERO';
    admission_policy_snapshot_json: AdmissionPolicySnapshot;
    confirmed_admission_group_ack: boolean;
    revision_created_at: Date;
    db_now: Date;
  }>(
    `SELECT o.order_id, o.subject_user_id::text, o.showtime_id,
            o.current_revision, o.purchase_generation, o.order_status,
            o.hold_id, h.status AS hold_status, h.expires_at AS hold_expires_at,
            r.total_base_vnd::text, r.total_discount_vnd::text, r.total_payable_vnd::text,
            r.branch, r.admission_policy_snapshot_json, r.confirmed_admission_group_ack,
            r.created_at AS revision_created_at,
            clock_timestamp() AS db_now
     FROM booking_orders o
     JOIN booking_seat_holds h ON h.hold_id = o.hold_id
     JOIN booking_order_revisions r ON r.order_id = o.order_id AND r.revision = o.current_revision
     WHERE ${whereSql}
     LIMIT 1`,
    values
  );

  const row = res.rows[0];
  if (!row) return null;

  const [linesRes, seatsRes, voucherRes, opRes] = await Promise.all([
    db.query<{
      line_pk: string;
      line_id: string;
      line_kind: 'TICKET' | 'COMBO';
      ref_id: string;
      label: string;
      unit_kind: 'SEAT' | 'SWEETBOX_PAIR' | null;
      quantity: number;
      base_amount_vnd: string;
      auto_discount_vnd: string;
      auto_discount_campaign_id: string | null;
      voucher_discount_vnd: string;
      final_amount_vnd: string;
    }>(
      `SELECT line_pk, line_id, line_kind, ref_id, label, unit_kind, quantity,
              base_amount_vnd::text, auto_discount_vnd::text, auto_discount_campaign_id,
              voucher_discount_vnd::text, final_amount_vnd::text
       FROM booking_order_priced_lines
       WHERE order_id = $1 AND revision = $2
       ORDER BY sort_order ASC, line_id ASC`,
      [row.order_id, row.current_revision]
    ),
    db.query<{ line_pk: string; seat_id: string }>(
      `SELECT ls.line_pk, ls.seat_id
       FROM booking_order_line_seats ls
       JOIN booking_order_priced_lines l ON l.line_pk = ls.line_pk
       WHERE l.order_id = $1 AND l.revision = $2
       ORDER BY ls.seat_position ASC, ls.seat_id ASC`,
      [row.order_id, row.current_revision]
    ),
    db.query<{
      reservation_id: string;
      status: 'RESERVED' | 'HANDED_OFF' | 'CONSUMED' | 'RELEASED' | 'EXPIRED';
      expires_at: Date;
      voucher_id: string;
    }>(
      `SELECT reservation_id, status, expires_at, voucher_id
       FROM booking_order_voucher_reservations
       WHERE order_id = $1 AND status IN ('RESERVED', 'HANDED_OFF', 'CONSUMED')
       LIMIT 1`,
      [row.order_id]
    ),
    db.query<{
      purchase_op_id: string;
      order_id: string;
      revision: number;
      generation: number;
      branch: 'POSITIVE' | 'ZERO';
    }>(
      `SELECT purchase_op_id, order_id, revision, generation, branch
       FROM booking_order_purchase_operations
       WHERE order_id = $1 AND status IN ('PROCESSING', 'AMBIGUOUS')
       ORDER BY generation DESC
       LIMIT 1`,
      [row.order_id]
    ),
  ]);

  const seatsByLinePk = new Map<string, string[]>();
  for (const s of seatsRes.rows) {
    const arr = seatsByLinePk.get(s.line_pk) ?? [];
    arr.push(s.seat_id);
    seatsByLinePk.set(s.line_pk, arr);
  }

  const lines: QuoteLineAllocation[] = linesRes.rows.map((l) => ({
    lineId: l.line_id,
    lineKind: l.line_kind,
    refId: l.ref_id,
    label: l.label,
    seatIds: seatsByLinePk.get(l.line_pk) ?? [],
    unitKind: l.unit_kind,
    quantity: l.quantity,
    baseAmountVnd: l.base_amount_vnd,
    autoDiscountVnd: l.auto_discount_vnd,
    autoDiscountCampaignId: l.auto_discount_campaign_id,
    voucherDiscountVnd: l.voucher_discount_vnd,
    finalAmountVnd: l.final_amount_vnd,
  }));

  const isExpiredByClock =
    row.hold_status === 'ACTIVE' && row.hold_expires_at.getTime() <= row.db_now.getTime();
  const effectiveHoldStatus = isExpiredByClock ? 'EXPIRED' : row.hold_status;
  const effectiveOrderStatus =
    isExpiredByClock && row.order_status === 'OPEN' ? 'EXPIRED' : row.order_status;

  const voucher = voucherRes.rows[0] ?? null;
  const activeOp = opRes.rows[0] ?? null;

  return OrderViewSchema.parse({
    orderId: row.order_id,
    showtimeId: row.showtime_id,
    currentRevision: row.current_revision,
    purchaseGeneration: row.purchase_generation,
    orderStatus: effectiveOrderStatus,
    holdId: row.hold_id,
    holdStatus: effectiveHoldStatus,
    holdExpiresAt: row.hold_expires_at.toISOString(),
    serverTime: row.db_now.toISOString(),
    totalBaseVnd: row.total_base_vnd,
    totalDiscountVnd: row.total_discount_vnd,
    totalPayableVnd: row.total_payable_vnd,
    branch: row.branch,
    admissionPolicySnapshot: row.admission_policy_snapshot_json,
    confirmedAdmissionGroupAck: row.confirmed_admission_group_ack,
    lines,
    voucherReservation: voucher
      ? {
          reservationId: voucher.reservation_id,
          status: voucher.status,
          expiresAt: voucher.expires_at.toISOString(),
          voucherRef: voucher.voucher_id,
        }
      : null,
    activePurchaseOperationRef: activeOp
      ? {
          operationId: activeOp.purchase_op_id,
          orderId: activeOp.order_id,
          revision: activeOp.revision,
          purchaseGeneration: activeOp.generation,
          branch: activeOp.branch,
        }
      : null,
    revisionCreatedAt: row.revision_created_at.toISOString(),
  });
}

async function readTerminalOutcomePayload(
  db: DbReader,
  subjectUserId: string,
  operationType: BookingOperationType,
  operationId: string
): Promise<{ httpStatus: number; outcomeJson: unknown } | null> {
  const res = await db.query<{ http_status: number | null; outcome_json: unknown }>(
    `SELECT http_status, outcome_json
     FROM booking_idempotency_records
     WHERE subject_user_id = $1::uuid
       AND operation_type = $2
       AND operation_id = $3::uuid`,
    [subjectUserId, operationType, operationId]
  );
  const row = res.rows[0];
  if (!row || row.http_status === null) return null;
  return { httpStatus: row.http_status, outcomeJson: row.outcome_json };
}

function replayTerminalResult<T>(
  stored: { httpStatus: number; outcomeJson: unknown } | null,
  fallbackOp: OperationView
): CoreBookingResult<T> {
  if (stored && stored.httpStatus >= 200 && stored.httpStatus < 300) {
    return {
      ok: true,
      httpStatus: stored.httpStatus as 200 | 201 | 202,
      data: stored.outcomeJson as T,
    };
  }
  if (stored && stored.outcomeJson && typeof stored.outcomeJson === 'object' && 'code' in stored.outcomeJson) {
    const err = stored.outcomeJson as BookingApiError;
    return {
      ok: false,
      httpStatus: err.httpStatus,
      error: err,
    };
  }
  return buildBookingErrorResult({
    code: fallbackOp.errorCode ?? 'BOOKING_TEMPORARILY_UNAVAILABLE',
    message: fallbackOp.errorMessage ?? 'Thao tác đã kết thúc trước đó.',
  });
}

interface CreateOrderParams {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  redis?: Redis;
  eventBus?: BookingSeatEventBus;
  ownerInstanceId: string;
  assertionJwt: string | null | undefined;
  command: CreateOrderCommand | Record<string, unknown>;
  txFaultHooks?: BookingWriteFaultHooks;
  onAuditGap?: (signal: AuditGapSignal) => void;
}

export async function createOrder(params: CreateOrderParams): Promise<CoreBookingResult<OrderView | OperationView>> {
  const authorizationTimeout = params.guard.coreConfig.authorizeTimeoutMs ?? CORE_IDENTITY_AUTHORIZE_TIMEOUT_MS;
  const requestDeadline = performance.now() + authorizationTimeout + REDIS_SEAT_LEASE_MS + BOOKING_TX_BUDGET_MS;
  try {
    return await executeCreateOrder(params, authorizationTimeout, requestDeadline, true);
  } catch (err) {
    if (!(err instanceof BookingLiveEvidenceExpired)) throw err;
    return await executeCreateOrder(params, authorizationTimeout, requestDeadline, false);
  }
}

async function executeCreateOrder(
  params: CreateOrderParams, authorizationTimeout: number, requestDeadline: number, canRetry: boolean
): Promise<CoreBookingResult<OrderView | OperationView>> {
  const rawCmd = params.command as Partial<CreateOrderCommand>;
  if (typeof rawCmd?.operationId !== 'string' || !UuidV7Schema.safeParse(rawCmd.operationId).success) {
    return buildBookingErrorResult({
      code: 'INVALID_OPERATION_ID',
      message: 'Mã thao tác operationId phải là UUIDv7 hợp lệ.',
    });
  }
  if (
    typeof rawCmd?.confirmationId !== 'string' ||
    !UuidV7Schema.safeParse(rawCmd.confirmationId).success
  ) {
    return buildBookingErrorResult({
      code: 'INVALID_CONFIRMATION_ID',
      message: 'Mã xác nhận confirmationId phải là UUIDv7 hợp lệ.',
    });
  }
  const parsedCmd = CreateOrderCommandSchema.safeParse(params.command);
  if (!parsedCmd.success) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Lệnh lập đơn đặt vé thiếu trường bắt buộc hoặc không hợp lệ.',
    });
  }
  const cmd = parsedCmd.data;
  // 1. Auth before claim (A-05 BOTH CREATE_HOLD & CREATE_ORDER on same claims)
  if (!params.assertionJwt || params.assertionJwt.trim().length === 0) {
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CREATE_ORDER',
        targetRef: cmd.quoteId,
        decisionOutcome: 'DENIED',
        reasonCode: 'AUTH_REQUIRED',
        requestRef: cmd.confirmationId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );

    return buildBookingErrorResult({
      code: 'AUTH_REQUIRED',
      message: 'Cần đăng nhập để tạo đơn giữ vé.',
    });
  }

  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CREATE_ORDER',
        targetRef: cmd.quoteId,
        decisionOutcome: 'DENIED',
        reasonCode: 'INVALID_AUTH_CLAIM',
        requestRef: cmd.confirmationId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );

    return buildBookingErrorResult({
      code: 'INVALID_AUTH_CLAIM',
      message: 'Assertion phiên không hợp lệ hoặc đã hết hạn.',
    });
  }

  const requestHash = computeCanonicalBookingRequestHash({
    operationType: 'CREATE_ORDER',
    quoteId: cmd.quoteId,
    quoteVersion: cmd.quoteVersion,
    confirmationId: cmd.confirmationId,
    admissionAck: cmd.admissionAck,
  });

  const operationKey = {
    subjectUserId: localJwt.claims.sub,
    operationType: 'CREATE_ORDER' as const,
    operationId: cmd.operationId,
    requestHash,
  };
  const temporaryCoordinationFailure = () => buildBookingErrorResult({
    code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
    message: 'Chưa thể điều phối giữ ghế. Hãy tra cứu hoặc thử lại bằng cùng mã thao tác.',
    operationRef: {
      operationType: 'CREATE_ORDER',
      operationId: cmd.operationId,
      href: `/api/v1/booking/operations/CREATE_ORDER/${cmd.operationId}`,
    },
  });
  const readWithinRequest = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    const remaining = Math.floor(requestDeadline - performance.now());
    if (remaining <= 0) return undefined;
    try {
      return await runWithHardDeadline(read(), remaining, 'Booking request deadline reached before a write.');
    } catch (error) {
      if (error instanceof BookingTransactionError) return undefined;
      throw error;
    }
  };
  const terminal = await readWithinRequest(() => lookupMatchingOperationOutcome(params.pool, operationKey));
  if (terminal === undefined) return temporaryCoordinationFailure();

  const authorize = (action: 'CREATE_HOLD' | 'CREATE_ORDER' | 'READ_OWNED_RESOURCE', signal?: AbortSignal) =>
    params.guard.authorizeCoreRequest({
      assertionJwt: params.assertionJwt,
      action,
      resourceOwnerUserId: localJwt.claims.sub,
      signal,
      liveEvidenceNotAfter: action === 'READ_OWNED_RESOURCE' ? undefined : requestDeadline,
    });

  const actions = ['CREATE_HOLD', 'CREATE_ORDER'] as const;
  const precedence = ['INVALID_AUTH_CLAIM', 'SESSION_REVOKED', 'AUTH_VERIFICATION_DEGRADED'] as const;
  let refusal: { action: (typeof actions)[number] | 'READ_OWNED_RESOURCE'; code: string } | undefined;
  const liveEvidence: CoreLiveDecisionEvidence[] = [];
  if (terminal) {
    const decision = await readWithinRequest(() => authorize('READ_OWNED_RESOURCE'));
    if (decision === undefined) return temporaryCoordinationFailure();
    if (decision.allowed) return replayTerminalResult<OrderView>(terminal, terminal.operation);
    refusal = { action: 'READ_OWNED_RESOURCE', code: decision.code };
  } else {
    const controller = new AbortController();
    const degraded = { allowed: false, code: 'AUTH_VERIFICATION_DEGRADED' } as const;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof degraded>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(degraded);
      }, Math.max(0, Math.min(authorizationTimeout, requestDeadline - performance.now())));
    });
    const decisions = await Promise.all(actions.map(async (action) => ({
      action,
      decision: await Promise.race([authorize(action, controller.signal).catch(() => degraded), timeout]),
    }))).finally(() => clearTimeout(timer));
    const denials = decisions.flatMap(({ action, decision }) => {
      if (!decision.allowed) return [{ action, code: decision.code }];
      const evidence = decision.liveEvidence;
      if (evidence?.action !== action || !Number.isFinite(evidence.deadline) || performance.now() >= evidence.deadline) {
        return [{ action, code: 'AUTH_VERIFICATION_DEGRADED' }];
      }
      liveEvidence.push(evidence);
      return [];
    });
    if (!params.guard.verifyAssertionJwt(params.assertionJwt).valid) {
      refusal = { action: 'CREATE_ORDER', code: 'INVALID_AUTH_CLAIM' };
    } else {
      refusal = precedence.map((code) => denials.find((denial) => denial?.code === code)).find(Boolean)
        ?? denials.find(Boolean);
    }
  }
  if (refusal) {
    const mapped = mapGuardDenialToBookingError(refusal.code);
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: localJwt.claims.sub,
        isAuthenticated: true,
        entitlementScope: localJwt.claims.accountStatus,
        actionCode: refusal.action,
        targetRef: cmd.quoteId,
        decisionOutcome: 'DENIED',
        reasonCode: mapped.error.code,
        requestRef: cmd.confirmationId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );
    return mapped;
  }

  // 2. Load quote & recompute source pricing digest OUTSIDE DB write lock (D04)
  const quotePreRes = await readWithinRequest(() => params.pool.query<{
    quote_id: string;
    quote_version: number;
    kind: 'CREATE' | 'REVISE';
    subject_user_id: string;
    showtime_id: string;
    seat_ids_json: string[];
    canonical_digest: string;
    pricing_version: string;
    combo_menu_version: string;
    admission_policy_version: number;
    status: 'ACTIVE' | 'CONSUMED' | 'EXPIRED';
  }>(
    `SELECT quote_id, quote_version, kind, subject_user_id::text, showtime_id,
            seat_ids_json, canonical_digest, pricing_version, combo_menu_version,
            admission_policy_version, status
     FROM booking_quotes
     WHERE quote_id = $1`,
    [cmd.quoteId]
  ));
  if (quotePreRes === undefined) return temporaryCoordinationFailure();
  const preQuote = quotePreRes.rows[0] ?? null;

  let expectedLiveDigest: string | null = null;
  let preShowtimeId: string | null = null;
  let preSeatIds: string[] = [];

  if (preQuote && preQuote.subject_user_id === localJwt.claims.sub && preQuote.kind === 'CREATE') {
    const preShowtime = await readWithinRequest(() => loadShowtimeById(params.pool, preQuote.showtime_id));
    if (preShowtime === undefined) return temporaryCoordinationFailure();
    if (preShowtime) {
      const inputs = await readWithinRequest(() => Promise.all([
        loadLayoutSeatsAndPairs(params.pool, preShowtime.layoutId),
        loadPricingRulesAndCampaigns(
          params.pool,
          preShowtime.showtimeId,
          preShowtime.pricingVersion
        ),
      ]));
      if (inputs === undefined) return temporaryCoordinationFailure();
      const [{ seats: layoutSeats, pairs }, { ticketPricesBySeatType, activeCampaigns }] = inputs;
      const preTickets = buildPricedTicketUnits({
        requestedSeatIds: preQuote.seat_ids_json,
        layoutSeats,
        sweetboxPairs: pairs,
        ticketPricesBySeatType,
        liveAllocationsBySeat: new Map(),
        dbNow: preShowtime.dbNow,
        skipAvailabilityCheck: true,
      });
      if (preTickets.ok) {
        if (preQuote.quote_version === cmd.quoteVersion && preQuote.status === 'ACTIVE') {
          preShowtimeId = preQuote.showtime_id;
          preSeatIds = preTickets.canonicalSeatIds;
        }
        const prePricing = calculateLinesWithAutomaticDiscounts({
          items: preTickets.units.map((u) => ({
            lineId: u.lineId,
            lineKind: u.lineKind,
            refId: u.refId,
            label: u.label,
            seatIds: u.seatIds,
            seatType: u.seatType,
            unitKind: u.unitKind,
            quantity: u.quantity,
            baseAmountVnd: u.baseAmountVnd,
          })),
          campaigns: activeCampaigns,
        });
        const livePolicy: AdmissionPolicySnapshot = {
          version: preShowtime.admissionPolicyVersion,
          ageRating: preShowtime.admissionAgeRating,
          childCurfewNotice: preShowtime.admissionChildCurfewNotice,
          idRequirementNotice: preShowtime.admissionIdRequirementNotice,
          acknowledgmentRequiredText: buildAdmissionAcknowledgmentText({
            ageRating: preShowtime.admissionAgeRating,
            childCurfewNotice: preShowtime.admissionChildCurfewNotice,
            idRequirementNotice: preShowtime.admissionIdRequirementNotice,
          }),
        };
        expectedLiveDigest = buildCanonicalQuoteDigest({
          kind: 'CREATE',
          showtimeId: preShowtime.showtimeId,
          orderId: null,
          holdId: null,
          baseRevision: null,
          pricingVersion: preShowtime.pricingVersion,
          comboMenuVersion: preShowtime.comboMenuVersion,
          admissionPolicy: livePolicy,
          seatIds: preTickets.canonicalSeatIds,
          comboSelections: [],
          voucherRef: null,
          lines: prePricing.lines,
          totalBaseVnd: prePricing.totalBaseVnd.toString(),
          totalAutoDiscountVnd: prePricing.totalAutoDiscountVnd.toString(),
          totalVoucherDiscountVnd: prePricing.totalVoucherDiscountVnd.toString(),
          totalPayableVnd: prePricing.totalPayableVnd.toString(),
        });
      }
    }
  }

  let reconciled: CoreBookingResult<OrderView | OperationView> | undefined;
  const reconcileOperation = async (): Promise<boolean> => {
    const read = await readWithinRequest(() => authorize('READ_OWNED_RESOURCE'));
    if (read === undefined) {
      reconciled = temporaryCoordinationFailure();
    } else if (!read.allowed) {
      reconciled = mapGuardDenialToBookingError(read.code);
    } else {
      const outcome = await readWithinRequest(() => lookupMatchingOperationOutcome(params.pool, operationKey, true));
      if (outcome === undefined) {
        reconciled = temporaryCoordinationFailure();
      } else if (outcome) {
        reconciled = outcome.operation.state === 'PROCESSING'
          ? { ok: true, httpStatus: 202, data: outcome.operation }
          : replayTerminalResult<OrderView>(outcome, outcome.operation);
      }
    }
    return reconciled !== undefined;
  };

  const writeBudgetRemaining = () => Math.min(
    BOOKING_TX_BUDGET_MS, Math.floor(requestDeadline - performance.now())
  );
  const coordinationDeadline = Math.min(
    performance.now() + REDIS_SEAT_LEASE_MS, requestDeadline - BOOKING_TX_BUDGET_MS
  );
  let coordination: Awaited<ReturnType<typeof tryAcquireRedisSeatFastLocks>> | null = null;
  let fallback = false;
  if (params.redis && preShowtimeId) {
    const { redis } = params;
    const showtimeId = preShowtimeId;
    const acquire = () => tryAcquireRedisSeatFastLocks(
      redis, showtimeId, preSeatIds, REDIS_SEAT_LEASE_MS, reconcileOperation, coordinationDeadline
    );
    coordination = await acquire();
    const observedBusy = coordination.kind === 'BUSY';
    if (observedBusy || coordination.kind === 'RETRY') {
      if (await reconcileOperation()) return reconciled ?? temporaryCoordinationFailure();
      const jitterLimit = Math.min(25, Math.floor(coordinationDeadline - performance.now()) - 1);
      if (jitterLimit > 0) {
        await wait(crypto.randomInt(1, jitterLimit + 1));
        coordination = await acquire();
      }
    }
    if (coordination.kind !== 'ACQUIRED') {
      if (coordination.kind === 'RECONCILED' || await reconcileOperation()) {
        return reconciled ?? temporaryCoordinationFailure();
      }

      // Shed instead of queueing. Keep one DB pool slot available to other work.
      if (observedBusy || coordination.kind !== 'UNAVAILABLE' || redisFallbackInUse.has(params.pool)
        || params.pool.waitingCount > 0
        || params.pool.totalCount - params.pool.idleCount >= (params.pool.options.max ?? 10) - 1
        || writeBudgetRemaining() <= BOOKING_COMMIT_TAIL_RESERVE_MS) {
        return temporaryCoordinationFailure();
      }
      redisFallbackInUse.add(params.pool);
      fallback = true;
    }
  }

  let createdOrderMeta: { showtimeId: string; holdId: string } | null = null;

  try {
    const writeBudget = writeBudgetRemaining();
    if (writeBudget <= BOOKING_COMMIT_TAIL_RESERVE_MS) return temporaryCoordinationFailure();
    const txOutcome = await runBookingWriteTransaction<CoreBookingResult<OrderView | OperationView>>({
      pool: params.pool,
      guard: params.guard,
      claims: localJwt.claims,
      budget: { totalBudgetMs: writeBudget },
      seatLeaseExpiresAt: coordination?.kind === 'ACQUIRED' ? coordination.attempt.expiresAt : undefined,
      liveEvidence,
      faultHooks: params.txFaultHooks,
      verifyBeforeCommit: async (tx) => {
        if (!createdOrderMeta) return;
        const commitDeadlineCheck = await tx.client.query<{
          sale_status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
          sale_cutoff_at_utc: Date;
          hold_status: 'ACTIVE' | 'RELEASED' | 'CONVERTED' | 'EXPIRED';
          hold_expires_at: Date;
          decision_now: Date;
        }>(
          `SELECT s.sale_status, s.sale_cutoff_at_utc,
                  h.status AS hold_status, h.expires_at AS hold_expires_at,
                  clock_timestamp() AS decision_now
           FROM booking_showtimes s
           JOIN booking_seat_holds h ON h.hold_id = $2
           WHERE s.showtime_id = $1`,
          [createdOrderMeta.showtimeId, createdOrderMeta.holdId]
        );
        const cRow = commitDeadlineCheck.rows[0];
        if (
          !cRow ||
          cRow.sale_status !== 'ACTIVE' ||
          cRow.decision_now.getTime() >= cRow.sale_cutoff_at_utc.getTime()
        ) {
          throw new BookingTransactionError({
            httpStatus: 409,
            code: 'SHOWTIME_NOT_BOOKABLE',
            message: 'Suất chiếu đã dừng bán hoặc vượt mốc T−5 trước thời điểm xác nhận giao dịch.',
          });
        }
        if (
          cRow.hold_status !== 'ACTIVE' ||
          cRow.hold_expires_at.getTime() <= cRow.decision_now.getTime()
        ) {
          throw new BookingTransactionError({
            httpStatus: 409,
            code: 'HOLD_EXPIRED',
            message: 'Lượt giữ ghế đã hết hạn trước thời điểm ghi nhận.',
          });
        }
      },
      execute: async (tx) => {
        const claim = await claimOperation(tx.client, {
          subjectUserId: tx.claims.sub,
          operationType: 'CREATE_ORDER',
          operationId: cmd.operationId,
          confirmationId: cmd.confirmationId,
          quoteId: cmd.quoteId,
          quoteVersion: cmd.quoteVersion,
          canonicalDigest: preQuote?.canonical_digest ?? requestHash,
          requestHash,
          ownerInstanceId: params.ownerInstanceId,
          dbNow: tx.dbNowAfterLock,
        });

        if (claim.kind === 'EXISTING_TERMINAL') {
          const stored = await readTerminalOutcomePayload(
            tx.client,
            tx.claims.sub,
            'CREATE_ORDER',
            cmd.operationId
          );
          return replayTerminalResult<OrderView>(stored, claim.operation);
        }
        if (claim.kind === 'EXISTING_PROCESSING') {
          return { ok: true, httpStatus: 202, data: claim.operation };
        }
        if (claim.kind === 'REJECTED') {
          return buildBookingErrorResult({
            code: claim.errorCode as any,
            message:
              claim.errorCode === 'CONFIRMATION_ALREADY_BOUND'
                ? 'Mã xác nhận đã được gắn với một thao tác khác.'
                : claim.errorCode === 'OPERATION_MISMATCH'
                  ? 'Mã thao tác đã dùng với nội dung yêu cầu khác.'
                  : 'Cửa sổ hợp lệ của mã thao tác đã hết.',
            operationRef: claim.operationRef
              ? {
                  operationType: claim.operationRef.operationType,
                  operationId: claim.operationRef.operationId,
                  href: `/api/v1/booking/operations/${claim.operationRef.operationType}/${claim.operationRef.operationId}`,
                }
              : null,
            serverTime: tx.dbNowAfterLock,
          });
        }

        const recordTerminalFailure = async (
          code: Parameters<typeof buildBookingErrorResult>[0]['code'],
          message: string
        ): Promise<CoreBookingFailure> => {
          const errRes = buildBookingErrorResult({
            code,
            message,
            operationRef: {
              operationType: 'CREATE_ORDER',
              operationId: cmd.operationId,
              href: `/api/v1/booking/operations/CREATE_ORDER/${cmd.operationId}`,
            },
            serverTime: tx.dbNowAfterLock,
          });
          const committedFail = await failOperationOutcome(tx.client, {
            subjectUserId: tx.claims.sub,
            operationType: 'CREATE_ORDER',
            operationId: cmd.operationId,
            fenceToken: claim.fenceToken,
            httpStatus: errRes.httpStatus,
            errorCode: errRes.error.code,
            outcomeJson: errRes.error,
          });
          if (!committedFail) {
            throw new BookingTransactionError({
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: 'Operation lease lost before recording terminal rejection.',
            });
          }
          await recordSensitiveMutationAuditTx(tx.client, {
            eventId: crypto.randomUUID(),
            serviceName: 'cinema-core',
            environment: params.guard.coreConfig.nodeEnv,
            subjectUserId: tx.claims.sub,
            isAuthenticated: true,
            entitlementScope: tx.claims.accountStatus,
            actionCode: 'CREATE_ORDER',
            targetRef: cmd.quoteId,
            decisionOutcome: 'DENIED',
            reasonCode: code,
            requestRef: cmd.confirmationId,
            operationId: cmd.operationId,
          });
          return errRes;
        };

        const quoteLockRes = await tx.client.query<{
          quote_id: string;
          quote_version: number;
          kind: 'CREATE' | 'REVISE';
          subject_user_id: string;
          showtime_id: string;
          seat_ids_json: string[];
          canonical_digest: string;
          pricing_version: string;
          combo_menu_version: string;
          admission_policy_version: number;
          admission_policy_snapshot_json: AdmissionPolicySnapshot;
          lines_json: QuoteLineAllocation[];
          total_base_vnd: string;
          total_auto_discount_vnd: string;
          total_voucher_discount_vnd: string;
          total_payable_vnd: string;
          status: 'ACTIVE' | 'CONSUMED' | 'EXPIRED';
          expires_at: Date;
          db_now: Date;
          st_layout_id: string;
          st_layout_version: number;
          st_sale_status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
          st_sale_cutoff_at_utc: Date;
          st_pricing_version: string;
          st_combo_menu_version: string;
          st_admission_policy_version: number;
          maint_seat_ids: string[];
        }>(
          `SELECT q.quote_id, q.quote_version, q.kind, q.subject_user_id::text, q.showtime_id,
                  q.seat_ids_json, q.canonical_digest, q.pricing_version, q.combo_menu_version,
                  q.admission_policy_version, q.admission_policy_snapshot_json,
                  q.lines_json, q.total_base_vnd::text, q.total_auto_discount_vnd::text,
                  q.total_voucher_discount_vnd::text, q.total_payable_vnd::text,
                  q.status, q.expires_at, clock_timestamp() AS db_now,
                  s.layout_id AS st_layout_id, s.layout_version AS st_layout_version,
                  s.sale_status AS st_sale_status, s.sale_cutoff_at_utc AS st_sale_cutoff_at_utc,
                  s.pricing_version AS st_pricing_version,
                  s.combo_menu_version AS st_combo_menu_version,
                  s.admission_policy_version AS st_admission_policy_version,
                  COALESCE((
                    SELECT array_agg(ls.seat_id)
                    FROM booking_layout_seats ls
                    WHERE ls.layout_id = s.layout_id
                      AND ls.seat_id = ANY(SELECT jsonb_array_elements_text(q.seat_ids_json))
                      AND ls.is_maintenance = true
                  ), ARRAY[]::varchar[]) AS maint_seat_ids
           FROM booking_quotes q
           JOIN booking_showtimes s ON s.showtime_id = q.showtime_id
           WHERE q.quote_id = $1
           FOR UPDATE OF q
           FOR SHARE OF s`,
          [cmd.quoteId]
        );
        await tx.recheckLiveEvidence();
        const quote = quoteLockRes.rows[0];
        if (!quote || quote.subject_user_id !== tx.claims.sub || quote.kind !== 'CREATE') {
          return await recordTerminalFailure('QUOTE_NOT_FOUND', 'Không tìm thấy báo giá hợp lệ.');
        }
        if (quote.quote_version !== cmd.quoteVersion) {
          return await recordTerminalFailure('QUOTE_STALE', 'Phiên bản báo giá đã thay đổi.');
        }
        if (quote.status === 'CONSUMED') {
          return await recordTerminalFailure('QUOTE_CONSUMED', 'Báo giá đã được sử dụng cho một đơn khác.');
        }
        if (quote.status === 'EXPIRED' || quote.expires_at.getTime() <= quote.db_now.getTime()) {
          await tx.client.query(
            `UPDATE booking_quotes SET status = 'EXPIRED' WHERE quote_id = $1 AND status = 'ACTIVE'`,
            [quote.quote_id]
          );
          return await recordTerminalFailure('QUOTE_EXPIRED', 'Báo giá đã hết hiệu lực, vui lòng lập báo giá mới.');
        }

        if (cmd.admissionAck.policyVersion !== quote.admission_policy_version) {
          return await recordTerminalFailure(
            'QUOTE_STALE',
            'Điều kiện vào rạp đã thay đổi so với phiên bản bạn đã xác nhận.'
          );
        }

        if (
          quote.st_sale_status !== 'ACTIVE' ||
          quote.db_now.getTime() >= quote.st_sale_cutoff_at_utc.getTime()
        ) {
          return await recordTerminalFailure(
            'SHOWTIME_NOT_BOOKABLE',
            'Suất chiếu đã dừng bán hoặc đã qua mốc đóng bán trước giờ chiếu.'
          );
        }

        // Check source versions + precomputed digest parity before claiming seats
        if (
          quote.st_pricing_version !== quote.pricing_version ||
          quote.st_combo_menu_version !== quote.combo_menu_version ||
          quote.st_admission_policy_version !== quote.admission_policy_version ||
          (expectedLiveDigest !== null && expectedLiveDigest !== quote.canonical_digest)
        ) {
          return await recordTerminalFailure(
            'QUOTE_STALE',
            'Thông tin giá vé hoặc điều kiện vào rạp đã thay đổi. Vui lòng xác nhận báo giá mới.'
          );
        }

        // Check active vs expired subject hold in one roundtrip (partial unique index guarantees <= 1 ACTIVE row)
        const subjectHolds = await tx.client.query<{ hold_id: string; is_expired: boolean }>(
          `SELECT hold_id, (expires_at <= clock_timestamp()) AS is_expired
           FROM booking_seat_holds
           WHERE subject_user_id = $1::uuid
             AND status = 'ACTIVE'
           FOR UPDATE`,
          [tx.claims.sub]
        );
        await tx.recheckLiveEvidence();
        if (subjectHolds.rows.some((r) => !r.is_expired)) {
          return await recordTerminalFailure(
            'ACTIVE_HOLD_EXISTS',
            'Bạn đang có một lượt giữ ghế hiệu lực khác. Vui lòng tiếp tục hoặc hủy lượt giữ hiện tại.'
          );
        }
        if (subjectHolds.rows.some((r) => r.is_expired)) {
          await reclaimExpiredSubjectHoldTx(tx.client, tx.claims.sub);
        }

        if (quote.maint_seat_ids.length > 0) {
          return await recordTerminalFailure(
            'SEAT_MAINTENANCE',
            `Ghế ${quote.maint_seat_ids.join(', ')} hiện đang bảo trì.`
          );
        }

        // SAVEPOINT around hold/seat/order writes so lost seat race leaves 0 partial mutations
        await tx.client.query('SAVEPOINT booking_domain_step');

        const holdId = `hold_${crypto.randomUUID()}`;
        const orderId = `ord_${crypto.randomUUID()}`;
        const holdInsert = await tx.client.query<{ expires_at: Date; created_at: Date }>(
          `INSERT INTO booking_seat_holds (
             hold_id, subject_user_id, showtime_id, seat_count, status
           ) VALUES ($1, $2::uuid, $3, $4, 'ACTIVE')
           RETURNING expires_at, created_at`,
          [holdId, tx.claims.sub, quote.showtime_id, quote.seat_ids_json.length]
        );
        const holdRow = holdInsert.rows[0]!;

        if (quote.seat_ids_json.length > 0) {
          await tx.client.query(
            `INSERT INTO booking_seat_hold_items (hold_id, seat_id, showtime_id)
             SELECT $1, seat_id, $2
             FROM unnest($3::varchar[]) AS seat_id`,
            [holdId, quote.showtime_id, quote.seat_ids_json]
          );
        }

        const seatClaim = await claimSeatsAtomicForHoldTx(tx.client, {
          showtimeId: quote.showtime_id,
          holdId,
          seatIds: quote.seat_ids_json,
          holdExpiresAt: holdRow.expires_at,
        });

        await tx.recheckLiveEvidence();
        if (!seatClaim.claimedAll) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          return await recordTerminalFailure(
            'SEATS_UNAVAILABLE',
            `Ghế ${seatClaim.missingSeatIds.join(', ')} vừa được giữ hoặc đã bán.`
          );
        }

        // Re-verify T-5 cutoff, active showtime status, and quote/hold expiry AFTER seat/hold locks
        const postLockCheck = await tx.client.query<{
          sale_status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
          sale_cutoff_at_utc: Date;
          quote_expires_at: Date;
          hold_expires_at: Date;
          decision_now: Date;
        }>(
          `SELECT s.sale_status, s.sale_cutoff_at_utc,
                  q.expires_at AS quote_expires_at,
                  h.expires_at AS hold_expires_at,
                  clock_timestamp() AS decision_now
           FROM booking_showtimes s
           JOIN booking_quotes q ON q.quote_id = $2
           JOIN booking_seat_holds h ON h.hold_id = $3
           WHERE s.showtime_id = $1`,
           [quote.showtime_id, quote.quote_id, holdId]
        );
        const postLock = postLockCheck.rows[0];
        if (
          !postLock ||
          postLock.sale_status !== 'ACTIVE' ||
          postLock.decision_now.getTime() >= postLock.sale_cutoff_at_utc.getTime()
        ) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          return await recordTerminalFailure(
            'SHOWTIME_NOT_BOOKABLE',
            'Suất chiếu đã dừng bán hoặc đã qua mốc đóng bán T−5 trong lúc giữ ghế.'
          );
        }
        if (postLock.decision_now.getTime() >= postLock.quote_expires_at.getTime()) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          await tx.client.query(
            `UPDATE booking_quotes SET status = 'EXPIRED' WHERE quote_id = $1 AND status = 'ACTIVE'`,
            [quote.quote_id]
          );
          return await recordTerminalFailure(
            'QUOTE_EXPIRED',
            'Báo giá đã hết hiệu lực trong lúc giữ ghế.'
          );
        }
        if (postLock.hold_expires_at.getTime() <= postLock.decision_now.getTime()) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          return await recordTerminalFailure('HOLD_EXPIRED', 'Lượt giữ ghế đã hết hạn.');
        }

        const totalBase = BigInt(quote.total_base_vnd);
        const totalDiscount =
          BigInt(quote.total_auto_discount_vnd) + BigInt(quote.total_voucher_discount_vnd);
        const totalPayable = BigInt(quote.total_payable_vnd);
        const branch = totalPayable === 0n ? 'ZERO' : 'POSITIVE';

        await tx.client.query(
          `INSERT INTO booking_orders (
             order_id, subject_user_id, showtime_id, hold_id,
             current_revision, purchase_generation, order_status
           ) VALUES ($1, $2::uuid, $3, $4, 1, 1, 'OPEN')`,
          [orderId, tx.claims.sub, quote.showtime_id, holdId]
        );

        await tx.client.query(
          `INSERT INTO booking_order_revisions (
             revision_id, order_id, revision, quote_id, canonical_digest,
             total_base_vnd, total_discount_vnd, total_payable_vnd,
             branch, admission_policy_version, admission_policy_snapshot_json,
             confirmed_admission_group_ack
           ) VALUES (
             $1, $2, 1, $3, $4,
             $5::bigint, $6::bigint, $7::bigint,
             $8, $9, $10::jsonb, true
           )`,
          [
            `rev_${crypto.randomUUID()}`,
            orderId,
            quote.quote_id,
            quote.canonical_digest,
            totalBase.toString(),
            totalDiscount.toString(),
            totalPayable.toString(),
            branch,
            quote.admission_policy_version,
            JSON.stringify(quote.admission_policy_snapshot_json),
          ]
        );

        if (quote.lines_json.length > 0) {
          const linePks: string[] = [];
          const lineIds: string[] = [];
          const lineKinds: string[] = [];
          const refIds: string[] = [];
          const labels: string[] = [];
          const unitKinds: Array<string | null> = [];
          const quantities: number[] = [];
          const sortOrders: number[] = [];
          const baseAmounts: string[] = [];
          const autoDiscounts: string[] = [];
          const autoCampaignIds: Array<string | null> = [];
          const voucherDiscounts: string[] = [];
          const finalAmounts: string[] = [];

          const seatLinePks: string[] = [];
          const seatIds: string[] = [];
          const seatPositions: number[] = [];

          const discPks: string[] = [];
          const discLineIds: string[] = [];
          const discSourceIds: string[] = [];
          const discAmounts: string[] = [];

          let sortOrder = 1;
          for (const line of quote.lines_json) {
            const linePk = `${orderId}:rev1:${line.lineId}`;
            linePks.push(linePk);
            lineIds.push(line.lineId);
            lineKinds.push(line.lineKind);
            refIds.push(line.refId);
            labels.push(line.label);
            unitKinds.push(line.unitKind ?? null);
            quantities.push(line.quantity);
            sortOrders.push(sortOrder);
            baseAmounts.push(line.baseAmountVnd);
            autoDiscounts.push(line.autoDiscountVnd);
            autoCampaignIds.push(line.autoDiscountCampaignId ?? null);
            voucherDiscounts.push(line.voucherDiscountVnd);
            finalAmounts.push(line.finalAmountVnd);

            let seatPos = 1;
            for (const seatId of line.seatIds) {
              seatLinePks.push(linePk);
              seatIds.push(seatId);
              seatPositions.push(seatPos);
              seatPos += 1;
            }

            if (BigInt(line.autoDiscountVnd) > 0n && line.autoDiscountCampaignId) {
              discPks.push(`disc_${crypto.randomUUID()}`);
              discLineIds.push(line.lineId);
              discSourceIds.push(line.autoDiscountCampaignId);
              discAmounts.push(line.autoDiscountVnd);
            }
            sortOrder += 1;
          }

          await tx.client.query(
            `INSERT INTO booking_order_priced_lines (
               line_pk, order_id, revision, line_id, line_kind, ref_id, label,
               unit_kind, quantity, sort_order,
               base_amount_vnd, auto_discount_vnd, auto_discount_campaign_id,
               voucher_discount_vnd, final_amount_vnd
             )
             SELECT t.line_pk, $1, 1, t.line_id, t.line_kind, t.ref_id, t.label,
                    t.unit_kind, t.quantity, t.sort_order,
                    t.base_amount_vnd, t.auto_discount_vnd, t.auto_discount_campaign_id,
                    t.voucher_discount_vnd, t.final_amount_vnd
             FROM unnest(
               $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[], $6::varchar[],
               $7::varchar[], $8::integer[], $9::integer[],
               $10::bigint[], $11::bigint[], $12::varchar[], $13::bigint[], $14::bigint[]
             ) AS t(
               line_pk, line_id, line_kind, ref_id, label,
               unit_kind, quantity, sort_order,
               base_amount_vnd, auto_discount_vnd, auto_discount_campaign_id,
               voucher_discount_vnd, final_amount_vnd
             )`,
            [
              orderId,
              linePks,
              lineIds,
              lineKinds,
              refIds,
              labels,
              unitKinds,
              quantities,
              sortOrders,
              baseAmounts,
              autoDiscounts,
              autoCampaignIds,
              voucherDiscounts,
              finalAmounts,
            ]
          );

          if (seatLinePks.length > 0) {
            await tx.client.query(
              `INSERT INTO booking_order_line_seats (line_pk, seat_id, seat_position)
               SELECT t.line_pk, t.seat_id, t.seat_position
               FROM unnest($1::varchar[], $2::varchar[], $3::integer[]) AS t(line_pk, seat_id, seat_position)`,
              [seatLinePks, seatIds, seatPositions]
            );
          }

          if (discPks.length > 0) {
            await tx.client.query(
              `INSERT INTO booking_order_discounts (
                 discount_pk, order_id, revision, line_id, source_kind, source_id, amount_vnd
               )
               SELECT t.discount_pk, $1, 1, t.line_id, 'AUTO_CAMPAIGN', t.source_id, t.amount_vnd
               FROM unnest($2::varchar[], $3::varchar[], $4::varchar[], $5::bigint[]) AS t(
                 discount_pk, line_id, source_id, amount_vnd
               )`,
              [orderId, discPks, discLineIds, discSourceIds, discAmounts]
            );
          }
        }

        const outboxPayload = buildShowtimeOutboxEvent({
          showtimeId: quote.showtime_id,
          eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED',
          layoutVersionHint: quote.st_layout_version,
          pricingVersionHint: quote.st_pricing_version,
          comboMenuVersionHint: quote.st_combo_menu_version,
          reason: 'HOLD_CREATED',
        });
        const consumeOutboxRes = await tx.client.query<{ consumed: boolean }>(
          `WITH upd_quote AS (
             UPDATE booking_quotes
             SET status = 'CONSUMED',
                 consumed_by_operation_id = $2::uuid,
                 consumed_order_id = $3,
                 consumed_revision = 1
             WHERE quote_id = $1 AND status = 'ACTIVE'
             RETURNING quote_id
           ),
           ins_outbox AS (
             INSERT INTO booking_outbox_events (
               event_id, aggregate_type, aggregate_id, event_type, payload_json
             )
             SELECT $4::uuid, 'SHOWTIME', $5, 'SHOWTIME_SNAPSHOT_INVALIDATED', $6::jsonb
             FROM upd_quote
           )
           SELECT EXISTS (SELECT 1 FROM upd_quote) AS consumed`,
          [
            quote.quote_id,
            cmd.operationId,
            orderId,
            outboxPayload.eventId,
            quote.showtime_id,
            JSON.stringify(outboxPayload),
          ]
        );
        if (!consumeOutboxRes.rows[0]?.consumed) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          return await recordTerminalFailure(
            'QUOTE_CONSUMED',
            'Báo giá đã bị tiêu thụ đồng thời bởi yêu cầu khác.'
          );
        }

        await recordSensitiveMutationAuditTx(tx.client, {
          eventId: crypto.randomUUID(),
          serviceName: 'cinema-core',
          environment: params.guard.coreConfig.nodeEnv,
          subjectUserId: tx.claims.sub,
          isAuthenticated: true,
          entitlementScope: tx.claims.accountStatus,
          actionCode: 'CREATE_ORDER',
          targetRef: orderId,
          decisionOutcome: 'ALLOWED',
          reasonCode: 'ORDER_CREATED',
          requestRef: cmd.confirmationId,
          operationId: cmd.operationId,
        });

        const orderView = OrderViewSchema.parse({
          orderId,
          showtimeId: quote.showtime_id,
          currentRevision: 1,
          purchaseGeneration: 1,
          orderStatus: 'OPEN',
          holdId,
          holdStatus: 'ACTIVE',
          holdExpiresAt: holdRow.expires_at.toISOString(),
          serverTime: holdRow.created_at.toISOString(),
          totalBaseVnd: quote.total_base_vnd,
          totalDiscountVnd: totalDiscount.toString(),
          totalPayableVnd: quote.total_payable_vnd,
          branch,
          admissionPolicySnapshot: quote.admission_policy_snapshot_json,
          confirmedAdmissionGroupAck: true,
          lines: quote.lines_json,
          voucherReservation: null,
          activePurchaseOperationRef: null,
          revisionCreatedAt: holdRow.created_at.toISOString(),
        });

        if (params.txFaultHooks?.beforeOutcomeWrite) {
          await params.txFaultHooks.beforeOutcomeWrite(tx.client);
        }

        const committed = await commitOperationOutcome(tx.client, {
          subjectUserId: tx.claims.sub,
          operationType: 'CREATE_ORDER',
          operationId: cmd.operationId,
          fenceToken: claim.fenceToken,
          httpStatus: 201,
          orderId,
          holdId,
          orderRevision: 1,
          outcomeJson: orderView,
        });
        if (!committed) {
          await tx.client.query('ROLLBACK TO SAVEPOINT booking_domain_step');
          await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Lease expired while committing order creation.',
          });
        }

        await tx.client.query('RELEASE SAVEPOINT booking_domain_step');
        createdOrderMeta = { showtimeId: quote.showtime_id, holdId };
        return { ok: true, httpStatus: 201, data: orderView };
      },
    });

    return txOutcome;
  } catch (err) {
    if (err instanceof BookingSeatLeaseExpired && params.redis && coordination?.kind === 'ACQUIRED') {
      await releaseRedisSeatFastLocks(params.redis, coordination.attempt);
      coordination = null;
      await reconcileOperation();
      return reconciled ?? temporaryCoordinationFailure();
    }
    if (err instanceof BookingAuditPersistenceError) {
      return buildBookingErrorResult({
        code: 'AUDIT_SOURCE_UNAVAILABLE',
        message: 'Không thể lưu kiểm toán bắt buộc cho giao dịch; thao tác đã được hủy an toàn.',
        retryable: true,
      });
    }
    if (err instanceof BookingLiveEvidenceExpired && canRetry
      && requestDeadline - performance.now() > BOOKING_TX_BUDGET_MS) {
      // The transaction has rolled back. The caller retries after releasing Redis and fallback capacity.
      throw err;
    }
    if (err instanceof BookingTransactionError) {
      if (
        err.code === 'INVALID_AUTH_CLAIM' ||
        err.code === 'SESSION_REVOKED' ||
        err.code === 'AUTH_VERIFICATION_DEGRADED'
      ) {
        await persistPreClaimDenialSafe(
          params.pool,
          {
            eventId: crypto.randomUUID(),
            serviceName: 'cinema-core',
            environment: params.guard.coreConfig.nodeEnv,
            subjectUserId: localJwt.claims.sub,
            isAuthenticated: true,
            entitlementScope: localJwt.claims.accountStatus,
            actionCode: 'CREATE_ORDER',
            targetRef: cmd.quoteId,
            decisionOutcome: 'DENIED',
            reasonCode: err.code,
            requestRef: cmd.confirmationId,
            operationId: cmd.operationId,
          },
          params.onAuditGap
        );
      }
      return buildBookingErrorResult({
        code: err.code,
        message: err.message,
        retryable: err.httpStatus === 503,
        nextAction: err.ambiguousCommit ? 'POLL_OPERATION' : undefined,
        operationRef: err.ambiguousCommit || err instanceof BookingLiveEvidenceExpired
          ? {
              operationType: 'CREATE_ORDER',
              operationId: cmd.operationId,
              href: `/api/v1/booking/operations/CREATE_ORDER/${cmd.operationId}`,
            }
          : null,
      });
    }
    throw err;
  } finally {
    if (fallback) redisFallbackInUse.delete(params.pool);
    if (params.redis && coordination?.kind === 'ACQUIRED') {
      await releaseRedisSeatFastLocks(params.redis, coordination.attempt);
    }
  }
}

export async function releaseOrder(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  redis?: Redis;
  eventBus?: BookingSeatEventBus;
  ownerInstanceId: string;
  assertionJwt: string | null | undefined;
  orderId: string;
  command: ReleaseOrderCommand | Record<string, unknown>;
  txFaultHooks?: BookingWriteFaultHooks;
  onAuditGap?: (signal: AuditGapSignal) => void;
}): Promise<CoreBookingResult<ReleaseOrderResponse | OperationView>> {
  const rawCmd = params.command as Partial<ReleaseOrderCommand>;
  if (typeof rawCmd?.operationId !== 'string' || !UuidV7Schema.safeParse(rawCmd.operationId).success) {
    return buildBookingErrorResult({
      code: 'INVALID_OPERATION_ID',
      message: 'Mã thao tác operationId phải là UUIDv7 hợp lệ.',
    });
  }
  const parsed = ReleaseOrderCommandSchema.safeParse(params.command);
  if (!parsed.success) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Yêu cầu hủy giữ chỗ (B-08) không hợp lệ.',
    });
  }
  const cmd = parsed.data;

  if (!params.assertionJwt || params.assertionJwt.trim().length === 0) {
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CANCEL_OWNED_HOLD',
        targetRef: params.orderId,
        decisionOutcome: 'DENIED',
        reasonCode: 'AUTH_REQUIRED',
        requestRef: cmd.holdId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );
    return buildBookingErrorResult({
      code: 'AUTH_REQUIRED',
      message: 'Cần đăng nhập để hủy giữ chỗ.',
    });
  }
  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CANCEL_OWNED_HOLD',
        targetRef: params.orderId,
        decisionOutcome: 'DENIED',
        reasonCode: 'INVALID_AUTH_CLAIM',
        requestRef: cmd.holdId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );
    return buildBookingErrorResult({
      code: 'INVALID_AUTH_CLAIM',
      message: 'Assertion phiên không hợp lệ.',
    });
  }

  const authRes = await params.guard.authorizeCoreRequest({
    assertionJwt: params.assertionJwt,
    action: 'CANCEL_OWNED_HOLD',
    resourceOwnerUserId: localJwt.claims.sub,
  });
  if (!authRes.allowed) {
    const mapped = mapGuardDenialToBookingError(authRes.code);
    await persistPreClaimDenialSafe(
      params.pool,
      {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: params.guard.coreConfig.nodeEnv,
        subjectUserId: localJwt.claims.sub,
        isAuthenticated: true,
        entitlementScope: localJwt.claims.accountStatus,
        actionCode: 'CANCEL_OWNED_HOLD',
        targetRef: params.orderId,
        decisionOutcome: 'DENIED',
        reasonCode: mapped.error.code,
        requestRef: cmd.holdId,
        operationId: cmd.operationId,
      },
      params.onAuditGap
    );
    return mapped;
  }

  const requestHash = computeCanonicalBookingRequestHash({
    operationType: 'RELEASE_ORDER',
    orderId: params.orderId,
    baseRevision: cmd.baseRevision,
    holdId: cmd.holdId,
  });

  try {
    const res = await runBookingWriteTransaction<CoreBookingResult<ReleaseOrderResponse | OperationView>>({
      pool: params.pool,
      guard: params.guard,
      claims: localJwt.claims,
      faultHooks: params.txFaultHooks,
      execute: async (tx) => {
        const claim = await claimOperation(tx.client, {
          subjectUserId: tx.claims.sub,
          operationType: 'RELEASE_ORDER',
          operationId: cmd.operationId,
          confirmationId: null,
          canonicalDigest: requestHash,
          requestHash,
          ownerInstanceId: params.ownerInstanceId,
        });

        if (claim.kind === 'EXISTING_TERMINAL') {
          const stored = await readTerminalOutcomePayload(
            tx.client,
            tx.claims.sub,
            'RELEASE_ORDER',
            cmd.operationId
          );
          return replayTerminalResult<ReleaseOrderResponse>(stored, claim.operation);
        }
        if (claim.kind === 'EXISTING_PROCESSING') {
          return { ok: true, httpStatus: 202, data: claim.operation };
        }
        if (claim.kind === 'REJECTED') {
          return buildBookingErrorResult({
            code: claim.errorCode as any,
            message: 'Mã thao tác hủy giữ chỗ không hợp lệ hoặc hết cửa sổ.',
            serverTime: tx.dbNowAfterLock,
          });
        }

        const recordReleaseFail = async (
          code: Parameters<typeof buildBookingErrorResult>[0]['code'],
          message: string
        ): Promise<CoreBookingFailure> => {
          const errRes = buildBookingErrorResult({
            code,
            message,
            operationRef: {
              operationType: 'RELEASE_ORDER',
              operationId: cmd.operationId,
              href: `/api/v1/booking/operations/RELEASE_ORDER/${cmd.operationId}`,
            },
            serverTime: tx.dbNowAfterLock,
          });
          if (params.txFaultHooks?.beforeOutcomeWrite) {
            await params.txFaultHooks.beforeOutcomeWrite(tx.client);
          }
          const recordedFail = await failOperationOutcome(tx.client, {
            subjectUserId: tx.claims.sub,
            operationType: 'RELEASE_ORDER',
            operationId: cmd.operationId,
            fenceToken: claim.fenceToken,
            httpStatus: errRes.httpStatus,
            errorCode: errRes.error.code,
            outcomeJson: errRes.error,
          });
          if (!recordedFail) {
            throw new BookingTransactionError({
              httpStatus: 503,
              code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
              message: 'Operation lease or fence token expired before recording release rejection.',
            });
          }
          await recordSensitiveMutationAuditTx(tx.client, {
            eventId: crypto.randomUUID(),
            serviceName: 'cinema-core',
            environment: params.guard.coreConfig.nodeEnv,
            subjectUserId: tx.claims.sub,
            isAuthenticated: true,
            entitlementScope: tx.claims.accountStatus,
            actionCode: 'CANCEL_OWNED_HOLD',
            targetRef: params.orderId,
            decisionOutcome: 'DENIED',
            reasonCode: code,
            requestRef: cmd.holdId,
            operationId: cmd.operationId,
          });
          return errRes;
        };

        const boundary = await inspectOrderPurchaseBoundary(tx.client, params.orderId, { forUpdate: true });
        if (!boundary || boundary.subjectUserId !== tx.claims.sub) {
          return await recordReleaseFail('ORDER_NOT_FOUND', 'Không tìm thấy đơn chờ mua.');
        }
        if (boundary.blockingReason === 'PURCHASE_LOCKED') {
          return await recordReleaseFail(
            'PURCHASE_LOCKED',
            'Đơn đang xử lý thanh toán hoặc đã xác nhận mua, không thể hủy giữ chỗ.'
          );
        }
        if (boundary.currentRevision !== cmd.baseRevision) {
          return await recordReleaseFail(
            'ORDER_REVISION_CHANGED',
            'Phiên bản đơn đã thay đổi, vui lòng tải lại trước khi hủy.'
          );
        }
        if (boundary.holdId !== cmd.holdId) {
          return await recordReleaseFail('INVALID_INPUT', 'Mã holdId không khớp với đơn hiện tại.');
        }

        await tx.client.query('SAVEPOINT release_domain_step');

        const isAlreadyExpired = boundary.holdStatus === 'EXPIRED' || boundary.orderStatus === 'EXPIRED';
        const finalStatus: 'RELEASED' | 'EXPIRED' = isAlreadyExpired ? 'EXPIRED' : 'RELEASED';
        let releasedAt = boundary.dbNow;

        if (finalStatus === 'RELEASED') {
          const hUpd = await tx.client.query<{ released_at: Date }>(
            `UPDATE booking_seat_holds
             SET status = 'RELEASED', released_at = COALESCE(released_at, clock_timestamp())
             WHERE hold_id = $1 AND status IN ('ACTIVE', 'RELEASED')
             RETURNING COALESCE(released_at, clock_timestamp()) AS released_at`,
            [boundary.holdId]
          );
          if (hUpd.rows[0]?.released_at) {
            releasedAt = hUpd.rows[0].released_at;
          }
          await tx.client.query(
            `UPDATE booking_orders
             SET order_status = 'RELEASED', updated_at = clock_timestamp()
             WHERE order_id = $1 AND order_status = 'OPEN'`,
            [boundary.orderId]
          );
        } else {
          await tx.client.query(
            `UPDATE booking_seat_holds SET status = 'EXPIRED' WHERE hold_id = $1 AND status = 'ACTIVE'`,
            [boundary.holdId]
          );
          await tx.client.query(
            `UPDATE booking_orders SET order_status = 'EXPIRED', updated_at = clock_timestamp()
             WHERE order_id = $1 AND order_status = 'OPEN'`,
            [boundary.orderId]
          );
        }

        await releaseHoldAllocationsTx(tx.client, boundary.holdId);

        const relVouch = await tx.client.query<{ voucher_id: string }>(
          `UPDATE booking_order_voucher_reservations
           SET status = $2, updated_at = clock_timestamp()
           WHERE order_id = $1 AND status = 'RESERVED'
           RETURNING voucher_id`,
          [boundary.orderId, finalStatus]
        );
        for (const v of relVouch.rows) {
          await tx.client.query(
            `UPDATE booking_vouchers
             SET reserved_count = GREATEST(0, reserved_count - 1)
             WHERE voucher_id = $1`,
            [v.voucher_id]
          );
        }

        const showtimeMeta = await loadShowtimeById(tx.client, boundary.showtimeId);
        if (showtimeMeta) {
          await recordShowtimeOutboxEventTx(tx.client, {
            showtimeId: showtimeMeta.showtimeId,
            eventType: 'SHOWTIME_SNAPSHOT_INVALIDATED',
            layoutVersionHint: showtimeMeta.layoutVersion,
            pricingVersionHint: showtimeMeta.pricingVersion,
            comboMenuVersionHint: showtimeMeta.comboMenuVersion,
            reason: 'HOLD_RELEASED',
          });
        }

        await recordSensitiveMutationAuditTx(tx.client, {
          eventId: crypto.randomUUID(),
          serviceName: 'cinema-core',
          environment: params.guard.coreConfig.nodeEnv,
          subjectUserId: tx.claims.sub,
          isAuthenticated: true,
          entitlementScope: tx.claims.accountStatus,
          actionCode: 'CANCEL_OWNED_HOLD',
          targetRef: boundary.orderId,
          decisionOutcome: 'ALLOWED',
          reasonCode: finalStatus,
          requestRef: cmd.reason ?? 'USER_CANCELLED',
          operationId: cmd.operationId,
        });

        const response = ReleaseOrderResponseSchema.parse({
          operationId: cmd.operationId,
          orderId: boundary.orderId,
          holdId: boundary.holdId,
          holdStatus: finalStatus,
          orderStatus: finalStatus,
          releasedAt: releasedAt.toISOString(),
          serverTime: boundary.dbNow.toISOString(),
        });

        if (params.txFaultHooks?.beforeOutcomeWrite) {
          await params.txFaultHooks.beforeOutcomeWrite(tx.client);
        }

        const committed = await commitOperationOutcome(tx.client, {
          subjectUserId: tx.claims.sub,
          operationType: 'RELEASE_ORDER',
          operationId: cmd.operationId,
          fenceToken: claim.fenceToken,
          httpStatus: 200,
          orderId: boundary.orderId,
          holdId: boundary.holdId,
          orderRevision: boundary.currentRevision,
          outcomeJson: response,
        });
        if (!committed) {
          await tx.client.query('ROLLBACK TO SAVEPOINT release_domain_step');
          await tx.client.query('RELEASE SAVEPOINT release_domain_step');
          throw new BookingTransactionError({
            httpStatus: 503,
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'Lease or fence lost while committing order release; all mutations rolled back.',
          });
        }

        await tx.client.query('RELEASE SAVEPOINT release_domain_step');
        return { ok: true, httpStatus: 200, data: response };
      },
    });

    return res;
  } catch (err) {
    if (err instanceof BookingAuditPersistenceError) {
      return buildBookingErrorResult({
        code: 'AUDIT_SOURCE_UNAVAILABLE',
        message: 'Không thể lưu kiểm toán bắt buộc cho thao tác hủy giữ chỗ; giao dịch đã được hủy an toàn.',
        retryable: true,
      });
    }
    if (err instanceof BookingTransactionError) {
      if (
        err.code === 'INVALID_AUTH_CLAIM' ||
        err.code === 'SESSION_REVOKED' ||
        err.code === 'AUTH_VERIFICATION_DEGRADED'
      ) {
        await persistPreClaimDenialSafe(
          params.pool,
          {
            eventId: crypto.randomUUID(),
            serviceName: 'cinema-core',
            environment: params.guard.coreConfig.nodeEnv,
            subjectUserId: localJwt.claims.sub,
            isAuthenticated: true,
            entitlementScope: localJwt.claims.accountStatus,
            actionCode: 'CANCEL_OWNED_HOLD',
            targetRef: params.orderId,
            decisionOutcome: 'DENIED',
            reasonCode: err.code,
            requestRef: cmd.holdId,
            operationId: cmd.operationId,
          },
          params.onAuditGap
        );
      }
      return buildBookingErrorResult({
        code: err.code,
        message: err.message,
        retryable: err.httpStatus === 503,
        nextAction: err.ambiguousCommit ? 'POLL_OPERATION' : undefined,
        operationRef: err.ambiguousCommit
          ? {
              operationType: 'RELEASE_ORDER',
              operationId: cmd.operationId,
              href: `/api/v1/booking/operations/RELEASE_ORDER/${cmd.operationId}`,
            }
          : null,
      });
    }
    throw err;
  }
}

export async function readOrder(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  assertionJwt: string | null | undefined;
  orderId: string;
}): Promise<CoreBookingResult<OrderView>> {
  if (!params.assertionJwt) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: params.orderId,
      decisionOutcome: 'DENIED',
      reasonCode: 'AUTH_REQUIRED',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({ code: 'AUTH_REQUIRED', message: 'Cần đăng nhập để xem đơn đặt vé.' });
  }
  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: params.orderId,
      decisionOutcome: 'DENIED',
      reasonCode: 'INVALID_AUTH_CLAIM',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({ code: 'INVALID_AUTH_CLAIM', message: 'Assertion phiên không hợp lệ.' });
  }
  const decision = await params.guard.authorizeCoreRequest({
    assertionJwt: params.assertionJwt,
    action: 'READ_OWNED_RESOURCE',
    resourceOwnerUserId: localJwt.claims.sub,
  });
  if (!decision.allowed) {
    const mapped = mapGuardDenialToBookingError(decision.code);
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: localJwt.claims.sub,
      isAuthenticated: true,
      entitlementScope: localJwt.claims.accountStatus,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: params.orderId,
      decisionOutcome: 'DENIED',
      reasonCode: mapped.error.code,
      requestRef: null,
      operationId: null,
    });
    return mapped;
  }

  const order = await loadOrderViewFromDb(
    params.pool,
    `o.order_id = $1 AND o.subject_user_id = $2::uuid`,
    [params.orderId, localJwt.claims.sub]
  );
  if (!order) {
    return buildBookingErrorResult({ code: 'ORDER_NOT_FOUND', message: 'Không tìm thấy đơn đặt vé.' });
  }
  return { ok: true, httpStatus: 200, data: order };
}

export async function lookupActiveHold(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  assertionJwt: string | null | undefined;
}): Promise<CoreBookingResult<ActiveHoldLookupResponse>> {
  if (!params.assertionJwt) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: 'me:active-hold',
      decisionOutcome: 'DENIED',
      reasonCode: 'AUTH_REQUIRED',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({ code: 'AUTH_REQUIRED', message: 'Cần đăng nhập để kiểm tra lượt giữ ghế.' });
  }
  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: 'me:active-hold',
      decisionOutcome: 'DENIED',
      reasonCode: 'INVALID_AUTH_CLAIM',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({ code: 'INVALID_AUTH_CLAIM', message: 'Assertion phiên không hợp lệ.' });
  }
  const decision = await params.guard.authorizeCoreRequest({
    assertionJwt: params.assertionJwt,
    action: 'READ_OWNED_RESOURCE',
    resourceOwnerUserId: localJwt.claims.sub,
  });
  if (!decision.allowed) {
    const mapped = mapGuardDenialToBookingError(decision.code);
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: localJwt.claims.sub,
      isAuthenticated: true,
      entitlementScope: localJwt.claims.accountStatus,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: 'me:active-hold',
      decisionOutcome: 'DENIED',
      reasonCode: mapped.error.code,
      requestRef: null,
      operationId: null,
    });
    return mapped;
  }

  const order = await loadOrderViewFromDb(
    params.pool,
    `o.subject_user_id = $1::uuid AND h.status = 'ACTIVE' AND h.expires_at > clock_timestamp()`,
    [localJwt.claims.sub]
  );
  const nowRes = await params.pool.query<{ db_now: Date }>(`SELECT clock_timestamp() AS db_now`);
  const dbNow = nowRes.rows[0]!.db_now;

  return {
    ok: true,
    httpStatus: 200,
    data: ActiveHoldLookupResponseSchema.parse({
      hasActiveHold: order !== null,
      order,
      serverTime: dbNow.toISOString(),
    }),
  };
}

export async function lookupOperationForSubject(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  assertionJwt: string | null | undefined;
  operationType: BookingOperationType | string;
  operationId: string;
}): Promise<CoreBookingResult<OperationView>> {
  const parsedType = BookingOperationTypeSchema.safeParse(params.operationType);
  if (!parsedType.success) {
    return buildBookingErrorResult({ code: 'INVALID_INPUT', message: 'Loại thao tác không hợp lệ.' });
  }
  if (!UuidV7Schema.safeParse(params.operationId).success) {
    return buildBookingErrorResult({ code: 'INVALID_OPERATION_ID', message: 'Mã operationId không hợp lệ.' });
  }
  if (!params.assertionJwt) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `operation:${parsedType.data}`,
      decisionOutcome: 'DENIED',
      reasonCode: 'AUTH_REQUIRED',
      requestRef: null,
      operationId: params.operationId,
    });
    return buildBookingErrorResult({ code: 'AUTH_REQUIRED', message: 'Cần đăng nhập để tra cứu thao tác.' });
  }
  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `operation:${parsedType.data}`,
      decisionOutcome: 'DENIED',
      reasonCode: 'INVALID_AUTH_CLAIM',
      requestRef: null,
      operationId: params.operationId,
    });
    return buildBookingErrorResult({ code: 'INVALID_AUTH_CLAIM', message: 'Assertion phiên không hợp lệ.' });
  }
  const decision = await params.guard.authorizeCoreRequest({
    assertionJwt: params.assertionJwt,
    action: 'READ_OWNED_RESOURCE',
    resourceOwnerUserId: localJwt.claims.sub,
  });
  if (!decision.allowed) {
    const mapped = mapGuardDenialToBookingError(decision.code);
    await persistPreClaimDenialSafe(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: localJwt.claims.sub,
      isAuthenticated: true,
      entitlementScope: localJwt.claims.accountStatus,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `operation:${parsedType.data}`,
      decisionOutcome: 'DENIED',
      reasonCode: mapped.error.code,
      requestRef: null,
      operationId: params.operationId,
    });
    return mapped;
  }

  const op = await lookupOperation(params.pool, {
    subjectUserId: localJwt.claims.sub,
    operationType: parsedType.data,
    operationId: params.operationId,
  });
  if (!op) {
    return buildBookingErrorResult({
      code: 'OPERATION_NOT_FOUND',
      message: 'Không tìm thấy trạng thái thao tác yêu cầu.',
    });
  }

  let currentOrderRef = op.currentOrderRef;
  if (op.orderId) {
    const curOrder = await params.pool.query<{
      order_id: string;
      current_revision: number;
      purchase_generation: number;
    }>(
      `SELECT order_id, current_revision, purchase_generation
       FROM booking_orders
       WHERE order_id = $1 AND subject_user_id = $2::uuid`,
      [op.orderId, localJwt.claims.sub]
    );
    const cRow = curOrder.rows[0];
    if (cRow) {
      currentOrderRef = {
        orderId: cRow.order_id,
        revision: cRow.current_revision,
        purchaseGeneration: cRow.purchase_generation,
      };
    }
  }

  return {
    ok: true,
    httpStatus: 200,
    data: OperationViewSchema.parse({
      ...op,
      currentOrderRef,
    }),
  };
}
