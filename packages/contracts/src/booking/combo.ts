/**
 * B-03 Add Order Combos — Zod 4 Contract Slice (ADR-0014 JSON Schema Draft-07 safe).
 *
 * Designed to compose cleanly into B-01 parent booking contracts (`packages/contracts/src/booking/index.ts`)
 * upon T002 integration sign-off. Uses pure structural Zod 4 schemas (no `.transform()`, `.refine()`, or `.trim()`).
 */

import { z } from 'zod';

// ============================================================================
// 1. Storage-Bounded Constants & Canonical Primitives
// ============================================================================

/** PostgreSQL int4 upper bound; explicitly avoids arbitrary demo caps on quantity. */
export const COMBO_INT4_MAX = 2_147_483_647 as const;
/** PostgreSQL int8 signed bigint upper bound for unsigned VND overflow checks. */
export const COMBO_INT8_MAX_BIGINT = 9_223_372_036_854_775_807n;
export const COMBO_MAX_SEATS_PER_HOLD = 6 as const;

export const COMBO_VND_AMOUNT_REGEX = /^(?:0|[1-9]\d*)$/;
export const COMBO_UUID_V7_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
export const COMBO_CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const COMBO_IANA_TIMEZONE_REGEX = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/;

/** Unsigned integer VND amount serialized as string on wire (no fractions, sign, or exponent). */
export const ComboVndAmountStringSchema = z
  .string({ error: 'Số tiền VND phải là chuỗi số nguyên không dấu.' })
  .regex(COMBO_VND_AMOUNT_REGEX, {
    error: 'Số tiền VND chỉ chấp nhận chuỗi số nguyên không dấu (vd: "0", "100000").',
  });
export type ComboVndAmountString = z.infer<typeof ComboVndAmountStringSchema>;

/** Strict UTC RFC 3339 timestamp ending in Z (no local time or numeric timezone offset). */
export const ComboUtcTimestampSchema = z.iso.datetime({
  error: 'Thời điểm phải tuân thủ chuẩn UTC RFC 3339 kết thúc bằng Z.',
});
export type ComboUtcTimestamp = z.infer<typeof ComboUtcTimestampSchema>;

/** RFC 9562 UUIDv7 used for operationId and confirmationId binding. */
export const ComboUuidV7Schema = z
  .string({ error: 'Định danh phải là UUIDv7 hợp lệ.' })
  .regex(COMBO_UUID_V7_REGEX, { error: 'Định danh phải tuân thủ định dạng UUIDv7.' });
export type ComboUuidV7 = z.infer<typeof ComboUuidV7Schema>;

/** Canonical non-empty string identifier. */
export const ComboIdSchema = z
  .string({ error: 'Mã định danh không được để trống.' })
  .min(1)
  .max(128);
export type ComboId = z.infer<typeof ComboIdSchema>;

// ============================================================================
// 2. Authoritative Snapshot, Components & Pickup Shift Contracts
// ============================================================================

/** Distinguishes available offers, confirmed empty state, and unverified source state. */
export const ComboAvailabilityStatusSchema = z.enum(['AVAILABLE', 'EMPTY', 'UNVERIFIED']);
export type ComboAvailabilityStatus = z.infer<typeof ComboAvailabilityStatusSchema>;

/** Structured combo item component sourced from Cinema Core M-08 catalog. */
export const ComboComponentSchema = z.strictObject({
  name: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(COMBO_INT4_MAX),
  unit: z.string().min(1).max(32),
});
export type ComboComponent = z.infer<typeof ComboComponentSchema>;

/** Published cinema service shift in UTC + IANA timezone; preserves next-day overnight closesAtUtc. */
export const ComboServiceShiftSchema = z.strictObject({
  shiftId: ComboIdSchema,
  businessDate: z.string().regex(COMBO_CALENDAR_DATE_REGEX),
  timezone: z.string().min(1).max(64),
  opensAtUtc: ComboUtcTimestampSchema,
  closesAtUtc: ComboUtcTimestampSchema,
});
export type ComboServiceShift = z.infer<typeof ComboServiceShiftSchema>;

