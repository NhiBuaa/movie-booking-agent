import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  AccountStatus,
  SessionMode,
  type AuthSnapshot,
  type BookingSnapshot,
  type OrderView,
  type QuoteView,
} from '@platform/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthSessionContext,
  type AuthSessionState,
} from '../src/features/auth/model/session-context.ts';
import { CoreBookingPanel } from '../src/features/booking/components/CoreBookingPanel.tsx';
import { PendingOrderView } from '../src/features/booking/components/PendingOrderView.tsx';
import {
  getOrCreatePersistentReleaseCommand,
  readLastBookingOperationRef,
  recordPendingCreateOperationRef,
} from '../src/features/booking/model/booking-session.ts';

const routerPushMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: routerPushMock,
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => '/booking/dune-part-two/seats',
}));

const SHOWTIME_ID = 'st-test-recovery-64';
const ALICE_ID = '01955000-0000-7000-8000-000000000101';
const ALICE_SID = '01955000-0000-7100-8000-000000000201';
const BOB_ID = '01955000-0000-7000-8000-000000000102';
const BOB_SID = '01955000-0000-7100-8000-000000000202';

function makeAuthSnapshot(userId: string, sessionId: string, name: string): AuthSnapshot {
  return {
    user: {
      id: userId,
      email: `${userId}@test.cinora.local`,
      name,
      emailVerified: true,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: sessionId,
      mode: SessionMode.STANDARD,
      expiresAt: '2026-12-30T10:00:00.000Z',
      absoluteExpiresAt: '2026-12-31T10:00:00.000Z',
    },
  };
}

function makeAuthCtx(
  status: 'authenticated' | 'unauthenticated' | 'loading',
  snapshot: AuthSnapshot | null
): AuthSessionState {
  return {
    status,
    snapshot,
    error: null,
    pendingLogout: false,
    lastErrorMessage: null,
    refresh: async () => snapshot,
    signIn: async () => snapshot!,
    logoutCurrent: async () => ({ state: 'SIGNED_OUT' as any, message: 'ok' }),
    retryLogout: async () => ({ state: 'SIGNED_OUT' as any, message: 'ok' }),
    recordActivity: async () => undefined,
  };
}

