import crypto from 'node:crypto';
import type pg from 'pg';
import {
  CreateQuoteRequestSchema,
  MAX_SEATS_PER_HOLD,
  QUOTE_MAX_TTL_SECONDS,
  QuoteViewSchema,
  type AdmissionPolicySnapshot,
  type ComboSelectionItem,
  type CreateQuoteRequest,
  type QuoteLineAllocation,
  type QuoteView,
} from '@platform/contracts';
import type { SessionFreshnessGuard } from '../auth/session-freshness.guard.ts';
import { recordPreClaimDenialAudit } from './audit.ts';
import { calculateLinesWithAutomaticDiscounts } from './discount-allocation.ts';
import {
  buildBookingErrorResult,
  mapGuardDenialToBookingError,
  type CoreBookingResult,
} from './errors.ts';
import { buildAdmissionAcknowledgmentText, loadLiveSeatAllocations } from './snapshot.ts';
import {
  loadLayoutSeatsAndPairs,
  loadPricingRulesAndCampaigns,
  loadShowtimeById,
} from './source-repository.ts';
import { buildPricedTicketUnits } from './ticket-pricing.ts';

export function buildCanonicalQuoteDigest(params: {
  kind: 'CREATE' | 'REVISE';
  showtimeId: string;
  orderId: string | null;
  holdId: string | null;
  baseRevision: number | null;
  pricingVersion: string;
  comboMenuVersion: string;
  admissionPolicy: AdmissionPolicySnapshot;
  seatIds: readonly string[];
  comboSelections: readonly ComboSelectionItem[];
  voucherRef: string | null;
  lines: readonly QuoteLineAllocation[];
  totalBaseVnd: string;
  totalAutoDiscountVnd: string;
  totalVoucherDiscountVnd: string;
  totalPayableVnd: string;
}): string {
  const canonicalPayload = {
    kind: params.kind,
    showtimeId: params.showtimeId,
    orderId: params.orderId,
    holdId: params.holdId,
    baseRevision: params.baseRevision,
    pricingVersion: params.pricingVersion,
    comboMenuVersion: params.comboMenuVersion,
    admissionPolicy: params.admissionPolicy,
    seatIds: [...params.seatIds].sort((a, b) => a.localeCompare(b)),
    comboSelections: [...params.comboSelections].sort((a, b) => a.comboId.localeCompare(b.comboId)),
    voucherRef: params.voucherRef,
    lines: params.lines,
    totalBaseVnd: params.totalBaseVnd,
    totalAutoDiscountVnd: params.totalAutoDiscountVnd,
    totalVoucherDiscountVnd: params.totalVoucherDiscountVnd,
    totalPayableVnd: params.totalPayableVnd,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex');
}

export async function createQuoteForShowtime(params: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  assertionJwt: string | null | undefined;
  showtimeId: string;
  request: CreateQuoteRequest | Record<string, unknown>;
}): Promise<CoreBookingResult<QuoteView>> {
  if (!params.assertionJwt || params.assertionJwt.trim().length === 0) {
    await recordPreClaimDenialAudit(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `showtime:${params.showtimeId}`,
      decisionOutcome: 'DENIED',
      reasonCode: 'AUTH_REQUIRED',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({
      code: 'AUTH_REQUIRED',
      message: 'Cần đăng nhập để tạo báo giá giữ vé.',
    });
  }

  const localJwt = params.guard.verifyAssertionJwt(params.assertionJwt);
  if (!localJwt.valid) {
    await recordPreClaimDenialAudit(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: null,
      isAuthenticated: false,
      entitlementScope: null,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `showtime:${params.showtimeId}`,
      decisionOutcome: 'DENIED',
      reasonCode: 'INVALID_AUTH_CLAIM',
      requestRef: null,
      operationId: null,
    });
    return buildBookingErrorResult({
      code: 'INVALID_AUTH_CLAIM',
      message: 'Assertion phiên không hợp lệ hoặc đã hết hạn.',
    });
  }

  const authRes = await params.guard.authorizeCoreRequest({
    assertionJwt: params.assertionJwt,
    action: 'READ_OWNED_RESOURCE',
    resourceOwnerUserId: localJwt.claims.sub,
  });
  if (!authRes.allowed) {
    const mapped = mapGuardDenialToBookingError(authRes.code);
    await recordPreClaimDenialAudit(params.pool, {
      eventId: crypto.randomUUID(),
      serviceName: 'cinema-core',
      environment: params.guard.coreConfig.nodeEnv,
      subjectUserId: localJwt.claims.sub,
      isAuthenticated: true,
      entitlementScope: localJwt.claims.accountStatus,
      actionCode: 'READ_OWNED_RESOURCE',
      targetRef: `showtime:${params.showtimeId}`,
      decisionOutcome: 'DENIED',
      reasonCode: mapped.error.code,
      requestRef: null,
      operationId: null,
    });
    return mapped;
  }

  // Domain-specific count validation before Zod schema cap so >6 seats returns SEAT_SELECTION_LIMIT_EXCEEDED
  const rawReq = params.request as { seatIds?: unknown; combos?: unknown; voucherCode?: unknown };
  if (Array.isArray(rawReq?.seatIds) && rawReq.seatIds.length > MAX_SEATS_PER_HOLD) {
    return buildBookingErrorResult({
      code: 'SEAT_SELECTION_LIMIT_EXCEEDED',
      message: `Chỉ được chọn tối đa ${MAX_SEATS_PER_HOLD} vị trí ghế trong một lần đặt.`,
    });
  }

  const parsed = CreateQuoteRequestSchema.safeParse(params.request);
  if (!parsed.success) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Dữ liệu yêu cầu báo giá không hợp lệ.',
    });
  }

  const combos = parsed.data.combos ?? [];
  if (combos.length > 0 || parsed.data.voucherCode) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Đợt US1 chỉ hỗ trợ báo giá vé (chưa mở combo hoặc voucher).',
    });
  }

  const showtime = await loadShowtimeById(params.pool, params.showtimeId);
  if (!showtime) {
    return buildBookingErrorResult({
      code: 'SHOWTIME_NOT_FOUND',
      message: 'Không tìm thấy suất chiếu yêu cầu.',
    });
  }

  if (
    showtime.saleStatus !== 'ACTIVE' ||
    showtime.dbNow.getTime() >= showtime.saleCutoffAtUtc.getTime()
  ) {
    return buildBookingErrorResult({
      code: 'SHOWTIME_NOT_BOOKABLE',
      message: 'Suất chiếu đã dừng bán hoặc đã qua mốc đóng bán trước giờ chiếu.',
      serverTime: showtime.dbNow,
    });
  }

  const [{ seats: layoutSeats, pairs }, { ticketPricesBySeatType, activeCampaigns }, allocBySeat] =
    await Promise.all([
      loadLayoutSeatsAndPairs(params.pool, showtime.layoutId),
      loadPricingRulesAndCampaigns(params.pool, showtime.showtimeId, showtime.pricingVersion),
      loadLiveSeatAllocations(params.pool, showtime.showtimeId),
    ]);

  const ticketBuild = buildPricedTicketUnits({
    requestedSeatIds: parsed.data.seatIds,
    layoutSeats,
    sweetboxPairs: pairs,
    ticketPricesBySeatType,
    liveAllocationsBySeat: allocBySeat,
    dbNow: showtime.dbNow,
  });
  if (!ticketBuild.ok) {
    return ticketBuild;
  }

  const pricing = calculateLinesWithAutomaticDiscounts({
    items: ticketBuild.units.map((u) => ({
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

  const admissionPolicy: AdmissionPolicySnapshot = {
    version: showtime.admissionPolicyVersion,
    ageRating: showtime.admissionAgeRating,
    childCurfewNotice: showtime.admissionChildCurfewNotice,
    idRequirementNotice: showtime.admissionIdRequirementNotice,
    acknowledgmentRequiredText: buildAdmissionAcknowledgmentText({
      ageRating: showtime.admissionAgeRating,
      childCurfewNotice: showtime.admissionChildCurfewNotice,
      idRequirementNotice: showtime.admissionIdRequirementNotice,
    }),
  };

  const totalBaseVnd = pricing.totalBaseVnd.toString();
  const totalAutoDiscountVnd = pricing.totalAutoDiscountVnd.toString();
  const totalVoucherDiscountVnd = pricing.totalVoucherDiscountVnd.toString();
  const totalPayableVnd = pricing.totalPayableVnd.toString();

  const canonicalDigest = buildCanonicalQuoteDigest({
    kind: 'CREATE',
    showtimeId: showtime.showtimeId,
    orderId: null,
    holdId: null,
    baseRevision: null,
    pricingVersion: showtime.pricingVersion,
    comboMenuVersion: showtime.comboMenuVersion,
    admissionPolicy,
    seatIds: ticketBuild.canonicalSeatIds,
    comboSelections: [],
    voucherRef: null,
    lines: pricing.lines,
    totalBaseVnd,
    totalAutoDiscountVnd,
    totalVoucherDiscountVnd,
    totalPayableVnd,
  });

  const quoteId = `q_${crypto.randomUUID()}`;
  const insertRes = await params.pool.query<{ expires_at: Date; created_at: Date }>(
    `INSERT INTO booking_quotes (
       quote_id, quote_version, kind, subject_user_id, showtime_id,
       order_id, hold_id, base_revision,
       seat_ids_json, combo_selections_json, voucher_code_hash, voucher_id,
       canonical_digest, pricing_version, combo_menu_version,
       admission_policy_version, admission_policy_snapshot_json,
       lines_json, better_without_voucher_json,
       total_base_vnd, total_auto_discount_vnd, total_voucher_discount_vnd, total_payable_vnd,
       status, expires_at
     ) VALUES (
       $1, 1, 'CREATE', $2::uuid, $3,
       NULL, NULL, NULL,
       $4::jsonb, '[]'::jsonb, NULL, NULL,
       $5, $6, $7,
       $8, $9::jsonb,
       $10::jsonb, NULL,
       $11::bigint, $12::bigint, $13::bigint, $14::bigint,
       'ACTIVE', LEAST(clock_timestamp() + ($15::integer * interval '1 second'), $16::timestamptz)
     )
     RETURNING expires_at, created_at`,
    [
      quoteId,
      localJwt.claims.sub,
      showtime.showtimeId,
      JSON.stringify(ticketBuild.canonicalSeatIds),
      canonicalDigest,
      showtime.pricingVersion,
      showtime.comboMenuVersion,
      admissionPolicy.version,
      JSON.stringify(admissionPolicy),
      JSON.stringify(pricing.lines),
      totalBaseVnd,
      totalAutoDiscountVnd,
      totalVoucherDiscountVnd,
      totalPayableVnd,
      QUOTE_MAX_TTL_SECONDS,
      showtime.saleCutoffAtUtc,
    ]
  );

  const inserted = insertRes.rows[0]!;
  if (inserted.expires_at.getTime() <= inserted.created_at.getTime()) {
    await params.pool.query(
      `UPDATE booking_quotes SET status = 'EXPIRED' WHERE quote_id = $1 AND status = 'ACTIVE'`,
      [quoteId]
    );
    return buildBookingErrorResult({
      code: 'SHOWTIME_NOT_BOOKABLE',
      message: 'Suất chiếu đã dừng bán hoặc đã qua mốc đóng bán trước giờ chiếu.',
      serverTime: inserted.created_at,
    });
  }
  const view = QuoteViewSchema.parse({
    quoteId,
    quoteVersion: 1,
    kind: 'CREATE',
    showtimeId: showtime.showtimeId,
    orderId: null,
    holdId: null,
    baseRevision: null,
    canonicalDigest,
    seatIds: ticketBuild.canonicalSeatIds,
    comboSelections: [],
    appliedVoucherRef: null,
    voucherStatus: 'NONE',
    voucherNotice: null,
    admissionPolicy,
    totalBaseVnd,
    totalAutoDiscountVnd,
    totalVoucherDiscountVnd,
    totalPayableVnd,
    lines: pricing.lines,
    betterWithoutVoucherAlternative: null,
    status: 'ACTIVE',
    expiresAt: inserted.expires_at.toISOString(),
    serverTime: inserted.created_at.toISOString(),
    requiresExplicitConfirmation: true,
  });

  return { ok: true, httpStatus: 200, data: view };
}