/** Validated combo offer exposed in Core snapshot when chain & cinema & shift conditions pass. */
export const ComboOfferSchema = z.strictObject({
  comboId: ComboIdSchema,
  name: z.string().min(1).max(160),
  components: z.array(ComboComponentSchema).min(1),
  unitDisplayPriceVnd: ComboVndAmountStringSchema,
  fulfillmentMethod: z.string().min(1).max(120),
  pickupWindow: ComboServiceShiftSchema,
  version: ComboIdSchema,
});
export type ComboOffer = z.infer<typeof ComboOfferSchema>;

/** B-03 addition to parent B-01 BookingSnapshot distinguishing EMPTY vs UNVERIFIED safely. */
export const ComboSnapshotSectionSchema = z.strictObject({
  comboAvailability: ComboAvailabilityStatusSchema,
  comboMenuVersion: ComboIdSchema.nullable(),
  comboOffers: z.array(ComboOfferSchema),
});
export type ComboSnapshotSection = z.infer<typeof ComboSnapshotSectionSchema>;

// ============================================================================
// 3. Selection Intent & Discount/Line Views (Quote & Unpurchased Pending Order)
// ============================================================================

/** Customer intent item only; rejects client-supplied price, components, cinema, or shift overrides. */
export const ComboSelectionItemSchema = z.strictObject({
  comboId: ComboIdSchema,
  quantity: z.number().int().min(1).max(COMBO_INT4_MAX),
});
export type ComboSelectionItem = z.infer<typeof ComboSelectionItemSchema>;

/** Per-source discount allocation line derived from B-01/B-04 shared allocator. */
export const ComboDiscountBreakdownItemSchema = z.strictObject({
  sourceKind: z.enum(['AUTO_CAMPAIGN', 'VOUCHER']),
  sourceId: ComboIdSchema,
  amountVnd: ComboVndAmountStringSchema,
});
export type ComboDiscountBreakdownItem = z.infer<typeof ComboDiscountBreakdownItemSchema>;

/** Priced combo line inside Core QuoteView (contains auto-discount & voucher allocation breakdown). */
export const ComboQuoteLineAllocationSchema = z.strictObject({
  lineId: ComboIdSchema,
  lineKind: z.literal('COMBO'),
  comboId: ComboIdSchema,
  comboVersion: ComboIdSchema,
  name: z.string().min(1).max(160),
  components: z.array(ComboComponentSchema).min(1),
  quantity: z.number().int().min(1).max(COMBO_INT4_MAX),
  unitPriceVnd: ComboVndAmountStringSchema,
  pickupWindow: ComboServiceShiftSchema,
  fulfillmentMethod: z.string().min(1).max(120),
  baseAmountVnd: ComboVndAmountStringSchema,
  autoDiscountVnd: ComboVndAmountStringSchema,
  autoDiscountCampaignId: ComboIdSchema.nullable(),
  voucherDiscountVnd: ComboVndAmountStringSchema,
  discountBreakdown: z.array(ComboDiscountBreakdownItemSchema),
  payableAmountVnd: ComboVndAmountStringSchema,
});
export type ComboQuoteLineAllocation = z.infer<typeof ComboQuoteLineAllocationSchema>;

/**
 * Unpurchased pending order combo line view.
 * Intentionally carries `payableAmountVnd` only; omits paid amounts and pickup entitlement fields.
 */
export const ComboPendingOrderLineSchema = z.strictObject({
  lineId: ComboIdSchema,
  lineKind: z.literal('COMBO'),
  comboId: ComboIdSchema,
  comboVersion: ComboIdSchema,
  name: z.string().min(1).max(160),
  components: z.array(ComboComponentSchema).min(1),
  quantity: z.number().int().min(1).max(COMBO_INT4_MAX),
  unitPriceVnd: ComboVndAmountStringSchema,
  pickupWindow: ComboServiceShiftSchema,
  fulfillmentMethod: z.string().min(1).max(120),
  baseAmountVnd: ComboVndAmountStringSchema,
  discountBreakdown: z.array(ComboDiscountBreakdownItemSchema),
  payableAmountVnd: ComboVndAmountStringSchema,
});
export type ComboPendingOrderLine = z.infer<typeof ComboPendingOrderLineSchema>;