function makeSnapshot(seatA1Status: 'AVAILABLE' | 'HELD' = 'AVAILABLE'): BookingSnapshot {
  const futureT = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const futureCutoff = new Date(Date.now() + 115 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  return {
    showtimeId: SHOWTIME_ID,
    layoutVersion: 1,
    cinemaId: 'cinema-1',
    cinemaName: 'Cinora Đồng Khởi',
    auditoriumId: 'aud-1',
    auditoriumName: 'Phòng 1',
    totalSeats: 2,
    availableSeats: seatA1Status === 'AVAILABLE' ? 2 : 1,
    saleStatus: 'ACTIVE',
    showtimeStartsAtUtc: futureT,
    saleCutoffAtUtc: futureCutoff,
    serverTime: nowIso,
    pricingVersion: 'pv1',
    comboMenuVersion: 'cv1',
    admissionPolicy: {
      version: 1,
      ageRating: 'T18',
      childCurfewNotice: 'Không dành cho trẻ em.',
      idRequirementNotice: 'Mang CCCD.',
      acknowledgmentRequiredText: 'Tôi xác nhận đủ điều kiện độ tuổi nhóm xem phim.',
    },
    seatPricingUnits: [
      { unitId: 'u-A1', kind: 'SEAT', seatIds: ['A1'], displayPriceVnd: '100000', discountable: true },
      { unitId: 'u-A2', kind: 'SEAT', seatIds: ['A2'], displayPriceVnd: '100000', discountable: true },
    ],
    seats: [
      {
        seatId: 'A1',
        row: 'A',
        col: 1,
        label: 'A1',
        seatType: 'standard',
        pairId: null,
        pricingUnitId: 'u-A1',
        status: seatA1Status,
      },
      {
        seatId: 'A2',
        row: 'A',
        col: 2,
        label: 'A2',
        seatType: 'standard',
        pairId: null,
        pricingUnitId: 'u-A2',
        status: 'AVAILABLE',
      },
    ],
    comboOffers: [],
  };
}

function makeQuote(): QuoteView {
  return {
    quoteId: 'q_recovery_1',
    quoteVersion: 1,
    kind: 'CREATE',
    showtimeId: SHOWTIME_ID,
    orderId: null,
    holdId: null,
    baseRevision: null,
    canonicalDigest: 'digest-recovery-1',
    seatIds: ['A1'],
    comboSelections: [],
    appliedVoucherRef: null,
    voucherStatus: 'NONE',
    voucherNotice: null,
    admissionPolicy: {
      version: 1,
      ageRating: 'T18',
      childCurfewNotice: 'Không dành cho trẻ em.',
      idRequirementNotice: 'Mang CCCD.',
      acknowledgmentRequiredText: 'Tôi xác nhận đủ điều kiện độ tuổi nhóm xem phim.',
    },
    totalBaseVnd: '100000',
    totalAutoDiscountVnd: '0',
    totalVoucherDiscountVnd: '0',
    totalPayableVnd: '100000',
    lines: [
      {
        lineId: 'l1',
        lineKind: 'TICKET',
        refId: 'A1',
        label: 'Ghế Thường A1',
        seatIds: ['A1'],
        unitKind: 'SEAT',
        quantity: 1,
        baseAmountVnd: '100000',
        autoDiscountVnd: '0',
        autoDiscountCampaignId: null,
        voucherDiscountVnd: '0',
        finalAmountVnd: '100000',
      },
    ],
    betterWithoutVoucherAlternative: null,
    status: 'ACTIVE',
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    serverTime: new Date().toISOString(),
    requiresExplicitConfirmation: true,
  };
}

function makeOrder(orderId = 'ord_recovery_1', status: 'OPEN' | 'RELEASED' = 'OPEN'): OrderView {
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + 300_000).toISOString();
  return {
    orderId,
    showtimeId: SHOWTIME_ID,
    currentRevision: 1,
    purchaseGeneration: 1,
    orderStatus: status,
    holdId: 'hold_recovery_1',
    holdStatus: status === 'RELEASED' ? 'RELEASED' : 'ACTIVE',
    holdExpiresAt: expiresIso,
    serverTime: nowIso,
    totalBaseVnd: '100000',
    totalDiscountVnd: '0',
    totalPayableVnd: '100000',
    branch: 'POSITIVE',
    admissionPolicySnapshot: {
      version: 1,
      ageRating: 'T18',
      childCurfewNotice: 'Không dành cho trẻ em.',
      idRequirementNotice: 'Mang CCCD.',
      acknowledgmentRequiredText: 'Tôi xác nhận đủ điều kiện độ tuổi nhóm xem phim.',
    },
    confirmedAdmissionGroupAck: true,
    lines: makeQuote().lines,
    voucherReservation: null,
    activePurchaseOperationRef: null,
    revisionCreatedAt: nowIso,
  };
}

