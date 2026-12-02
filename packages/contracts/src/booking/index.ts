/**
 * B-01 Booking Order Contract Definitions (Zod 4 + ADR-0014 JSON Schema Draft-07 safe)
 *
 * Pure structural wire schemas without `.transform()`, `.refine()`, or `.trim()` so
 * `z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })` cleanly emits schemas
 * for Buaa Python Agent (T047) while sharing exact validation rules across Core, Web, and Mobile.
 */

import { z } from 'zod';

// ============================================================================
// 1. Canonical Primitives (VND unsigned integer strings, UTC RFC 3339, UUIDv7)
// ============================================================================

export const HOLD_TTL_SECONDS = 300 as const;
export const QUOTE_MAX_TTL_SECONDS = 600 as const;
export const SHOWTIME_SALE_CUTOFF_SECONDS = 300 as const;
export const MAX_SEATS_PER_HOLD = 6 as const;
export const OPERATION_FUTURE_CLOCK_SKEW_SECONDS = 60 as const;
export const OPERATION_ADMISSION_WINDOW_HOURS = 24 as const;
export const OPERATION_LEASE_SECONDS = 30 as const;

export const VND_AMOUNT_STRING_REGEX = /^(?:0|[1-9]\d*)$/;
export const UUID_V7_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
export const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Unsigned integer VND amount serialized as string on wire (no fractions, sign, or exponent). */
export const VndAmountStringSchema = z
  .string({ error: 'Số tiền VND phải là chuỗi số nguyên không dấu.' })
  .regex(VND_AMOUNT_STRING_REGEX, {
    error: 'Số tiền VND chỉ chấp nhận chuỗi số nguyên không dấu (vd: "0", "100000").',
  });
export type VndAmountString = z.infer<typeof VndAmountStringSchema>;

/** Strict UTC RFC 3339 timestamp ending in Z (no local time or numeric timezone offset). */
export const UtcTimestampSchema = z.iso.datetime({
  error: 'Thời điểm phải tuân thủ chuẩn UTC RFC 3339 kết thúc bằng Z.',
});
export type UtcTimestamp = z.infer<typeof UtcTimestampSchema>;

/** RFC 9562 UUIDv7 carrying caller timestamp bits for admission & confirmation binding. */
export const UuidV7Schema = z
  .string({ error: 'Định danh phải là UUIDv7 hợp lệ.' })
  .regex(UUID_V7_REGEX, { error: 'Định danh phải tuân thủ định dạng UUIDv7.' });
export type UuidV7 = z.infer<typeof UuidV7Schema>;

/** Non-empty canonical identifier token on wire. */
export const BookingIdSchema = z
  .string({ error: 'Mã định danh không được để trống.' })
  .min(1)
  .max(128);

// ============================================================================
// 2. Domain State Enums & Scoped Reference Contracts
// ============================================================================

export const BookingShowtimeSaleStatusSchema = z.enum(['ACTIVE', 'SUSPENDED', 'CANCELLED']);
export type BookingShowtimeSaleStatus = z.infer<typeof BookingShowtimeSaleStatusSchema>;

export const BookingSeatTypeSchema = z.enum(['standard', 'vip', 'sweetbox']);
export type BookingSeatType = z.infer<typeof BookingSeatTypeSchema>;

export const BookingSeatUnitKindSchema = z.enum(['SEAT', 'SWEETBOX_PAIR']);
export type BookingSeatUnitKind = z.infer<typeof BookingSeatUnitKindSchema>;

export const BookingSeatAvailabilityStatusSchema = z.enum([
  'AVAILABLE',
  'HELD',
  'RESERVED',
  'MAINTENANCE',
]);
export type BookingSeatAvailabilityStatus = z.infer<typeof BookingSeatAvailabilityStatusSchema>;

export const CoreSeatHoldStatusSchema = z.enum(['ACTIVE', 'RELEASED', 'CONVERTED', 'EXPIRED']);
export type CoreSeatHoldStatus = z.infer<typeof CoreSeatHoldStatusSchema>;

export const CoreOrderStatusSchema = z.enum([
  'OPEN',
  'PURCHASE_IN_PROGRESS',
  'CONFIRMED',
  'RELEASED',
  'EXPIRED',
]);
export type CoreOrderStatus = z.infer<typeof CoreOrderStatusSchema>;

export const CoreQuoteKindSchema = z.enum(['CREATE', 'REVISE']);
export type CoreQuoteKind = z.infer<typeof CoreQuoteKindSchema>;