/** B-03 quote projection aligning with B-01 QuoteView CREATE/REVISE semantics. */
export const ComboQuoteViewSchema = z.strictObject({
  quoteId: ComboIdSchema,
  quoteVersion: z.number().int().min(1),
  kind: z.enum(['CREATE', 'REVISE']),
  showtimeId: ComboIdSchema,
  cinemaId: ComboIdSchema,
  orderId: ComboIdSchema.nullable(),
  holdId: ComboIdSchema.nullable(),
  baseRevision: z.number().int().min(1).nullable(),
  canonicalDigest: z.string().min(1).max(128),
  seatIds: z.array(ComboIdSchema).min(1).max(COMBO_MAX_SEATS_PER_HOLD),
  comboSelections: z.array(ComboSelectionItemSchema),
  comboLines: z.array(ComboQuoteLineAllocationSchema),
  pickupWindow: ComboServiceShiftSchema.nullable(),
  totalBaseVnd: ComboVndAmountStringSchema,
  totalAutoDiscountVnd: ComboVndAmountStringSchema,
  totalVoucherDiscountVnd: ComboVndAmountStringSchema,
  totalPayableVnd: ComboVndAmountStringSchema,
  status: z.enum(['ACTIVE', 'CONSUMED', 'EXPIRED']),
  expiresAt: ComboUtcTimestampSchema,
  serverTime: ComboUtcTimestampSchema,
  requiresExplicitConfirmation: z.literal(true),
});
export type ComboQuoteView = z.infer<typeof ComboQuoteViewSchema>;

/** B-03 unpurchased pending order projection (omits paid/pickup entitlement fields). */
export const ComboPendingOrderViewSchema = z.strictObject({
  orderId: ComboIdSchema,
  showtimeId: ComboIdSchema,
  cinemaId: ComboIdSchema,
  currentRevision: z.number().int().min(1),
  purchaseGeneration: z.number().int().min(1),
  orderStatus: z.enum(['OPEN', 'PURCHASE_IN_PROGRESS', 'CONFIRMED', 'RELEASED', 'EXPIRED']),
  holdId: ComboIdSchema,
  holdStatus: z.enum(['ACTIVE', 'RELEASED', 'CONVERTED', 'EXPIRED']),
  holdExpiresAt: ComboUtcTimestampSchema,
  serverTime: ComboUtcTimestampSchema,
  totalBaseVnd: ComboVndAmountStringSchema,
  totalDiscountVnd: ComboVndAmountStringSchema,
  totalPayableVnd: ComboVndAmountStringSchema,
  branch: z.enum(['POSITIVE', 'ZERO']),
  pickupWindow: ComboServiceShiftSchema.nullable(),
  comboLines: z.array(ComboPendingOrderLineSchema),
  revisionCreatedAt: ComboUtcTimestampSchema,
});
export type ComboPendingOrderView = z.infer<typeof ComboPendingOrderViewSchema>;

// ============================================================================
// 4. Command Inputs (Quote CREATE/REVISE & Confirmation Envelopes)
// ============================================================================

export const ComboCreateQuoteInputSchema = z.strictObject({
  seatIds: z.array(ComboIdSchema).min(1).max(COMBO_MAX_SEATS_PER_HOLD),
  combos: z.array(ComboSelectionItemSchema),
  voucherCode: z.string().min(1).max(64).optional(),
});
export type ComboCreateQuoteInput = z.infer<typeof ComboCreateQuoteInputSchema>;

export const ComboReviseQuoteInputSchema = z.strictObject({
  baseRevision: z.number().int().min(1),
  combos: z.array(ComboSelectionItemSchema),
  voucherAction: z.enum(['KEEP', 'APPLY', 'REMOVE']),
  voucherCode: z.string().min(1).max(64).optional(),
});
export type ComboReviseQuoteInput = z.infer<typeof ComboReviseQuoteInputSchema>;

export const ComboAdmissionGroupAckSchema = z.strictObject({
  policyVersion: z.number().int().min(1),
  acknowledgedGroupEligibility: z.literal(true),
});
export type ComboAdmissionGroupAck = z.infer<typeof ComboAdmissionGroupAckSchema>;