describe('PR-38-R07 & PR-38-R08 — Web Unresolved Operation Recovery, Reload Safety, Auth Switching & Protected State Purge', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    routerPushMock.mockReset();
    vi.stubGlobal(
      'EventSource',
      class MockEventSource {
        addEventListener() {}
        close() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('PR-38-R07 (CREATE): recovers lost pre-commit POST after snapshot refresh, draft change & full remount using exact original IDs', async () => {
    const aliceSnap = makeAuthSnapshot(ALICE_ID, ALICE_SID, 'Alice');
    const postedPayloads: Array<{ operationId: string; confirmationId: string; quoteId: string }> = [];
    let snapshotState: 'AVAILABLE' | 'HELD' = 'AVAILABLE';
    let postAttempt = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/snapshot')) {
        return Response.json(makeSnapshot(snapshotState), { status: 200 });
      }
      if (url.endsWith('/me/active-hold')) {
        return Response.json({ hasActiveHold: false, order: null, serverTime: new Date().toISOString() }, { status: 200 });
      }
      if (url.endsWith('/quotes') && init?.method === 'POST') {
        return Response.json(makeQuote(), { status: 200 });
      }
      if (url === '/api/booking/v1/orders' && init?.method === 'POST') {
        postAttempt += 1;
        const parsedBody = JSON.parse(String(init.body));
        postedPayloads.push(parsedBody);
        if (postAttempt === 1) {
          throw new TypeError('Simulated network drop before response');
        }
        return Response.json(makeOrder('ord_recovered_precommit'), { status: 201 });
      }
      if (url.startsWith('/api/booking/v1/operations/CREATE_ORDER/')) {
        return Response.json(
          {
            code: 'OPERATION_NOT_FOUND',
            message: 'Chưa tìm thấy kết quả lệnh.',
            httpStatus: 404,
            retryable: false,
            nextAction: 'RETRY_LATER',
            operationRef: null,
            serverTime: new Date().toISOString(),
          },
          { status: 404 }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const authCtx = makeAuthCtx('authenticated', aliceSnap);
    const view1 = render(
      <AuthSessionContext.Provider value={authCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /A1/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /A1/ }));
    fireEvent.click(screen.getByRole('button', { name: /Tính báo giá giữ vé/i }));
    await waitFor(() => expect(screen.getByTestId('core-quote-card')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i }));

    await waitFor(() => expect(screen.getByTestId('unresolved-create-banner')).toBeInTheDocument());
    expect(postedPayloads).toHaveLength(1);
    const firstOpId = postedPayloads[0]!.operationId;
    const firstConfId = postedPayloads[0]!.confirmationId;

    // Even if snapshot changes & seat A1 becomes unavailable (altering draft), unresolved op banner persists!
    snapshotState = 'HELD';
    fireEvent.click(screen.getByRole('button', { name: /Làm mới sơ đồ/i }));
    await waitFor(() => {
      expect(screen.getByTestId('unresolved-create-banner')).toHaveTextContent(firstOpId);
    });

    // Unmount and remount (full reload simulation) -> automatically polls GET /operations/CREATE_ORDER/:firstOpId first!
    view1.unmount();
    render(
      <AuthSessionContext.Provider value={authCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Thử lại bằng đúng mã lệnh gốc/i })).toBeInTheDocument();
    });

    // Retry reuses EXACT SAME (operationId, confirmationId, quoteId) without creating replacement operation
    fireEvent.click(screen.getByRole('button', { name: /Thử lại bằng đúng mã lệnh gốc/i }));
    await waitFor(() => {
      expect(routerPushMock).toHaveBeenCalledWith('/booking/orders/ord_recovered_precommit');
    });
    expect(postedPayloads).toHaveLength(2);
    expect(postedPayloads[1]!.operationId).toBe(firstOpId);
    expect(postedPayloads[1]!.confirmationId).toBe(firstConfId);
    expect(postedPayloads[1]!.quoteId).toBe('q_recovery_1');
  });

  it('PR-38-R07 (CREATE): recovers post-commit response loss via SUCCEEDED lookup on reload and prevents replacement during PROCESSING', async () => {
    const aliceSnap = makeAuthSnapshot(ALICE_ID, ALICE_SID, 'Alice');
    let opLookupState: 'PROCESSING' | 'SUCCEEDED' = 'PROCESSING';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/snapshot')) return Response.json(makeSnapshot(), { status: 200 });
      if (url.endsWith('/me/active-hold')) {
        return Response.json({ hasActiveHold: false, order: null, serverTime: new Date().toISOString() }, { status: 200 });
      }
      if (url.endsWith('/quotes')) return Response.json(makeQuote(), { status: 200 });
      if (url === '/api/booking/v1/orders' && init?.method === 'POST') {
        const opId = JSON.parse(String(init.body)).operationId;
        const now = new Date().toISOString();
        return Response.json(
          {
            operationType: 'CREATE_ORDER',
            operationId: opId,
            state: 'PROCESSING',
            httpStatus: 202,
            errorCode: null,
            errorMessage: null,
            orderId: null,
            holdId: null,
            orderRevision: null,
            currentOrderRef: null,
            createdAt: now,
            updatedAt: now,
          },
          { status: 202 }
        );
      }
      if (url.startsWith('/api/booking/v1/operations/CREATE_ORDER/')) {
        const opId = url.split('/').pop()!;
        const now = new Date().toISOString();
        return Response.json(
          {
            operationType: 'CREATE_ORDER',
            operationId: opId,
            state: opLookupState,
            httpStatus: opLookupState === 'SUCCEEDED' ? 201 : 202,
            errorCode: null,
            errorMessage: null,
            orderId: opLookupState === 'SUCCEEDED' ? 'ord_after_commit_ok' : null,
            holdId: opLookupState === 'SUCCEEDED' ? 'hold_recovery_1' : null,
            orderRevision: opLookupState === 'SUCCEEDED' ? 1 : null,
            currentOrderRef:
              opLookupState === 'SUCCEEDED'
                ? { orderId: 'ord_after_commit_ok', revision: 1, purchaseGeneration: 1 }
                : null,
            createdAt: now,
            updatedAt: now,
          },
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const authCtx = makeAuthCtx('authenticated', aliceSnap);
    const v = render(
      <AuthSessionContext.Provider value={authCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /A1/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /A1/ }));
    fireEvent.click(screen.getByRole('button', { name: /Tính báo giá giữ vé/i }));
    await waitFor(() => expect(screen.getByTestId('core-quote-card')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i }));

    await waitFor(() => expect(screen.getByTestId('unresolved-create-banner')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Thử lại bằng đúng mã lệnh gốc/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i })).toBeDisabled();

    // Reload after Core commits -> automatically resolves & navigates without duplicate POST
    opLookupState = 'SUCCEEDED';
    v.unmount();
    render(
      <AuthSessionContext.Provider value={authCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => {
      expect(routerPushMock).toHaveBeenCalledWith('/booking/orders/ord_after_commit_ok');
    });
  });

  it('PR-38-R07 & R08: isolates operation refs by account/session, persists RELEASE opId across reload, purges PendingOrder on 401/403 denial, and ignores stale in-flight fetches', async () => {
    const aliceSnap = makeAuthSnapshot(ALICE_ID, ALICE_SID, 'Alice');
    const bobSnap = makeAuthSnapshot(BOB_ID, BOB_SID, 'Bob');

    // Account A writes scoped op ref; Account B MUST NOT read Alice's op ref
    recordPendingCreateOperationRef('RELEASE_ORDER', '01955000-0000-7000-8000-000000007777', 'ord_alice', {
      subjectUserId: ALICE_ID,
      sessionId: ALICE_SID,
      orderId: 'ord_alice',
    });
    expect(readLastBookingOperationRef({ subjectUserId: BOB_ID, sessionId: BOB_SID, orderId: 'ord_alice' })).toBeNull();
    expect(readLastBookingOperationRef({ subjectUserId: null, sessionId: null })).toBeNull();

    // PendingOrderView RELEASE persistence across remount
    const releaseOpIds: string[] = [];
    let releaseAttempt = 0;
    let getOrderMode: 'OPEN' | 'RELEASED' | 'REVOKED_401' | 'FORBIDDEN_403' | 'SLOW_ALICE' = 'OPEN';
    let releaseSlowFetch!: (r: Response) => void;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/booking/v1/orders/ord_recovery_1') {
        if (getOrderMode === 'REVOKED_401') {
          return Response.json(
            {
              code: 'SESSION_REVOKED',
              message: 'Phiên đăng nhập đã bị thu hồi.',
              httpStatus: 401,
              retryable: false,
              nextAction: 'SIGN_IN',
              operationRef: null,
              serverTime: new Date().toISOString(),
            },
            { status: 401 }
          );
        }
        if (getOrderMode === 'FORBIDDEN_403') {
          return Response.json(
            {
              code: 'RESOURCE_FORBIDDEN',
              message: 'Bạn không có quyền xem đơn này.',
              httpStatus: 403,
              retryable: false,
              nextAction: 'NONE',
              operationRef: null,
              serverTime: new Date().toISOString(),
            },
            { status: 403 }
          );
        }
        if (getOrderMode === 'SLOW_ALICE') {
          return await new Promise<Response>((resolve) => {
            releaseSlowFetch = resolve;
          });
        }
        return Response.json(makeOrder('ord_recovery_1', getOrderMode), { status: 200 });
      }
      if (url === '/api/booking/v1/orders/ord_recovery_1/release' && init?.method === 'POST') {
        releaseAttempt += 1;
        const body = JSON.parse(String(init.body));
        releaseOpIds.push(body.operationId);
        if (releaseAttempt === 1) {
          throw new TypeError('Simulated network drop on release');
        }
        getOrderMode = 'RELEASED';
        return Response.json(
          {
            operationId: body.operationId,
            orderId: 'ord_recovery_1',
            holdId: 'hold_recovery_1',
            holdStatus: 'RELEASED',
            orderStatus: 'RELEASED',
            releasedAt: new Date().toISOString(),
            serverTime: new Date().toISOString(),
          },
          { status: 200 }
        );
      }
      if (url.startsWith('/api/booking/v1/operations/RELEASE_ORDER/')) {
        return Response.json(
          {
            code: 'OPERATION_NOT_FOUND',
            message: 'Chưa thấy lệnh hủy.',
            httpStatus: 404,
            retryable: false,
            nextAction: 'RETRY_LATER',
            operationRef: null,
            serverTime: new Date().toISOString(),
          },
          { status: 404 }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const aliceCtx = makeAuthCtx('authenticated', aliceSnap);
    const { rerender, unmount } = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_recovery_1" />
      </AuthSessionContext.Provider>
    );

    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());

    // First release attempt loses response -> opId persisted
    fireEvent.click(screen.getByRole('button', { name: /Hủy giữ chỗ/i }));
    await waitFor(() => expect(screen.getByTestId('unresolved-release-banner')).toBeInTheDocument());
    expect(releaseOpIds).toHaveLength(1);
    const savedOpId = releaseOpIds[0]!;

    // Reload PendingOrderView -> restores SAME releaseOpId, retries with SAME releaseOpId!
    unmount();
    const viewReloaded = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_recovery_1" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('unresolved-release-banner')).toHaveTextContent(savedOpId));

    fireEvent.click(screen.getByRole('button', { name: /Gửi lại đúng mã hủy gốc/i }));
    await waitFor(() => expect(screen.getByText(/Đã hủy giữ chỗ/i)).toBeInTheDocument());
    expect(releaseOpIds).toEqual([savedOpId, savedOpId]);

    // R08: subsequent 401 SESSION_REVOKED immediately purges displayed order from DOM!
    getOrderMode = 'REVOKED_401';
    fireEvent.click(screen.getByRole('button', { name: /Đồng bộ trạng thái Core/i }));
    await waitFor(() => expect(screen.getByTestId('pending-order-error-banner')).toBeInTheDocument());
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();
    expect(screen.getByRole('link', { name: /Đăng nhập lại/i })).toBeInTheDocument();

    // Verify 403 also clears stale order & slow in-flight fetch on account switch does not leak Alice's order to Bob!
    getOrderMode = 'SLOW_ALICE';
    viewReloaded.rerender(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_recovery_1" />
      </AuthSessionContext.Provider>
    );
    // While Alice slow request is in-flight, switch immediately to Bob (whose fetch gets FORBIDDEN_403)
    getOrderMode = 'FORBIDDEN_403';
    viewReloaded.rerender(
      <AuthSessionContext.Provider value={makeAuthCtx('authenticated', bobSnap)}>
        <PendingOrderView orderId="ord_recovery_1" />
      </AuthSessionContext.Provider>
    );
    // Resolve late Alice response AFTER switch -> MUST NOT render Alice's order!
    await act(async () => {
      releaseSlowFetch?.(Response.json(makeOrder('ord_recovery_1', 'OPEN'), { status: 200 }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('pending-order-error-banner')).toHaveTextContent(/RESOURCE_FORBIDDEN/);
    });
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();

    // Ensure getOrCreatePersistentReleaseCommand never leaks across accounts
    const aliceRel = getOrCreatePersistentReleaseCommand({
      subjectUserId: ALICE_ID,
      sessionId: ALICE_SID,
      orderId: 'ord_x',
      baseRevision: 1,
      holdId: 'h_x',
    });
    const bobRel = getOrCreatePersistentReleaseCommand({
      subjectUserId: BOB_ID,
      sessionId: BOB_SID,
      orderId: 'ord_x',
      baseRevision: 1,
      holdId: 'h_x',
    });
    expect(aliceRel.operationId).not.toBe(bobRel.operationId);
  });

  it('PR-38-R07 (CoreBookingPanel): ignores delayed POST/lookup across account switch, drops out-of-order op responses, survives auth loss, and preserves op across ambiguous COMMIT + 401/403/503', async () => {
    const aliceSnap = makeAuthSnapshot(ALICE_ID, ALICE_SID, 'Alice');
    const bobSnap = makeAuthSnapshot(BOB_ID, BOB_SID, 'Bob');
    const aliceCtx = makeAuthCtx('authenticated', aliceSnap);
    const bobCtx = makeAuthCtx('authenticated', bobSnap);

    // 1. Delayed POST /orders resolves 201 AFTER switching from Alice to Bob -> MUST NOT call router.push or leak state to Bob
    let resolveDelayedPost!: (res: Response) => void;
    let resolveDelayedLookup!: (res: Response) => void;
    let mode: 'DELAY_POST' | 'NORMAL_BOB' | 'AMBIGUOUS_THEN_DENY' | 'OUT_OF_ORDER' = 'DELAY_POST';
    let opCallCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/snapshot')) return Response.json(makeSnapshot(), { status: 200 });
      if (url.endsWith('/me/active-hold')) {
        return Response.json({ hasActiveHold: false, order: null, serverTime: new Date().toISOString() }, { status: 200 });
      }
      if (url.endsWith('/quotes')) return Response.json(makeQuote(), { status: 200 });
      if (url === '/api/booking/v1/orders' && init?.method === 'POST') {
        if (mode === 'DELAY_POST') {
          return await new Promise<Response>((r) => {
            resolveDelayedPost = r;
          });
        }
        const opId = JSON.parse(String(init.body)).operationId;
        return Response.json(
          {
            code: 'BOOKING_TEMPORARILY_UNAVAILABLE',
            message: 'COMMIT chưa rõ kết quả.',
            httpStatus: 503,
            retryable: true,
            nextAction: 'POLL_OPERATION',
            operationRef: { operationType: 'CREATE_ORDER', operationId: opId, href: `/api/v1/booking/operations/CREATE_ORDER/${opId}` },
            serverTime: new Date().toISOString(),
          },
          { status: 503 }
        );
      }
      if (url.startsWith('/api/booking/v1/operations/CREATE_ORDER/')) {
        const opId = url.split('/').pop()!;
        const now = new Date().toISOString();
        opCallCount += 1;
        if (mode === 'NORMAL_BOB') {
          return await new Promise<Response>((r) => {
            resolveDelayedLookup = r;
          });
        }
        if (mode === 'AMBIGUOUS_THEN_DENY') {
          // Malformed / HTML 401 or JSON 401 on lookup after ambiguous 503 COMMIT
          return new Response('<html>401 Unauthorized</html>', { status: 401 });
        }
        if (mode === 'OUT_OF_ORDER') {
          if (opCallCount === 1) {
            return await new Promise<Response>((r) => {
              resolveDelayedLookup = r;
            });
          }
          return Response.json(
            {
              operationType: 'CREATE_ORDER',
              operationId: opId,
              state: 'REJECTED',
              httpStatus: 409,
              errorCode: 'SEATS_UNAVAILABLE',
              errorMessage: 'Ghế đã hết ở lần kiểm mới nhất.',
              orderId: null,
              holdId: null,
              orderRevision: null,
              currentOrderRef: null,
              createdAt: now,
              updatedAt: now,
            },
            { status: 200 }
          );
        }
        return Response.json({ code: 'OPERATION_NOT_FOUND', message: '404', httpStatus: 404, retryable: false, nextAction: 'RETRY_LATER', operationRef: null, serverTime: now }, { status: 404 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const view = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /A1/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /A1/ }));
    fireEvent.click(screen.getByRole('button', { name: /Tính báo giá giữ vé/i }));
    await waitFor(() => expect(screen.getByTestId('core-quote-card')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i }));

    await waitFor(() => expect(screen.getByTestId('unresolved-create-banner')).toBeInTheDocument());
    const aliceOpId = screen.getByTestId('unresolved-create-banner').textContent!;

    // Switch account immediately to Bob BEFORE Alice's POST settles
    mode = 'NORMAL_BOB';
    view.rerender(
      <AuthSessionContext.Provider value={bobCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    // Synchronous render isolation: Bob sees zero Alice unresolved banner!
    expect(screen.queryByTestId('unresolved-create-banner')).toBeNull();
    expect(screen.queryByTestId('core-quote-card')).toBeNull();

    // Settle delayed Alice POST with 201 -> MUST NOT route Bob to Alice's order!
    await act(async () => {
      resolveDelayedPost(Response.json(makeOrder('ord_alice_delayed'), { status: 201 }));
    });
    expect(routerPushMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('unresolved-create-banner')).toBeNull();

    // Verify Alice's unresolved record STILL exists in Alice's sessionStorage, trigger Alice lookup then switch away to Bob before lookup returns!
    view.rerender(
      <AuthSessionContext.Provider value={aliceCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('unresolved-create-banner')).toBeInTheDocument());
    view.rerender(
      <AuthSessionContext.Provider value={bobCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    await act(async () => {
      const now = new Date().toISOString();
      resolveDelayedLookup(
        Response.json(
          {
            operationType: 'CREATE_ORDER',
            operationId: '01955000-0000-7000-8000-000000000999',
            state: 'SUCCEEDED',
            httpStatus: 201,
            errorCode: null,
            errorMessage: null,
            orderId: 'ord_alice_lookup_leak',
            holdId: 'hold_x',
            orderRevision: 1,
            currentOrderRef: { orderId: 'ord_alice_lookup_leak', revision: 1, purchaseGeneration: 1 },
            createdAt: now,
            updatedAt: now,
          },
          { status: 200 }
        )
      );
    });
    expect(routerPushMock).not.toHaveBeenCalled();

    // 2. Ambiguous 503 COMMIT followed by non-JSON 401 auth denial preserves exact original opId + sign-in recovery,
    // AND temporarily dropping to unauthenticated then restoring Alice resumes SAME opId cleanly!
    view.unmount();
    window.sessionStorage.clear();
    mode = 'AMBIGUOUS_THEN_DENY';

    const v2 = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /A1/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /A1/ }));
    fireEvent.click(screen.getByRole('button', { name: /Tính báo giá giữ vé/i }));
    await waitFor(() => expect(screen.getByTestId('core-quote-card')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Xác nhận đặt đơn chờ mua/i }));

    await waitFor(() => {
      expect(screen.getByTestId('core-booking-alert')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Đăng nhập lại/i })).toBeInTheDocument();
    });
    // Exact unresolved command MUST NOT be cleared as REJECTED!
    expect(screen.getByTestId('unresolved-create-banner')).toBeInTheDocument();
    const preservedOpBanner = screen.getByTestId('unresolved-create-banner').textContent!;

    // Simulate auth loss -> restore Alice -> SAME unresolved opId is restored automatically
    v2.rerender(
      <AuthSessionContext.Provider value={makeAuthCtx('unauthenticated', null)}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    expect(screen.queryByTestId('unresolved-create-banner')).toBeNull();
    v2.rerender(
      <AuthSessionContext.Provider value={aliceCtx}>
        <CoreBookingPanel movieId="dune-part-two" showtimeId={SHOWTIME_ID} />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('unresolved-create-banner')).toHaveTextContent(aliceOpId ? /Lệnh giữ chỗ/ : /Lệnh giữ chỗ/));
    expect(screen.getByTestId('unresolved-create-banner').textContent).toBe(preservedOpBanner);

    // 3. Out-of-order op lookup responses: Poll #1 (slow PROCESSING) MUST NOT overwrite Poll #2 (fast REJECTED)
    opCallCount = 0;
    mode = 'OUT_OF_ORDER';
    fireEvent.click(screen.getByRole('button', { name: /Tra cứu kết quả lệnh gốc/i }));
    fireEvent.click(screen.getByRole('button', { name: /Tra cứu kết quả lệnh gốc/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('unresolved-create-banner')).toBeNull();
      expect(screen.getByTestId('core-booking-alert')).toHaveTextContent(/SEATS_UNAVAILABLE|hết/i);
    });
    await act(async () => {
      const now = new Date().toISOString();
      resolveDelayedLookup(
        Response.json(
          {
            operationType: 'CREATE_ORDER',
            operationId: '01955000-0000-7000-8000-000000000998',
            state: 'PROCESSING',
            httpStatus: 202,
            errorCode: null,
            errorMessage: null,
            orderId: null,
            holdId: null,
            orderRevision: null,
            currentOrderRef: null,
            createdAt: now,
            updatedAt: now,
          },
          { status: 200 }
        )
      );
    });
    // Late PROCESSING MUST NOT overwrite resolved alert or re-create unresolved banner
    expect(screen.queryByTestId('unresolved-create-banner')).toBeNull();
    expect(screen.getByTestId('core-booking-alert')).toHaveTextContent(/hết|SEATS_UNAVAILABLE/i);
  });

  it('PR-38-R08 (PendingOrderView): enforces render-time isolation, purges state on malformed 401/403/404 and 503 DEGRADED while keeping R07 release recovery', async () => {
    const aliceSnap = makeAuthSnapshot(ALICE_ID, ALICE_SID, 'Alice');
    const bobSnap = makeAuthSnapshot(BOB_ID, BOB_SID, 'Bob');
    const aliceCtx = makeAuthCtx('authenticated', aliceSnap);
    const bobCtx = makeAuthCtx('authenticated', bobSnap);

    // Seed unresolved RELEASE_ORDER for Alice so we can prove it is preserved across 401/403/503 auth/degraded denials
    const persistedAliceRelease = getOrCreatePersistentReleaseCommand({
      subjectUserId: ALICE_ID,
      sessionId: ALICE_SID,
      orderId: 'ord_r08',
      baseRevision: 1,
      holdId: 'hold_r08',
    });

    let getBehavior: 'OPEN' | 'MALFORMED_401' | 'MALFORMED_403' | 'DEGRADED_503' | 'SLOW_RELEASE_ALICE' = 'OPEN';
    let resolveSlowRelease!: (r: Response) => void;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/booking/v1/orders/ord_r08') {
        if (getBehavior === 'MALFORMED_401') {
          return new Response('<<<not-json-401>>>', { status: 401 });
        }
        if (getBehavior === 'MALFORMED_403') {
          return new Response('', { status: 403 });
        }
        if (getBehavior === 'DEGRADED_503') {
          return Response.json(
            {
              code: 'AUTH_VERIFICATION_DEGRADED',
              message: 'Hệ thống xác thực phiên đang tạm gián đoạn.',
              httpStatus: 503,
              retryable: true,
              nextAction: 'RETRY_LATER',
              operationRef: null,
              serverTime: new Date().toISOString(),
            },
            { status: 503 }
          );
        }
        return Response.json(makeOrder('ord_r08', 'OPEN'), { status: 200 });
      }
      if (url === '/api/booking/v1/orders/ord_r08/release' && init?.method === 'POST') {
        if (getBehavior === 'SLOW_RELEASE_ALICE') {
          return await new Promise<Response>((r) => {
            resolveSlowRelease = r;
          });
        }
        return Response.json(
          { code: 'ORDER_NOT_FOUND', message: '404', httpStatus: 404, retryable: false, nextAction: 'NONE', operationRef: null, serverTime: new Date().toISOString() },
          { status: 404 }
        );
      }
      if (url.startsWith('/api/booking/v1/operations/RELEASE_ORDER/')) {
        return new Response('<html>503 Degraded</html>', { status: 503 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const view = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());

    // 1. Synchronous render-time isolation: switching to Bob immediately hides Alice's order on the VERY transition render!
    view.rerender(
      <AuthSessionContext.Provider value={bobCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();

    // Switch to Alice again and reload cleanly
    view.rerender(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());

    // 2. Malformed 401 while order is currently displayed MUST immediately purge protected order view AND show Sign In!
    getBehavior = 'MALFORMED_401';
    fireEvent.click(screen.getByRole('button', { name: /Đồng bộ trạng thái Core/i }));
    await waitFor(() => {
      expect(screen.getByTestId('pending-order-error-banner')).toHaveTextContent(/SESSION_REVOKED/);
    });
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();
    expect(screen.getByRole('link', { name: /Đăng nhập lại/i })).toBeInTheDocument();

    // Reload Alice's order again, then hit malformed empty 403 -> purges protected state immediately!
    getBehavior = 'OPEN';
    view.unmount();
    const view2 = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());
    getBehavior = 'MALFORMED_403';
    fireEvent.click(screen.getByRole('button', { name: /Đồng bộ trạng thái Core/i }));
    await waitFor(() => {
      expect(screen.getByTestId('pending-order-error-banner')).toHaveTextContent(/RESOURCE_FORBIDDEN/);
    });
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();

    // 3. 503 AUTH_VERIFICATION_DEGRADED purges previously displayed protected order view + renders retry, while R07 release opId survives!
    getBehavior = 'OPEN';
    view2.unmount();
    const view3 = render(
      <AuthSessionContext.Provider value={aliceCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());
    getBehavior = 'DEGRADED_503';
    fireEvent.click(screen.getByRole('button', { name: /Đồng bộ trạng thái Core/i }));
    await waitFor(() => {
      expect(screen.getByTestId('pending-order-error-banner')).toHaveTextContent(/AUTH_VERIFICATION_DEGRADED/);
    });
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();
    expect(screen.getByRole('button', { name: /Thử đồng bộ lại/i })).toBeInTheDocument();

    // Verify Alice's release opId is STILL preserved across 401/403/503!
    const stillPersisted = getOrCreatePersistentReleaseCommand({
      subjectUserId: ALICE_ID,
      sessionId: ALICE_SID,
      orderId: 'ord_r08',
      baseRevision: 1,
      holdId: 'hold_r08',
    });
    expect(stillPersisted.operationId).toBe(persistedAliceRelease.operationId);

    // 4. Slow POST /release initiated by Alice finishes AFTER switching to unauthenticated -> ignored cleanly!
    getBehavior = 'OPEN';
    view3.rerender(
      <AuthSessionContext.Provider value={bobCtx}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await waitFor(() => expect(screen.getByTestId('core-pending-order-view')).toBeInTheDocument());
    getBehavior = 'SLOW_RELEASE_ALICE';
    fireEvent.click(screen.getByRole('button', { name: /Hủy giữ chỗ/i }));
    view3.rerender(
      <AuthSessionContext.Provider value={makeAuthCtx('unauthenticated', null)}>
        <PendingOrderView orderId="ord_r08" />
      </AuthSessionContext.Provider>
    );
    await act(async () => {
      resolveSlowRelease?.(new Response('not-json', { status: 404 }));
    });
    expect(screen.queryByTestId('core-pending-order-view')).toBeNull();
  });
});