export const CoreQuoteStatusSchema = z.enum(['ACTIVE', 'CONSUMED', 'EXPIRED']);
export type CoreQuoteStatus = z.infer<typeof CoreQuoteStatusSchema>;

export const CoreVoucherReservationStatusSchema = z.enum([
  'RESERVED',
  'HANDED_OFF',
  'CONSUMED',
  'RELEASED',
  'EXPIRED',
]);
export type CoreVoucherReservationStatus = z.infer<typeof CoreVoucherReservationStatusSchema>;

export const BookingOperationTypeSchema = z.enum([
  'CREATE_ORDER',
  'REVISE_ORDER',
  'RELEASE_ORDER',
]);
export type BookingOperationType = z.infer<typeof BookingOperationTypeSchema>;

export const BookingOperationStateSchema = z.enum(['PROCESSING', 'SUCCEEDED', 'REJECTED']);
export type BookingOperationState = z.infer<typeof BookingOperationStateSchema>;

export const BookingPurchaseBranchSchema = z.enum(['POSITIVE', 'ZERO']);
export type BookingPurchaseBranch = z.infer<typeof BookingPurchaseBranchSchema>;

export const OrderRefSchema = z.strictObject({
  orderId: BookingIdSchema,
  revision: z.number().int().min(1),
  purchaseGeneration: z.number().int().min(1),
});
export type OrderRef = z.infer<typeof OrderRefSchema>;

export const OperationRefSchema = z.strictObject({
  operationType: BookingOperationTypeSchema,
  operationId: UuidV7Schema,
  href: BookingIdSchema,
});
export type OperationRef = z.infer<typeof OperationRefSchema>;

export const PurchaseHandoffRefSchema = z.strictObject({
  operationId: BookingIdSchema,
  orderId: BookingIdSchema,
  revision: z.number().int().min(1),
  purchaseGeneration: z.number().int().min(1),
  branch: BookingPurchaseBranchSchema,
});
export type PurchaseHandoffRef = z.infer<typeof PurchaseHandoffRefSchema>;

// ============================================================================
// 3. Error Codes & Canonical HTTP Mapping (400 / 401 / 403 / 404 / 409 / 410 / 503)
// ============================================================================

export const BookingErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'INVALID_OPERATION_ID',
  'INVALID_CONFIRMATION_ID',
  'SWEETBOX_INCOMPLETE_PAIR',
  'SEAT_SELECTION_LIMIT_EXCEEDED',
  'INVALID_SEAT_FOR_SHOWTIME',
  'INVALID_AUTH_CLAIM',
  'SESSION_REVOKED',
  'AUTH_REQUIRED',
  'EMAIL_VERIFICATION_REQUIRED',
  'ACCOUNT_PENDING_CLOSURE',
  'RESOURCE_FORBIDDEN',
  'SHOWTIME_NOT_FOUND',
  'ORDER_NOT_FOUND',
  'OPERATION_NOT_FOUND',
  'QUOTE_NOT_FOUND',
  'SEATS_UNAVAILABLE',
  'SEAT_MAINTENANCE',
  'ACTIVE_HOLD_EXISTS',
  'SHOWTIME_NOT_BOOKABLE',
  'HOLD_EXPIRED',
  'QUOTE_STALE',
  'QUOTE_CONSUMED',
  'QUOTE_EXPIRED',
  'CONFIRMATION_ALREADY_BOUND',
  'ORDER_REVISION_CHANGED',
  'COMBO_UNAVAILABLE',
  'VOUCHER_UNAVAILABLE',
  'PURCHASE_LOCKED',
  'OPERATION_MISMATCH',
  'OPERATION_WINDOW_ELAPSED',
  'AUTH_VERIFICATION_DEGRADED',
  'AUDIT_SOURCE_UNAVAILABLE',
  'BOOKING_TEMPORARILY_UNAVAILABLE',
]);
export type BookingErrorCode = z.infer<typeof BookingErrorCodeSchema>;

