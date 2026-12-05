import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  PurchaseErrorSchema,
  PurchaseResumeRequestSchema,
  PurchaseStartRequestSchema,
  PurchaseViewSchema,
} from '../../src/booking/order-payment.ts';

// The approved B-01 handoff supplies an order revision and purchase generation.
// Its operation and confirmation IDs use UUIDv7, with admission enforced by Core.
const bookingHandoff = {
  orderId: 'fixture-order-1',
  revision: 2,
  purchaseGeneration: 1,
  holdStatus: 'ACTIVE',
  holdExpiresAt: '2026-12-03T11:05:00Z',
  serverTime: '2026-12-03T11:00:00Z',
  totalVnd: '85000',
} as const;

const start = {
  operationId: '019ad315-0000-7000-8000-000000000001',
  confirmationId: '019ad315-0000-7000-8000-000000000002',
  expectedRevision: bookingHandoff.revision,
  expectedPurchaseGeneration: bookingHandoff.purchaseGeneration,
  snapshotDigest: 'fixture-confirmed-snapshot',
};
const positive = { ...start, branch: 'POSITIVE', channelOptionRef: 'fixture-option' };
const zero = { ...start, branch: 'ZERO', confirmZero: true };
const view = {
  ...bookingHandoff,
  branch: 'POSITIVE',
  purchaseRef: 'fixture-purchase-1',
  status: 'PREPARED_UNSENT',
};

describe('B-05 isolated order-payment contracts (T008)', () => {
  it('accepts B-01 revision/generation and binds each branch to its own confirmation shape', () => {
    expect(PurchaseStartRequestSchema.parse(positive)).toEqual(positive);
    expect(PurchaseStartRequestSchema.parse(zero)).toEqual(zero);
    expect(PurchaseStartRequestSchema.safeParse({ ...zero, channelOptionRef: 'other' }).success).toBe(false);
    expect(PurchaseStartRequestSchema.safeParse({ ...positive, confirmZero: true }).success).toBe(false);
    expect(PurchaseStartRequestSchema.safeParse({ ...zero, confirmZero: false }).success).toBe(false);
  });

  it.each([
    ['amountVnd', '90000'],
    ['merchantId', 'client-merchant'],
    ['source', 'client-source'],
    ['returnUrl', 'https://example.test/return'],
    ['expectedRevision', -1],
    ['expectedPurchaseGeneration', 1.5],
    ['snapshotDigest', ''],
    ['operationId', '550e8400-e29b-41d4-a716-446655440000'],
    ['confirmationId', '550e8400-e29b-41d4-a716-446655440000'],
    ['channelOptionRef', ''],
  ])('rejects a disallowed or invalid start field %s', (key, value) => {
    expect(PurchaseStartRequestSchema.safeParse({ ...positive, [key]: value }).success).toBe(false);
  });

  it('limits POST resume to revision and generation of the purchase ref in the route', () => {
    const body = { expectedRevision: 2, expectedPurchaseGeneration: 1 };
    expect(PurchaseResumeRequestSchema.parse(body)).toEqual(body);
    for (const value of [
      { ...body, confirmationId: start.confirmationId },
      { ...body, channelOptionRef: 'replacement' },
      { ...body, amountVnd: '1' },
      { ...body, branch: 'ZERO' },
      { expectedRevision: 2 },
    ]) expect(PurchaseResumeRequestSchema.safeParse(value).success).toBe(false);
  });

  it.each(['0', '-1', '+1', '1.0', '1e3', ' 1', '01', '1\n', 85000])(
    'rejects %j as a POSITIVE VND wire amount',
    (totalVnd) => {
      expect(PurchaseViewSchema.safeParse({ ...view, totalVnd }).success).toBe(false);
    },
  );

  it.each(['2026-12-03T18:05:00+07:00', '2026-12-03T11:05Z', '2026-02-30T11:05:00Z'])(
    'rejects non-UTC or invalid RFC 3339 instant %s',
    (holdExpiresAt) => {
      expect(PurchaseViewSchema.safeParse({ ...view, holdExpiresAt }).success).toBe(false);
    },
  );

  it('keeps hold status separate from an unresolved payment or a verified Core outcome', () => {
    expect(PurchaseViewSchema.parse({
      ...view, status: 'UNKNOWN', holdStatus: 'EXPIRED', serverTime: '2026-12-03T11:05:01.124Z',
    }).status).toBe('UNKNOWN');
    expect(PurchaseViewSchema.parse({ ...view, status: 'PURCHASED' }).status).toBe('PURCHASED');
    expect(PurchaseViewSchema.safeParse({ ...view, status: 'UNKNOWN', nextAction: { kind: 'RESUME' } }).success).toBe(false);
  });

  it('admits only the appropriate public action for each recorded purchase state', () => {
    const redirect = { kind: 'REDIRECT', url: 'https://example.test/pay' };
    expect(PurchaseViewSchema.safeParse({ ...view, nextAction: { kind: 'RESUME' } }).success).toBe(true);
    expect(PurchaseViewSchema.safeParse({ ...view, nextAction: redirect }).success).toBe(false);
    expect(PurchaseViewSchema.safeParse({ ...view, status: 'AWAITING_PROVIDER', nextAction: redirect }).success).toBe(true);
    expect(PurchaseViewSchema.safeParse({
      ...view, status: 'AWAITING_PROVIDER', nextAction: { ...redirect, url: 'http://example.test/pay' },
    }).success).toBe(false);
  });

  it('accepts ZERO without merchant instructions or raw private data', () => {
    const zeroView = { ...view, branch: 'ZERO', totalVnd: '0', status: 'ZERO_ACCEPTED' };
    expect(PurchaseViewSchema.parse(zeroView)).toEqual(zeroView);
    for (const fields of [
      { totalVnd: '1' },
      { nextAction: { kind: 'RESUME' } },
      { paymentAttemptRef: 'attempt' },
      { voucherCode: 'raw-voucher' },
      { merchantSecret: 'raw-secret' },
      { signature: 'raw-signature' },
    ]) expect(PurchaseViewSchema.safeParse({ ...zeroView, ...fields }).success).toBe(false);
  });

  it('accepts B-01/B-05 public error codes and excludes private details', () => {
    for (const code of [
      'OPERATION_MISMATCH', 'CONFIRMATION_ALREADY_BOUND', 'ORDER_REVISION_CHANGED',
      'SESSION_REVOKED', 'AUTH_VERIFICATION_DEGRADED', 'HOLD_EXPIRED',
      'PAYMENT_OPTION_UNAVAILABLE', 'AUDIT_SOURCE_UNAVAILABLE',
    ]) expect(PurchaseErrorSchema.parse({ code })).toEqual({ code });
    expect(PurchaseErrorSchema.safeParse({ code: 'UNVERIFIED_PROVIDER_ERROR' }).success).toBe(false);
    expect(PurchaseErrorSchema.safeParse({ code: 'ORDER_NOT_FOUND', purchaseRef: 'private' }).success).toBe(false);
  });

  it('supports structural JSON Schema for isolated public wire validation', () => {
    for (const schema of [PurchaseStartRequestSchema, PurchaseResumeRequestSchema, PurchaseViewSchema, PurchaseErrorSchema]) {
      expect(z.toJSONSchema(schema, { target: 'draft-07' })).toHaveProperty('$schema');
    }
  });
});