export const ComboCreateOrderCommandSchema = z.strictObject({
  operationId: ComboUuidV7Schema,
  confirmationId: ComboUuidV7Schema,
  quoteId: ComboIdSchema,
  quoteVersion: z.number().int().min(1),
  admissionAck: ComboAdmissionGroupAckSchema,
});
export type ComboCreateOrderCommand = z.infer<typeof ComboCreateOrderCommandSchema>;

export const ComboReviseOrderCommandSchema = z.strictObject({
  operationId: ComboUuidV7Schema,
  confirmationId: ComboUuidV7Schema,
  baseRevision: z.number().int().min(1),
  quoteId: ComboIdSchema,
  quoteVersion: z.number().int().min(1),
});
export type ComboReviseOrderCommand = z.infer<typeof ComboReviseOrderCommandSchema>;

export const ComboStartPurchaseCommandSchema = z.strictObject({
  operationId: ComboUuidV7Schema,
  confirmationId: ComboUuidV7Schema,
  orderId: ComboIdSchema,
  expectedRevision: z.number().int().min(1),
  expectedPurchaseGeneration: z.number().int().min(1),
});
export type ComboStartPurchaseCommand = z.infer<typeof ComboStartPurchaseCommandSchema>;

// ============================================================================
// 5. Method B Line-Level Change Reasons & Typed Error Envelope
// ============================================================================

export const ComboLineChangeReasonCodeSchema = z.enum([
  'WRONG_CINEMA',
  'CATALOG_INACTIVE',
  'CINEMA_UNAVAILABLE',
  'COMPONENTS_CHANGED',
  'PICKUP_WINDOW_CHANGED',
  'PICKUP_WINDOW_UNAVAILABLE',
  'PRICE_CHANGED',
  'COMBO_UNVERIFIED',
]);
export type ComboLineChangeReasonCode = z.infer<typeof ComboLineChangeReasonCodeSchema>;

export const ComboParentErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'SHOWTIME_NOT_BOOKABLE',
  'HOLD_EXPIRED',
  'QUOTE_STALE',
  'QUOTE_CONSUMED',
  'QUOTE_EXPIRED',
  'ORDER_REVISION_CHANGED',
  'COMBO_UNAVAILABLE',
  'COMBO_REVIEW_REQUIRED',
  'VOUCHER_UNAVAILABLE',
  'PURCHASE_LOCKED',
  'CONFIRMATION_ALREADY_BOUND',
  'OPERATION_MISMATCH',
  'BOOKING_TEMPORARILY_UNAVAILABLE',
  'AUTH_REQUIRED',
  'SESSION_REVOKED',
  'RESOURCE_FORBIDDEN',
]);
export type ComboParentErrorCode = z.infer<typeof ComboParentErrorCodeSchema>;

export const ComboLineChangeDetailSchema = z.strictObject({
  comboId: ComboIdSchema,
  reasonCodes: z.array(ComboLineChangeReasonCodeSchema).min(1),
  currentName: z.string().min(1).max(160).nullable(),
  currentUnitPriceVnd: ComboVndAmountStringSchema.nullable(),
  currentPickupWindow: ComboServiceShiftSchema.nullable(),
});
export type ComboLineChangeDetail = z.infer<typeof ComboLineChangeDetailSchema>;

export const ComboErrorDetailSchema = z.strictObject({
  orderRef: z
    .strictObject({
      orderId: ComboIdSchema,
      revision: z.number().int().min(1),
      purchaseGeneration: z.number().int().min(1),
    })
    .nullable(),
  lineChanges: z.array(ComboLineChangeDetailSchema),
  requiresSnapshotRefresh: z.boolean(),
  recoverableViaDropCombo: z.boolean(),
});
export type ComboErrorDetail = z.infer<typeof ComboErrorDetailSchema>;