export const BOOKING_ERROR_HTTP_STATUS: Readonly<Record<BookingErrorCode, 400 | 401 | 403 | 404 | 409 | 410 | 503>> = {
  INVALID_INPUT: 400,
  INVALID_OPERATION_ID: 400,
  INVALID_CONFIRMATION_ID: 400,
  SWEETBOX_INCOMPLETE_PAIR: 400,
  SEAT_SELECTION_LIMIT_EXCEEDED: 400,
  INVALID_SEAT_FOR_SHOWTIME: 400,
  INVALID_AUTH_CLAIM: 401,
  SESSION_REVOKED: 401,
  AUTH_REQUIRED: 401,
  EMAIL_VERIFICATION_REQUIRED: 403,
  ACCOUNT_PENDING_CLOSURE: 403,
  RESOURCE_FORBIDDEN: 403,
  SHOWTIME_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  OPERATION_NOT_FOUND: 404,
  QUOTE_NOT_FOUND: 404,
  SEATS_UNAVAILABLE: 409,
  SEAT_MAINTENANCE: 409,
  ACTIVE_HOLD_EXISTS: 409,
  SHOWTIME_NOT_BOOKABLE: 409,
  HOLD_EXPIRED: 409,
  QUOTE_STALE: 409,
  QUOTE_CONSUMED: 409,
  QUOTE_EXPIRED: 409,
  CONFIRMATION_ALREADY_BOUND: 409,
  ORDER_REVISION_CHANGED: 409,
  COMBO_UNAVAILABLE: 409,
  VOUCHER_UNAVAILABLE: 409,
  PURCHASE_LOCKED: 409,
  OPERATION_MISMATCH: 409,
  OPERATION_WINDOW_ELAPSED: 410,
  AUTH_VERIFICATION_DEGRADED: 503,
  AUDIT_SOURCE_UNAVAILABLE: 503,
  BOOKING_TEMPORARILY_UNAVAILABLE: 503,
} as const;

export const BookingRecoveryActionSchema = z.enum([
  'FIX_INPUT',
  'SIGN_IN',
  'VERIFY_EMAIL',
  'REFRESH_SNAPSHOT',
  'REQUOTE_AND_CONFIRM',
  'CONTINUE_ACTIVE_HOLD_OR_RELEASE',
  'POLL_OPERATION',
  'SWITCH_OR_DROP_COMBO',
  'SWITCH_OR_DROP_VOUCHER',
  'RETRY_LATER',
  'CONTACT_SUPPORT',
  'NONE',
]);
export type BookingRecoveryAction = z.infer<typeof BookingRecoveryActionSchema>;

export const BookingApiErrorSchema = z.strictObject({
  code: BookingErrorCodeSchema,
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
  nextAction: BookingRecoveryActionSchema,
  operationRef: OperationRefSchema.nullable(),
  serverTime: UtcTimestampSchema,
});
export type BookingApiError = z.infer<typeof BookingApiErrorSchema>;

// ============================================================================
// 4. Admission Policy, Snapshot, SSE Invalidation & Pricing Allocation Views
// ============================================================================

export const AdmissionPolicySnapshotSchema = z.strictObject({
  version: z.number().int().min(1),
  ageRating: z.string().min(1).max(32),
  childCurfewNotice: z.string().min(1).max(500),
  idRequirementNotice: z.string().min(1).max(500),
  acknowledgmentRequiredText: z.string().min(1).max(500),
});
export type AdmissionPolicySnapshot = z.infer<typeof AdmissionPolicySnapshotSchema>;

export const SeatPricingUnitSchema = z.strictObject({
  unitId: BookingIdSchema,
  kind: BookingSeatUnitKindSchema,
  seatIds: z.array(BookingIdSchema).min(1).max(2),
  displayPriceVnd: VndAmountStringSchema,
  discountable: z.boolean(),
});
export type SeatPricingUnit = z.infer<typeof SeatPricingUnitSchema>;

export const SnapshotSeatSchema = z.strictObject({
  seatId: BookingIdSchema,
  row: z.string().min(1).max(8),
  col: z.number().int().min(1),
  label: z.string().min(1).max(16),
  seatType: BookingSeatTypeSchema,
  pairId: BookingIdSchema.nullable(),
  status: BookingSeatAvailabilityStatusSchema,
  pricingUnitId: BookingIdSchema,
});
export type SnapshotSeat = z.infer<typeof SnapshotSeatSchema>;

export const ComboComponentSchema = z.strictObject({
  name: z.string().min(1).max(120),
  quantity: z.number().int().min(1),
  unit: z.string().min(1).max(32),
});
export type ComboComponent = z.infer<typeof ComboComponentSchema>;

