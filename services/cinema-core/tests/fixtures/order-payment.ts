import { deepStrictEqual } from 'node:assert';
import { it, vi } from 'vitest';

type Branch = 'POSITIVE' | 'ZERO';
type AuditKind = 'ADMITTED' | 'DENIED' | 'FIRST_EGRESS_GRANTED' | 'TERMINAL';
type Outcome = 'PENDING' | 'UNKNOWN' | 'CLOSED_UNPAID' | 'PURCHASED' | 'PAID_NOT_ISSUED';

export const paymentIds = {
  owner: 'fixture-owner',
  otherOwner: 'fixture-other-owner',
  session: 'fixture-current-session',
  otherSession: 'fixture-other-session',
  orderId: 'fixture-order',
  holdId: 'fixture-hold',
  voucherId: 'fixture-voucher',
  purchaseRef: 'fixture-purchase',
  attemptRef: 'fixture-attempt',
  merchantRef: 'fixture-merchant-reference',
  operationId: '01a23b8f-a780-7000-8000-000000000001',
  confirmationId: '01a23b8f-a780-7000-8000-000000000002',
  secondOperationId: '01a23b8f-a780-7000-8000-000000000003',
  secondConfirmationId: '01a23b8f-a780-7000-8000-000000000004',
  thirdOperationId: '01a23b8f-a780-7000-8000-000000000005',
  thirdConfirmationId: '01a23b8f-a780-7000-8000-000000000006',
} as const;

export const paymentTimes = {
  now: '2026-12-03T11:00:00Z',
  holdExpiresAt: '2026-12-03T11:05:00Z',
  voucherExpiresAt: '2026-12-03T11:03:00Z',
  showtime: '2026-12-03T11:10:00Z',
  cleanupAfter: '2026-12-04T11:00:00Z',
} as const;

interface MerchantInput {
  purchaseRef: string;
  attemptRef: string;
  merchantRef: string;
  totalVnd: string;
}

interface ZeroHandoff {
  purchaseRef: string;
  orderId: string;
  revision: number;
  purchaseGeneration: number;
}

interface AuditObservation {
  kind: AuditKind;
  purchaseRef: string;
}

// Read stubs provide synthetic upstream inputs. Spies record calls issued by a
// test or future system under test. This harness never makes booking decisions.
export function createOrderPaymentFixture(branch: Branch) {
  let clock = Date.parse(paymentTimes.now);
  const order = {
    orderId: paymentIds.orderId,
    subject: paymentIds.owner,
    revision: 1,
    purchaseGeneration: 1,
    holdId: paymentIds.holdId,
    holdExpiresAt: paymentTimes.holdExpiresAt,
    showtime: paymentTimes.showtime,
    seatIds: ['fixture-sweetbox-left', 'fixture-sweetbox-right'],
    availableSeatIds: ['fixture-sweetbox-left', 'fixture-sweetbox-right'],
    comboEligible: true,
    discount: {
      kind: 'VOUCHER' as 'VOUCHER' | 'AUTOMATIC',
      voucherId: paymentIds.voucherId as string | null,
      voucherExpiresAt: paymentTimes.voucherExpiresAt as string | null,
      eligible: true,
    },
    showtimeStatus: 'BOOKABLE' as 'BOOKABLE' | 'CANCELLATION_PENDING' | 'CANCELLED',
    holdStatus: 'ACTIVE' as 'ACTIVE' | 'EXPIRED' | 'RELEASED' | 'CONSUMED',
    totalVnd: branch === 'POSITIVE' ? '85000' : '0',
    allocationVnd: branch === 'POSITIVE' ? ['30000', '35000', '20000'] : ['0', '0', '0'],
    publishedPriceVnd: '85000',
    snapshotDigest: 'fixture-confirmed-snapshot',
  };
  const confirmation = {
    operationId: paymentIds.operationId,
    confirmationId: paymentIds.confirmationId,
    expectedRevision: order.revision,
    expectedPurchaseGeneration: order.purchaseGeneration,
    snapshotDigest: order.snapshotDigest,
  };
  const counters = {
    recordAttempt: vi.fn<(attempt: MerchantInput) => void>(),
    grantEgress: vi.fn<(purchaseRef: string) => void>(),
    createMoMo: vi.fn<(input: MerchantInput) => void>(),
    publishVnpayUrl: vi.fn<(input: MerchantInput) => void>(),
    reconcileCollection: vi.fn<(merchantRef: string) => void>(),
    handoffZero: vi.fn<(input: ZeroHandoff) => void>(),
    recordAudit: vi.fn<(event: AuditObservation) => void>(),
  };
  return {
    clock: {
      now: () => new Date(clock).toISOString(),
      set: (instant: string) => { clock = Date.parse(instant); },
    },
    owner: {
      subject: paymentIds.owner, sid: paymentIds.session, sessionEpoch: 1, emailVerified: true,
      sessionRevoked: false, identityHealthy: true, accountPendingClosure: false,
    },
    otherOwner: { subject: paymentIds.otherOwner, sid: paymentIds.otherSession, sessionEpoch: 1, emailVerified: true },
    b01: { readOrder: vi.fn(() => structuredClone(order)) },
    b06: { readOutcome: vi.fn<() => Outcome>().mockReturnValue('PENDING'), handoffZero: counters.handoffZero },
    merchant: {
      verifiedOptions: [
        { channelOptionRef: 'fixture-momo-option', provider: 'MOMO', supportedAmountVnd: '85000' },
        { channelOptionRef: 'fixture-vnpay-option', provider: 'VNPAY', supportedAmountVnd: '85000' },
      ],
      lookup: vi.fn<() => 'NOT_FOUND' | 'UNKNOWN' | 'CONFIRMED'>().mockReturnValue('NOT_FOUND'),
      createMoMo: counters.createMoMo,
      publishVnpayUrl: counters.publishVnpayUrl,
      reconcileCollection: counters.reconcileCollection,
    },
    audit: counters.recordAudit,
    recordAttempt: counters.recordAttempt,
    grantEgress: counters.grantEgress,
    request: {
      positive: { ...confirmation, branch: 'POSITIVE', channelOptionRef: 'fixture-momo-option' } as const,
      zero: { ...confirmation, branch: 'ZERO', confirmZero: true } as const,
    },
    observeEffects: () => ({
      attempts: counters.recordAttempt.mock.calls.length,
      egressGrants: counters.grantEgress.mock.calls.length,
      momoCreates: counters.createMoMo.mock.calls.length,
      vnpayPublications: counters.publishVnpayUrl.mock.calls.length,
      collectionReconciliations: counters.reconcileCollection.mock.calls.length,
      zeroHandoffs: counters.handoffZero.mock.calls.length,
      auditEvents: counters.recordAudit.mock.calls.length,
    }),
  };
}