export const ComboApiErrorSchema = z.strictObject({
  code: ComboParentErrorCodeSchema,
  message: z.string().min(1).max(500),
  httpStatus: z.union([
    z.literal(400),
    z.literal(401),
    z.literal(403),
    z.literal(404),
    z.literal(409),
    z.literal(410),
    z.literal(503),
  ]),
  retryable: z.boolean(),
  nextAction: z.string().min(1).max(64),
  comboDetail: ComboErrorDetailSchema.nullable(),
  serverTime: ComboUtcTimestampSchema,
});
export type ComboApiError = z.infer<typeof ComboApiErrorSchema>;

// ============================================================================
// 6. Post-Purchase Immutable Handover View (B-06 -> O-04 / O-07)
// ============================================================================

export const ComboPurchasedLineSchema = z.strictObject({
  lineId: ComboIdSchema,
  comboId: ComboIdSchema,
  name: z.string().min(1).max(160),
  components: z.array(ComboComponentSchema).min(1),
  quantity: z.number().int().min(1).max(COMBO_INT4_MAX),
  unitPriceVnd: ComboVndAmountStringSchema,
  baseAmountVnd: ComboVndAmountStringSchema,
  discountBreakdown: z.array(ComboDiscountBreakdownItemSchema),
  paidAmountVnd: ComboVndAmountStringSchema,
  fulfillmentMethod: z.string().min(1).max(120),
});
export type ComboPurchasedLine = z.infer<typeof ComboPurchasedLineSchema>;

/** Immutable paid-revision combo handover contract consumed by O-04 pickup and O-07 incident flows. */
export const ComboPurchasedHandoverViewSchema = z.strictObject({
  orderId: ComboIdSchema,
  paidRevision: z.number().int().min(1),
  purchaseGeneration: z.number().int().min(1),
  branch: z.enum(['POSITIVE', 'ZERO']),
  confirmationStatus: z.literal('CONFIRMED'),
  cinemaId: ComboIdSchema,
  showtimeId: ComboIdSchema,
  pickupWindow: ComboServiceShiftSchema,
  fulfillmentScope: z.literal('WHOLE_ORDER_SINGLE_CLAIM'),
  claimStatus: z.enum(['READY_FOR_PICKUP', 'CLAIMED']),
  claimedAtUtc: ComboUtcTimestampSchema.nullable(),
  totalComboPaidVnd: ComboVndAmountStringSchema,
  lines: z.array(ComboPurchasedLineSchema).min(1),
  confirmedAtUtc: ComboUtcTimestampSchema,
});
export type ComboPurchasedHandoverView = z.infer<typeof ComboPurchasedHandoverViewSchema>;

/** Read-only / proposal projection subset exported for Buaa Agent via ADR-0014 Draft-07. */
export const BookingReadComboSchemasForAgent = {
  ComboSnapshotSection: ComboSnapshotSectionSchema,
  ComboQuoteView: ComboQuoteViewSchema,
  ComboPendingOrderView: ComboPendingOrderViewSchema,
  ComboApiError: ComboApiErrorSchema,
  ComboPurchasedHandoverView: ComboPurchasedHandoverViewSchema,
} as const;

// ============================================================================
// 7. Pure Runtime App Validators & ADR-0014 JSON Schema Helper
// ============================================================================

export type ComboValidationResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'DUPLICATE_COMBO_ID'
        | 'INVALID_COMBO_ID'
        | 'INVALID_SNAPSHOT_CONSISTENCY'
        | 'INVALID_SHIFT_WINDOW'
        | 'INVALID_TIMEZONE'
        | 'VND_OVERFLOW';
      message: string;
    };

/** Checks IANA timezone validity and strictly increasing UTC bounds for a published pickup shift. */
export function validateServiceShiftOrdering(shift: ComboServiceShift): ComboValidationResult {
  if (!COMBO_IANA_TIMEZONE_REGEX.test(shift.timezone)) {
    return {
      ok: false,
      code: 'INVALID_TIMEZONE',
      message: `Múi giờ "${shift.timezone}" không đúng định dạng IANA.`,
    };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: shift.timezone }).format(new Date(0));
  } catch {
    return {
      ok: false,
      code: 'INVALID_TIMEZONE',
      message: `Múi giờ "${shift.timezone}" không được nhận diện.`,
    };
  }

  const openMs = Date.parse(shift.opensAtUtc);
  const closeMs = Date.parse(shift.closesAtUtc);
  if (!Number.isFinite(openMs) || !Number.isFinite(closeMs) || closeMs <= openMs) {
    return {
      ok: false,
      code: 'INVALID_SHIFT_WINDOW',
      message: `Ca phục vụ ${shift.shiftId} phải có closesAtUtc lớn hơn opensAtUtc.`,
    };
  }
  return { ok: true };
}