export const ComboServiceShiftSchema = z.strictObject({
  shiftId: BookingIdSchema,
  businessDate: z.string().regex(CALENDAR_DATE_REGEX),
  timezone: z.string().min(1).max(64),
  opensAtUtc: UtcTimestampSchema,
  closesAtUtc: UtcTimestampSchema,
});
export type ComboServiceShift = z.infer<typeof ComboServiceShiftSchema>;

export const ComboOfferSchema = z.strictObject({
  comboId: BookingIdSchema,
  name: z.string().min(1).max(160),
  components: z.array(ComboComponentSchema).min(1),
  unitDisplayPriceVnd: VndAmountStringSchema,
  fulfillmentMethod: z.string().min(1).max(120),
  chainActive: z.boolean(),
  cinemaAvailable: z.boolean(),
  activeShifts: z.array(ComboServiceShiftSchema),
  version: BookingIdSchema,
});
export type ComboOffer = z.infer<typeof ComboOfferSchema>;

export const BookingSnapshotSchema = z.strictObject({
  showtimeId: BookingIdSchema,
  cinemaId: BookingIdSchema,
  cinemaName: z.string().min(1).max(160),
  auditoriumId: BookingIdSchema,
  auditoriumName: z.string().min(1).max(160),
  showtimeStartsAtUtc: UtcTimestampSchema,
  saleCutoffAtUtc: UtcTimestampSchema,
  saleStatus: BookingShowtimeSaleStatusSchema,
  layoutVersion: z.number().int().min(1),
  pricingVersion: BookingIdSchema,
  comboMenuVersion: BookingIdSchema,
  totalSeats: z.number().int().min(1),
  availableSeats: z.number().int().min(0),
  serverTime: UtcTimestampSchema,
  admissionPolicy: AdmissionPolicySnapshotSchema,
  seats: z.array(SnapshotSeatSchema),
  seatPricingUnits: z.array(SeatPricingUnitSchema),
  comboOffers: z.array(ComboOfferSchema),
});
export type BookingSnapshot = z.infer<typeof BookingSnapshotSchema>;

export const BookingSseEventSchema = z.strictObject({
  eventId: BookingIdSchema,
  eventType: z.enum(['SHOWTIME_SNAPSHOT_INVALIDATED', 'SHOWTIME_STATUS_CHANGED']),
  showtimeId: BookingIdSchema,
  occurredAt: UtcTimestampSchema,
  layoutVersionHint: z.number().int().min(1),
  pricingVersionHint: BookingIdSchema,
  comboMenuVersionHint: BookingIdSchema,
  reason: z.string().min(1).max(120),
});
export type BookingSseEvent = z.infer<typeof BookingSseEventSchema>;

// ============================================================================
// 5. Quote, Order & Operation Views (Shared by Core, Web, Mobile & Buaa Read)
// ============================================================================

export const ComboSelectionItemSchema = z.strictObject({
  comboId: BookingIdSchema,
  quantity: z.number().int().min(1).max(20),
});
export type ComboSelectionItem = z.infer<typeof ComboSelectionItemSchema>;

export const QuoteLineAllocationSchema = z.strictObject({
  lineId: BookingIdSchema,
  lineKind: z.enum(['TICKET', 'COMBO']),
  refId: BookingIdSchema,
  label: z.string().min(1).max(160),
  seatIds: z.array(BookingIdSchema).max(2),
  unitKind: BookingSeatUnitKindSchema.nullable(),
  quantity: z.number().int().min(1),
  baseAmountVnd: VndAmountStringSchema,
  autoDiscountVnd: VndAmountStringSchema,
  autoDiscountCampaignId: BookingIdSchema.nullable(),
  voucherDiscountVnd: VndAmountStringSchema,
  finalAmountVnd: VndAmountStringSchema,
});
export type QuoteLineAllocation = z.infer<typeof QuoteLineAllocationSchema>;

export const QuoteAlternativeNoVoucherSchema = z.strictObject({
  totalBaseVnd: VndAmountStringSchema,
  totalDiscountVnd: VndAmountStringSchema,
  totalPayableVnd: VndAmountStringSchema,
  autoDiscountCampaignIds: z.array(BookingIdSchema),
  lines: z.array(QuoteLineAllocationSchema),
});
export type QuoteAlternativeNoVoucher = z.infer<typeof QuoteAlternativeNoVoucherSchema>;

export const VoucherRejectionOrWarningSchema = z.strictObject({
  code: BookingErrorCodeSchema,
  reasonCode: z.string().min(1).max(80),
  safeMessage: z.string().min(1).max(400),
  unspentRemainderDiscardedVnd: VndAmountStringSchema.nullable(),
});
export type VoucherRejectionOrWarning = z.infer<typeof VoucherRejectionOrWarningSchema>;

