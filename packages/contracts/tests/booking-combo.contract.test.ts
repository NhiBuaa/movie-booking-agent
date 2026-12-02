import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BookingReadComboSchemasForAgent,
  COMBO_INT4_MAX,
  ComboApiErrorSchema,
  ComboAvailabilityStatusSchema,
  ComboCreateOrderCommandSchema,
  ComboCreateQuoteInputSchema,
  ComboOfferSchema,
  ComboPendingOrderLineSchema,
  ComboPendingOrderViewSchema,
  ComboPurchasedHandoverViewSchema,
  ComboQuoteViewSchema,
  ComboReviseOrderCommandSchema,
  ComboReviseQuoteInputSchema,
  ComboSelectionItemSchema,
  ComboServiceShiftSchema,
  ComboSnapshotSectionSchema,
  ComboStartPurchaseCommandSchema,
  exportComboReadJsonSchemas,
  sanitizeComboLineChangeDetail,
  validateComboSelectionIntent,
  validateComboSnapshotSection,
  validateServiceShiftOrdering,
  validateVndAdditionNoOverflow,
} from '../src/booking/combo.ts';

const VALID_UUID_V7_OP = '01950f4b-8e2a-7c3d-9a12-1234567890ab';
const VALID_UUID_V7_CONFIRM = '01950f4b-8e2b-7d4e-8b34-abcdef123456';

const DAYTIME_SHIFT = {
  shiftId: 'shift-day-01',
  businessDate: '2026-12-03',
  timezone: 'Asia/Ho_Chi_Minh',
  opensAtUtc: '2026-12-03T06:00:00Z',
  closesAtUtc: '2026-12-03T16:59:59Z',
} as const;

const OVERNIGHT_SHIFT = {
  shiftId: 'shift-late-02',
  businessDate: '2026-12-03',
  timezone: 'Asia/Ho_Chi_Minh',
  opensAtUtc: '2026-12-03T16:30:00Z',
  closesAtUtc: '2026-12-04T02:00:00Z',
} as const;

const SAMPLE_OFFER = {
  comboId: 'combo-x',
  name: 'Combo Bắp Lớn + 2 Nước',
  components: [
    { name: 'Bắp rang bơ lớn', quantity: 1, unit: 'hộp' },
    { name: 'Nước ngọt vừa', quantity: 2, unit: 'ly' },
  ],
  unitDisplayPriceVnd: '100000',
  fulfillmentMethod: 'COUNTER_PICKUP',
  pickupWindow: DAYTIME_SHIFT,
  version: 'm08-v3:m09-v2:shift-v1',
} as const;