export const noPaymentEffects = {
  attempts: 0,
  egressGrants: 0,
  momoCreates: 0,
  vnpayPublications: 0,
  collectionReconciliations: 0,
  zeroHandoffs: 0,
  auditEvents: 0,
};

type Effects = typeof noPaymentEffects;
export const noCollectionEffects = {
  attempts: 0,
  egressGrants: 0,
  momoCreates: 0,
  vnpayPublications: 0,
  collectionReconciliations: 0,
} satisfies Partial<Effects>;

interface CoreObservation {
  outcomes: readonly string[];
  effects: Partial<Effects>;
  purchaseCount?: number;
  effectiveZeroHandoffs?: number;
  purchaseRef?: string;
  merchantRef?: string;
  holdExpiresAt?: string;
  totalVnd?: string;
  allocationVnd?: readonly string[];
  revision?: number;
  generation?: number;
  purchaseLocked?: boolean;
  attemptStillOpen?: boolean;
  voucherId?: string | null;
  voucherUses?: number;
  ticketsIssued?: number;
  availableProviders?: readonly string[];
  egressGrantsAfterSteps?: readonly number[];
  attemptsAfterSteps?: readonly number[];
  winningOperationId?: string;
  operationRefs?: Readonly<Record<string, string>>;
}

export interface PreparedPaymentCase {
  name: string;
  setup: string;
  actions: readonly string[];
  expected: CoreObservation;
}

export type ObservePaymentCase = (testCase: PreparedPaymentCase) => Promise<CoreObservation>;

// Future integration tests supply observations from the real system under test.
function assertPaymentCase(testCase: PreparedPaymentCase, actual: CoreObservation): void {
  for (const key of Object.keys(testCase.expected) as Array<keyof CoreObservation>) {
    if (key === 'effects') {
      for (const effect of Object.keys(testCase.expected.effects) as Array<keyof Effects>) {
        deepStrictEqual(actual.effects[effect], testCase.expected.effects[effect], effect);
      }
    } else {
      deepStrictEqual(actual[key], testCase.expected[key], key);
    }
  }
}

// Register only once a driver can exercise real Core commands and collect actual observations.
export function registerPaymentCases(cases: readonly PreparedPaymentCase[], observe: ObservePaymentCase): void {
  for (const testCase of cases) {
    it(testCase.name, async () => {
      assertPaymentCase(testCase, await observe(testCase));
    });
  }
}
