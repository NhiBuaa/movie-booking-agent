import { z } from 'zod';

// B-05's isolated wire schemas. Core checks authorization, binding, deadlines,
// and merchant evidence when it implements the workflow.
const opaqueRef = z.string().min(1);
const revision = z.int().nonnegative();
const utcInstant = z.iso.datetime({ offset: false, local: false }).regex(/:\d{2}(?:\.\d+)?Z$/);
const positiveVnd = z.string().regex(/^[1-9]\d*(?![\s\S])/);

const expectedVersion = {
  expectedRevision: revision,
  expectedPurchaseGeneration: revision,
};

const confirmedStart = {
  ...expectedVersion,
  operationId: z.uuidv7(),
  confirmationId: z.uuidv7(),
  snapshotDigest: opaqueRef,
};

export const PurchaseStartRequestSchema = z.discriminatedUnion('branch', [
  z.strictObject({
    ...confirmedStart,
    branch: z.literal('POSITIVE'),
    channelOptionRef: opaqueRef,
  }),
  z.strictObject({
    ...confirmedStart,
    branch: z.literal('ZERO'),
    confirmZero: z.literal(true),
  }),
]);

// orderId and purchaseRef are route parameters. The body carries the original
// version, while identity and the original confirmation are resolved by Core.
export const PurchaseResumeRequestSchema = z.strictObject(expectedVersion);

const purchaseView = {
  purchaseRef: opaqueRef,
  orderId: opaqueRef,
  revision,
  purchaseGeneration: revision,
  holdStatus: z.enum(['ACTIVE', 'EXPIRED', 'RELEASED', 'CONSUMED']),
  holdExpiresAt: utcInstant,
  serverTime: utcInstant,
};

const positivePurchaseView = {
  ...purchaseView,
  branch: z.literal('POSITIVE'),
  totalVnd: positiveVnd,
};

export const PurchaseViewSchema = z.union([
  z.strictObject({
    ...positivePurchaseView,
    status: z.literal('PREPARED_UNSENT'),
    nextAction: z.strictObject({ kind: z.literal('RESUME') }).optional(),
  }),
  z.strictObject({
    ...positivePurchaseView,
    status: z.literal('AWAITING_PROVIDER'),
    nextAction: z.strictObject({
      kind: z.literal('REDIRECT'),
      url: z.url({ protocol: /^https$/ }),
    }).optional(),
  }),
  z.strictObject({
    ...positivePurchaseView,
    status: z.enum([
      'DISPATCH_RESERVED',
      'UNKNOWN',
      'CLOSED_UNSENT',
      'CLOSED_UNPAID',
      'PURCHASED',
      'PAID_NOT_ISSUED',
    ]),
  }),
  z.strictObject({
    ...purchaseView,
    branch: z.literal('ZERO'),
    totalVnd: z.literal('0'),
    status: z.enum(['ZERO_ACCEPTED', 'CLOSED_UNPAID', 'PURCHASED']),
  }),
]);

export const PurchaseErrorSchema = z.strictObject({
  code: z.enum([
    'INVALID_INPUT',
    'INVALID_OPERATION_ID',
    'INVALID_AUTH_CLAIM',
    'SESSION_REVOKED',
    'AUTH_VERIFICATION_DEGRADED',
    'EMAIL_VERIFICATION_REQUIRED',
    'ACCOUNT_PENDING_CLOSURE',
    'ORDER_NOT_FOUND',
    'OPERATION_NOT_FOUND',
    'SEATS_UNAVAILABLE',
    'SHOWTIME_NOT_BOOKABLE',
    'HOLD_EXPIRED',
    'CONFIRMATION_ALREADY_BOUND',
    'ORDER_REVISION_CHANGED',
    'VOUCHER_UNAVAILABLE',
    'PURCHASE_LOCKED',
    'OPERATION_MISMATCH',
    'OPERATION_WINDOW_ELAPSED',
    'PAYMENT_OPTION_UNAVAILABLE',
    'AUDIT_SOURCE_UNAVAILABLE',
    'BOOKING_TEMPORARILY_UNAVAILABLE',
  ]),
});

export type PurchaseStartRequest = z.infer<typeof PurchaseStartRequestSchema>;
export type PurchaseResumeRequest = z.infer<typeof PurchaseResumeRequestSchema>;
export type PurchaseView = z.infer<typeof PurchaseViewSchema>;
export type PurchaseError = z.infer<typeof PurchaseErrorSchema>;