describe('@platform/contracts — B-03 Add Order Combos (T004/T006)', () => {
  describe('Snapshot availability states (AVAILABLE / EMPTY / UNVERIFIED)', () => {
    it('distinguishes AVAILABLE with offers from confirmed EMPTY and UNVERIFIED', () => {
      expect(ComboAvailabilityStatusSchema.options).toEqual(['AVAILABLE', 'EMPTY', 'UNVERIFIED']);

      const available = ComboSnapshotSectionSchema.parse({
        comboAvailability: 'AVAILABLE',
        comboMenuVersion: 'menu-v7',
        comboOffers: [SAMPLE_OFFER],
      });
      expect(validateComboSnapshotSection(available).ok).toBe(true);

      const confirmedEmpty = ComboSnapshotSectionSchema.parse({
        comboAvailability: 'EMPTY',
        comboMenuVersion: 'menu-v7',
        comboOffers: [],
      });
      expect(validateComboSnapshotSection(confirmedEmpty).ok).toBe(true);

      const unverified = ComboSnapshotSectionSchema.parse({
        comboAvailability: 'UNVERIFIED',
        comboMenuVersion: null,
        comboOffers: [],
      });
      expect(validateComboSnapshotSection(unverified).ok).toBe(true);
    });

    it('rejects inconsistent AVAILABLE with zero offers or UNVERIFIED with offers', () => {
      const badAvailable = ComboSnapshotSectionSchema.parse({
        comboAvailability: 'AVAILABLE',
        comboMenuVersion: 'menu-v7',
        comboOffers: [],
      });
      expect(validateComboSnapshotSection(badAvailable).ok).toBe(false);

      const badUnverified = ComboSnapshotSectionSchema.parse({
        comboAvailability: 'UNVERIFIED',
        comboMenuVersion: null,
        comboOffers: [SAMPLE_OFFER],
      });
      expect(validateComboSnapshotSection(badUnverified).ok).toBe(false);
    });

    it('preserves overnight closesAtUtc into next calendar day while rejecting decreasing shifts', () => {
      const parsedOvernight = ComboServiceShiftSchema.parse(OVERNIGHT_SHIFT);
      expect(parsedOvernight.businessDate).toBe('2026-12-03');
      expect(parsedOvernight.closesAtUtc).toBe('2026-12-04T02:00:00Z');
      expect(validateServiceShiftOrdering(parsedOvernight).ok).toBe(true);

      const invalidShift = ComboServiceShiftSchema.parse({
        ...DAYTIME_SHIFT,
        opensAtUtc: '2026-12-03T18:00:00Z',
        closesAtUtc: '2026-12-03T18:00:00Z',
      });
      expect(validateServiceShiftOrdering(invalidShift).ok).toBe(false);

      const invalidTimezone = ComboServiceShiftSchema.parse({
        ...DAYTIME_SHIFT,
        timezone: 'Invalid/Zone_Name',
      });
      expect(validateServiceShiftOrdering(invalidTimezone).ok).toBe(false);
    });

    it('rejects non-UTC timestamps without trailing Z or numeric offsets', () => {
      expect(
        ComboServiceShiftSchema.safeParse({
          ...DAYTIME_SHIFT,
          opensAtUtc: '2026-12-03T13:00:00+07:00',
        }).success
      ).toBe(false);
      expect(
        ComboServiceShiftSchema.safeParse({
          ...DAYTIME_SHIFT,
          closesAtUtc: '2026-12-03T16:59:59',
        }).success
      ).toBe(false);
    });
  });

  describe('ComboSelectionIntent bounds, duplicates, and tamper resistance', () => {
    it('accepts empty selection list [] and large positive integers up to PostgreSQL int4 without demo caps', () => {
      const emptyQuote = ComboCreateQuoteInputSchema.parse({
        seatIds: ['seat-a1'],
        combos: [],
      });
      expect(emptyQuote.combos).toEqual([]);
      expect(validateComboSelectionIntent(emptyQuote.combos).ok).toBe(true);

      // Must NOT impose arbitrary demo caps like 10 or 20; 25 and COMBO_INT4_MAX must parse.
      expect(ComboSelectionItemSchema.parse({ comboId: 'combo-x', quantity: 25 }).quantity).toBe(25);
      expect(
        ComboSelectionItemSchema.parse({ comboId: 'combo-x', quantity: COMBO_INT4_MAX }).quantity
      ).toBe(COMBO_INT4_MAX);
    });

    it('rejects 0, negative, fractional, and int4-overflow quantities', () => {
      for (const badQty of [0, -1, 1.5, COMBO_INT4_MAX + 1, Number.MAX_SAFE_INTEGER]) {
        expect(
          ComboSelectionItemSchema.safeParse({ comboId: 'combo-x', quantity: badQty }).success,
          `quantity=${String(badQty)}`
        ).toBe(false);
      }
    });

    it('rejects duplicate comboIds and blank comboIds in app intent validator', () => {
      const dupResult = validateComboSelectionIntent([
        { comboId: 'combo-x', quantity: 1 },
        { comboId: 'combo-x', quantity: 2 },
      ]);
      expect(dupResult.ok).toBe(false);
      if (!dupResult.ok) {
        expect(dupResult.code).toBe('DUPLICATE_COMBO_ID');
      }

      const blankResult = validateComboSelectionIntent([{ comboId: '   ', quantity: 1 }]);
      expect(blankResult.ok).toBe(false);
      if (!blankResult.ok) {
        expect(blankResult.code).toBe('INVALID_COMBO_ID');
      }
    });

    it('rejects client-supplied prices, cinemaId, shiftId, or discount overrides on wire', () => {
      const tamperedComboItem = ComboSelectionItemSchema.safeParse({
        comboId: 'combo-x',
        quantity: 2,
        unitPriceVnd: '1000',
      });
      expect(tamperedComboItem.success).toBe(false);

      const tamperedCreateQuote = ComboCreateQuoteInputSchema.safeParse({
        seatIds: ['seat-a1'],
        combos: [{ comboId: 'combo-x', quantity: 1 }],
        cinemaId: 'cinema-b',
        shiftId: 'shift-fake',
      });
      expect(tamperedCreateQuote.success).toBe(false);

      const tamperedReviseQuote = ComboReviseQuoteInputSchema.safeParse({
        baseRevision: 1,
        combos: [],
        voucherAction: 'KEEP',
        totalPayableVnd: '0',
      });
      expect(tamperedReviseQuote.success).toBe(false);
    });

    it('detects unsigned int8 VND arithmetic overflow while allowing safe high totals', () => {
      expect(validateVndAdditionNoOverflow(['100000', '50000']).ok).toBe(true);
      expect(validateVndAdditionNoOverflow(['9223372036854775807', '1']).ok).toBe(false);
    });
  });

  describe('Quote, Pending Order, and Command Envelopes (CREATE / REVISE / START_PURCHASE)', () => {
    it('validates CREATE/REVISE/START_PURCHASE commands with UUIDv7 confirmation/operation binding', () => {
      expect(
        ComboCreateOrderCommandSchema.safeParse({
          operationId: VALID_UUID_V7_OP,
          confirmationId: VALID_UUID_V7_CONFIRM,
          quoteId: 'quote-01',
          quoteVersion: 1,
          admissionAck: { policyVersion: 2, acknowledgedGroupEligibility: true },
        }).success
      ).toBe(true);

      expect(
        ComboReviseOrderCommandSchema.safeParse({
          operationId: VALID_UUID_V7_OP,
          confirmationId: VALID_UUID_V7_CONFIRM,
          baseRevision: 1,
          quoteId: 'quote-02',
          quoteVersion: 1,
        }).success
      ).toBe(true);

      expect(
        ComboStartPurchaseCommandSchema.safeParse({
          operationId: VALID_UUID_V7_OP,
          confirmationId: VALID_UUID_V7_CONFIRM,
          orderId: 'order-01',
          expectedRevision: 2,
          expectedPurchaseGeneration: 1,
        }).success
      ).toBe(true);

      // Non-v7 UUID or missing admission ack rejected
      expect(
        ComboCreateOrderCommandSchema.safeParse({
          operationId: '11111111-1111-4111-8111-111111111111',
          confirmationId: VALID_UUID_V7_CONFIRM,
          quoteId: 'quote-01',
          quoteVersion: 1,
          admissionAck: { policyVersion: 2, acknowledgedGroupEligibility: true },
        }).success
      ).toBe(false);
    });

    it('requires integer string VND values and rejects paid/entitlement fields on pending orders', () => {
      const validQuote = ComboQuoteViewSchema.parse({
        quoteId: 'quote-01',
        quoteVersion: 1,
        kind: 'CREATE',
        showtimeId: 'show-a1',
        cinemaId: 'cinema-a',
        orderId: null,
        holdId: null,
        baseRevision: null,
        canonicalDigest: 'sha256:abc123',
        seatIds: ['seat-1'],
        comboSelections: [{ comboId: 'combo-x', quantity: 2 }],
        comboLines: [
          {
            lineId: 'line-combo-1',
            lineKind: 'COMBO',
            comboId: 'combo-x',
            comboVersion: 'm08-v3:m09-v2:shift-v1',
            name: SAMPLE_OFFER.name,
            components: SAMPLE_OFFER.components,
            quantity: 2,
            unitPriceVnd: '100000',
            pickupWindow: OVERNIGHT_SHIFT,
            fulfillmentMethod: 'COUNTER_PICKUP',
            baseAmountVnd: '200000',
            autoDiscountVnd: '10000',
            autoDiscountCampaignId: 'camp-1',
            voucherDiscountVnd: '10000',
            discountBreakdown: [
              { sourceKind: 'AUTO_CAMPAIGN', sourceId: 'camp-1', amountVnd: '10000' },
              { sourceKind: 'VOUCHER', sourceId: 'voucher-1', amountVnd: '10000' },
            ],
            payableAmountVnd: '180000',
          },
        ],
        pickupWindow: OVERNIGHT_SHIFT,
        totalBaseVnd: '300000',
        totalAutoDiscountVnd: '10000',
        totalVoucherDiscountVnd: '20000',
        totalPayableVnd: '270000',
        status: 'ACTIVE',
        expiresAt: '2026-12-03T06:10:00Z',
        serverTime: '2026-12-03T06:00:00Z',
        requiresExplicitConfirmation: true,
      });
      expect(validQuote.totalPayableVnd).toBe('270000');

      const validPendingOrder = ComboPendingOrderViewSchema.parse({
        orderId: 'order-01',
        showtimeId: 'show-a1',
        cinemaId: 'cinema-a',
        currentRevision: 1,
        purchaseGeneration: 1,
        orderStatus: 'OPEN',
        holdId: 'hold-01',
        holdStatus: 'ACTIVE',
        holdExpiresAt: '2026-12-03T06:05:00Z',
        serverTime: '2026-12-03T06:00:00Z',
        totalBaseVnd: '200000',
        totalDiscountVnd: '20000',
        totalPayableVnd: '180000',
        branch: 'POSITIVE',
        pickupWindow: OVERNIGHT_SHIFT,
        comboLines: [
          {
            lineId: 'rev1-combo-x',
            lineKind: 'COMBO',
            comboId: 'combo-x',
            comboVersion: 'm08-v3:m09-v2:shift-v1',
            name: SAMPLE_OFFER.name,
            components: SAMPLE_OFFER.components,
            quantity: 2,
            unitPriceVnd: '100000',
            pickupWindow: OVERNIGHT_SHIFT,
            fulfillmentMethod: 'COUNTER_PICKUP',
            baseAmountVnd: '200000',
            discountBreakdown: [
              { sourceKind: 'VOUCHER', sourceId: 'voucher-1', amountVnd: '20000' },
            ],
            payableAmountVnd: '180000',
          },
        ],
        revisionCreatedAt: '2026-12-03T06:00:00Z',
      });
      expect(validPendingOrder.comboLines[0]?.payableAmountVnd).toBe('180000');

      // Pending order line MUST NOT expose paidAmountVnd or pickup entitlement fields
      expect(
        ComboPendingOrderLineSchema.safeParse({
          ...validPendingOrder.comboLines[0],
          paidAmountVnd: '180000',
        }).success
      ).toBe(false);

      expect(
        ComboPendingOrderViewSchema.safeParse({
          ...validPendingOrder,
          claimStatus: 'READY_FOR_PICKUP',
        }).success
      ).toBe(false);
    });
  });

  describe('Line-level error reasons, field scoping, and O-04/O-07 purchased handover', () => {
    it('supports Method B COMBO_REVIEW_REQUIRED + typed reasons and strips current values for unauthorized/unverified callers', () => {
      const apiErr = ComboApiErrorSchema.parse({
        code: 'COMBO_REVIEW_REQUIRED',
        message: 'Thành phần combo hoặc ca nhận đã thay đổi, vui lòng xem lại trước khi mua.',
        httpStatus: 409,
        retryable: false,
        nextAction: 'REVIEW_COMBO_CHANGES',
        comboDetail: {
          orderRef: { orderId: 'order-01', revision: 1, purchaseGeneration: 1 },
          lineChanges: [
            {
              comboId: 'combo-x',
              reasonCodes: ['COMPONENTS_CHANGED', 'PICKUP_WINDOW_CHANGED'],
              currentName: 'Combo Mới',
              currentUnitPriceVnd: '100000',
              currentPickupWindow: OVERNIGHT_SHIFT,
            },
          ],
          requiresSnapshotRefresh: true,
          recoverableViaDropCombo: true,
        },
        serverTime: '2026-12-03T06:00:00Z',
      });
      expect(apiErr.comboDetail?.lineChanges[0]?.reasonCodes).toEqual([
        'COMPONENTS_CHANGED',
        'PICKUP_WINDOW_CHANGED',
      ]);

      const scoped = sanitizeComboLineChangeDetail(
        apiErr.comboDetail!.lineChanges[0]!,
        { callerCanReadOffer: false, coreVerifiedCurrentSource: true }
      );
      expect(scoped.currentName).toBeNull();
      expect(scoped.currentUnitPriceVnd).toBeNull();
      expect(scoped.currentPickupWindow).toBeNull();

      const unverified = sanitizeComboLineChangeDetail(
        apiErr.comboDetail!.lineChanges[0]!,
        { callerCanReadOffer: true, coreVerifiedCurrentSource: false }
      );
      expect(unverified.currentUnitPriceVnd).toBeNull();
      expect(unverified.currentPickupWindow).toBeNull();
    });

    it('validates immutable O-04/O-07 purchased handover view for both POSITIVE and ZERO branches', () => {
      const purchasedZero = ComboPurchasedHandoverViewSchema.parse({
        orderId: 'order-02',
        paidRevision: 2,
        purchaseGeneration: 1,
        branch: 'ZERO',
        confirmationStatus: 'CONFIRMED',
        cinemaId: 'cinema-a',
        showtimeId: 'show-a2',
        pickupWindow: OVERNIGHT_SHIFT,
        fulfillmentScope: 'WHOLE_ORDER_SINGLE_CLAIM',
        claimStatus: 'READY_FOR_PICKUP',
        claimedAtUtc: null,
        totalComboPaidVnd: '0',
        lines: [
          {
            lineId: 'rev2-combo-x',
            comboId: 'combo-x',
            name: SAMPLE_OFFER.name,
            components: SAMPLE_OFFER.components,
            quantity: 1,
            unitPriceVnd: '100000',
            baseAmountVnd: '100000',
            discountBreakdown: [
              { sourceKind: 'VOUCHER', sourceId: 'voucher-100pct', amountVnd: '100000' },
            ],
            paidAmountVnd: '0',
            fulfillmentMethod: 'COUNTER_PICKUP',
          },
        ],
        confirmedAtUtc: '2026-12-03T06:04:00Z',
      });
      expect(purchasedZero.branch).toBe('ZERO');
      expect(purchasedZero.totalComboPaidVnd).toBe('0');

      // Pending status or unconfirmed order cannot satisfy purchased handover schema
      expect(
        ComboPurchasedHandoverViewSchema.safeParse({
          ...purchasedZero,
          confirmationStatus: 'OPEN',
        }).success
      ).toBe(false);
    });
  });

  describe('ADR-0014 JSON Schema Draft-07 exportability (Buaa parity readiness)', () => {
    it('exports Draft-07 JSON Schema cleanly for every B-03 read/proposal projection without runtime transform errors', () => {
      const exported = exportComboReadJsonSchemas();
      const expectedKeys = Object.keys(BookingReadComboSchemasForAgent).sort();
      expect(Object.keys(exported).sort()).toEqual(expectedKeys);

      for (const [name, jsonSchema] of Object.entries(exported)) {
        expect(jsonSchema.$schema, name).toBe('http://json-schema.org/draft-07/schema#');
        expect(() => JSON.stringify(jsonSchema)).not.toThrow();
        const serialized = JSON.stringify(jsonSchema);
        expect(serialized).not.toContain('confirmationId');
      }

      // Direct sanity check on ComboOffer schema
      const offerDraft = z.toJSONSchema(ComboOfferSchema, { target: 'draft-07', io: 'input' });
      expect(offerDraft.type).toBe('object');
    });
  });
});