export const QuoteViewSchema = z.strictObject({
  quoteId: BookingIdSchema,
  quoteVersion: z.number().int().min(1),
  kind: CoreQuoteKindSchema,
  showtimeId: BookingIdSchema,
  orderId: BookingIdSchema.nullable(),
  holdId: BookingIdSchema.nullable(),
  baseRevision: z.number().int().min(1).nullable(),
  canonicalDigest: z.string().min(1).max(128),
  seatIds: z.array(BookingIdSchema).min(1).max(MAX_SEATS_PER_HOLD),
  comboSelections: z.array(ComboSelectionItemSchema),
  appliedVoucherRef: BookingIdSchema.nullable(),
  voucherStatus: z.enum(['NONE', 'APPLIED', 'REJECTED_REQUIRES_USER_CHOICE']),
  voucherNotice: VoucherRejectionOrWarningSchema.nullable(),
  admissionPolicy: AdmissionPolicySnapshotSchema,
  totalBaseVnd: VndAmountStringSchema,
  totalAutoDiscountVnd: VndAmountStringSchema,
  totalVoucherDiscountVnd: VndAmountStringSchema,
  totalPayableVnd: VndAmountStringSchema,
  lines: z.array(QuoteLineAllocationSchema).min(1),
  betterWithoutVoucherAlternative: QuoteAlternativeNoVoucherSchema.nullable(),
  status: CoreQuoteStatusSchema,
  expiresAt: UtcTimestampSchema,
  serverTime: UtcTimestampSchema,
  requiresExplicitConfirmation: z.literal(true),
});
export type QuoteView = z.infer<typeof QuoteViewSchema>;

export const OrderVoucherReservationViewSchema = z.strictObject({
  reservationId: BookingIdSchema,
  status: CoreVoucherReservationStatusSchema,
  expiresAt: UtcTimestampSchema,
  voucherRef: BookingIdSchema,
});
export type OrderVoucherReservationView = z.infer<typeof OrderVoucherReservationViewSchema>;

/**
 * Core authoritative order snapshot while pending purchase (B-01).
 * Intentionally omits QR/ticket/paid fields because issuance & capture belong to B-05/B-06.
 */
export const OrderViewSchema = z.strictObject({
  orderId: BookingIdSchema,
  showtimeId: BookingIdSchema,
  currentRevision: z.number().int().min(1),
  purchaseGeneration: z.number().int().min(1),
  orderStatus: CoreOrderStatusSchema,
  holdId: BookingIdSchema,
  holdStatus: CoreSeatHoldStatusSchema,
  holdExpiresAt: UtcTimestampSchema,
  serverTime: UtcTimestampSchema,
  totalBaseVnd: VndAmountStringSchema,
  totalDiscountVnd: VndAmountStringSchema,
  totalPayableVnd: VndAmountStringSchema,
  branch: BookingPurchaseBranchSchema,
  admissionPolicySnapshot: AdmissionPolicySnapshotSchema,
  confirmedAdmissionGroupAck: z.boolean(),
  lines: z.array(QuoteLineAllocationSchema).min(1),
  voucherReservation: OrderVoucherReservationViewSchema.nullable(),
  activePurchaseOperationRef: PurchaseHandoffRefSchema.nullable(),
  revisionCreatedAt: UtcTimestampSchema,
});
export type OrderView = z.infer<typeof OrderViewSchema>;

export const ActiveHoldLookupResponseSchema = z.strictObject({
  hasActiveHold: z.boolean(),
  order: OrderViewSchema.nullable(),
  serverTime: UtcTimestampSchema,
});
export type ActiveHoldLookupResponse = z.infer<typeof ActiveHoldLookupResponseSchema>;