/** Validates consistency between `comboAvailability`, `comboMenuVersion`, and `comboOffers`. */
export function validateComboSnapshotSection(
  section: ComboSnapshotSection
): ComboValidationResult {
  if (section.comboAvailability === 'AVAILABLE') {
    if (section.comboOffers.length === 0 || section.comboMenuVersion === null) {
      return {
        ok: false,
        code: 'INVALID_SNAPSHOT_CONSISTENCY',
        message: 'Trạng thái AVAILABLE phải kèm ít nhất một comboOffers và comboMenuVersion.',
      };
    }
  } else if (section.comboOffers.length > 0) {
    return {
      ok: false,
      code: 'INVALID_SNAPSHOT_CONSISTENCY',
      message: `Trạng thái ${section.comboAvailability} không được trả danh sách comboOffers.`,
    };
  }

  for (const offer of section.comboOffers) {
    const shiftCheck = validateServiceShiftOrdering(offer.pickupWindow);
    if (!shiftCheck.ok) {
      return shiftCheck;
    }
  }
  return { ok: true };
}

/** Rejects blank or duplicate combo IDs in customer selection intent. */
export function validateComboSelectionIntent(
  items: readonly ComboSelectionItem[]
): ComboValidationResult {
  const seen = new Set<string>();
  for (const item of items) {
    if (item.comboId.trim().length === 0 || item.comboId !== item.comboId.trim()) {
      return {
        ok: false,
        code: 'INVALID_COMBO_ID',
        message: 'Mã combo không được để trống hoặc có khoảng trắng thừa.',
      };
    }
    if (seen.has(item.comboId)) {
      return {
        ok: false,
        code: 'DUPLICATE_COMBO_ID',
        message: `Mã combo "${item.comboId}" bị trùng lặp trong cùng lựa chọn.`,
      };
    }
    seen.add(item.comboId);
  }
  return { ok: true };
}

/** Ensures arbitrary integer VND addition stays within signed PostgreSQL int8 storage bounds. */
export function validateVndAdditionNoOverflow(
  amounts: readonly ComboVndAmountString[]
): ComboValidationResult {
  let sum = 0n;
  for (const raw of amounts) {
    if (!COMBO_VND_AMOUNT_REGEX.test(raw)) {
      return {
        ok: false,
        code: 'VND_OVERFLOW',
        message: `Giá trị tiền không hợp lệ: "${raw}".`,
      };
    }
    sum += BigInt(raw);
    if (sum > COMBO_INT8_MAX_BIGINT) {
      return {
        ok: false,
        code: 'VND_OVERFLOW',
        message: 'Tổng tiền VND vượt quá miền biểu diễn bigint.',
      };
    }
  }
  return { ok: true };
}

/** Redacts current offer price/window fields unless Core verified source and caller is authorized to read offers. */
export function sanitizeComboLineChangeDetail(
  detail: ComboLineChangeDetail,
  access: { readonly callerCanReadOffer: boolean; readonly coreVerifiedCurrentSource: boolean }
): ComboLineChangeDetail {
  if (!access.callerCanReadOffer || !access.coreVerifiedCurrentSource) {
    return {
      comboId: detail.comboId,
      reasonCodes: detail.reasonCodes,
      currentName: access.callerCanReadOffer ? detail.currentName : null,
      currentUnitPriceVnd: null,
      currentPickupWindow: null,
    };
  }
  return detail;
}

/** Exports Draft-07 JSON Schema objects for Agent read/proposal contracts per ADR-0014. */
export function exportComboReadJsonSchemas(): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, schema] of Object.entries(BookingReadComboSchemasForAgent)) {
    result[name] = z.toJSONSchema(schema, {
      target: 'draft-07',
      io: 'input',
    }) as Record<string, unknown>;
  }
  return result;
}