export const OperationViewSchema = z.strictObject({
  operationId: UuidV7Schema,
  operationType: BookingOperationTypeSchema,
  state: BookingOperationStateSchema,
  httpStatus: z.number().int().min(200).max(599),
  orderId: BookingIdSchema.nullable(),
  holdId: BookingIdSchema.nullable(),
  orderRevision: z.number().int().min(1).nullable(),
  currentOrderRef: OrderRefSchema.nullable(),
  errorCode: BookingErrorCodeSchema.nullable(),
  errorMessage: z.string().max(500).nullable(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});
export type OperationView = z.infer<typeof OperationViewSchema>;

// ============================================================================
// 6. Command Input / Output Contracts (Quote, CREATE, REVISE, RELEASE / B-08)
// ============================================================================

export const CreateQuoteRequestSchema = z.strictObject({
  seatIds: z.array(BookingIdSchema).min(1).max(MAX_SEATS_PER_HOLD),
  combos: z.array(ComboSelectionItemSchema).default([]),
  voucherCode: z.string().min(1).max(64).optional(),
});
export type CreateQuoteRequest = z.infer<typeof CreateQuoteRequestSchema>;

export const ReviseQuoteRequestSchema = z.strictObject({
  baseRevision: z.number().int().min(1),
  combos: z.array(ComboSelectionItemSchema),
  voucherAction: z.enum(['KEEP', 'APPLY', 'REMOVE']),
  voucherCode: z.string().min(1).max(64).optional(),
});
export type ReviseQuoteRequest = z.infer<typeof ReviseQuoteRequestSchema>;

export const AdmissionGroupAckSchema = z.strictObject({
  policyVersion: z.number().int().min(1),
  acknowledgedGroupEligibility: z.literal(true),
});
export type AdmissionGroupAck = z.infer<typeof AdmissionGroupAckSchema>;

export const CreateOrderCommandSchema = z.strictObject({
  operationId: UuidV7Schema,
  confirmationId: UuidV7Schema,
  quoteId: BookingIdSchema,
  quoteVersion: z.number().int().min(1),
  admissionAck: AdmissionGroupAckSchema,
});
export type CreateOrderCommand = z.infer<typeof CreateOrderCommandSchema>;

export const ReviseOrderCommandSchema = z.strictObject({
  operationId: UuidV7Schema,
  confirmationId: UuidV7Schema,
  baseRevision: z.number().int().min(1),
  quoteId: BookingIdSchema,
  quoteVersion: z.number().int().min(1),
});
export type ReviseOrderCommand = z.infer<typeof ReviseOrderCommandSchema>;

export const ReleaseOrderCommandSchema = z.strictObject({
  operationId: UuidV7Schema,
  baseRevision: z.number().int().min(1),
  holdId: BookingIdSchema,
  reason: z.enum(['USER_CANCELLED', 'USER_ABANDONED_SHOWTIME']).optional(),
});
export type ReleaseOrderCommand = z.infer<typeof ReleaseOrderCommandSchema>;

export const ReleaseOrderResponseSchema = z.strictObject({
  operationId: UuidV7Schema,
  orderId: BookingIdSchema,
  holdId: BookingIdSchema,
  holdStatus: z.enum(['RELEASED', 'EXPIRED']),
  orderStatus: z.enum(['RELEASED', 'EXPIRED']),
  releasedAt: UtcTimestampSchema,
  serverTime: UtcTimestampSchema,
});
export type ReleaseOrderResponse = z.infer<typeof ReleaseOrderResponseSchema>;

/**
 * B-05/B-06 Purchase Readiness & Handoff Seam Contract (non-issuing boundary).
 */
export const PurchaseReadinessResponseSchema = z.strictObject({
  ready: z.boolean(),
  blockingReason: BookingErrorCodeSchema.nullable(),
  orderId: BookingIdSchema,
  expectedRevision: z.number().int().min(1),
  expectedPurchaseGeneration: z.number().int().min(1),
  branch: BookingPurchaseBranchSchema,
  totalPayableVnd: VndAmountStringSchema,
  holdId: BookingIdSchema,
  holdExpiresAt: UtcTimestampSchema,
  voucherReservationId: BookingIdSchema.nullable(),
  activePurchaseOperationRef: PurchaseHandoffRefSchema.nullable(),
  serverTime: UtcTimestampSchema,
});
export type PurchaseReadinessResponse = z.infer<typeof PurchaseReadinessResponseSchema>;

/**
 * Subset exported to JSON Schema Draft-07 / Pydantic v2 for Buaa read/proposal flows (ADR-0014).
 */
export const BookingReadSchemasForAgent = {
  BookingSnapshot: BookingSnapshotSchema,
  BookingSseEvent: BookingSseEventSchema,
  QuoteView: QuoteViewSchema,
  OrderView: OrderViewSchema,
  ActiveHoldLookupResponse: ActiveHoldLookupResponseSchema,
  OperationView: OperationViewSchema,
  BookingApiError: BookingApiErrorSchema,
} as const;
