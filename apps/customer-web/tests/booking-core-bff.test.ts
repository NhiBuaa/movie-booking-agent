// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccountStatus,
  BookingApiErrorSchema,
  BookingSnapshotSchema,
  OrderViewSchema,
  QuoteViewSchema,
  SessionMode,
  type AuthSnapshot,
} from '@platform/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type NextRouteHandler = (
  request: Request,
  context: { params: Promise<{ path: string[] }> }
) => Promise<Response>;

interface BookingBffRouteModule {
  GET: NextRouteHandler;
  POST: NextRouteHandler;
}

interface BookingSessionModule {
  createEmptyBookingSessionState: (scope: {
    subjectUserId: string | null;
    sessionId: string | null;
    showtimeId: string;
  }) => {
    subjectUserId: string | null;
    sessionId: string | null;
    showtimeId: string;
    selectedSeatIds: string[];
    quote: unknown | null;
    pendingOperationId: string | null;
    pendingConfirmationId: string | null;
  };
  applySeatDraftChange: (state: any, seatIds: string[]) => any;
  beginCreateOrderAttempt: (state: any, quote: any) => {
    nextState: any;
    operationId: string;
    confirmationId: string;
    blockedByUnresolved?: boolean;
  };
  markCreateCommandUnresolved: (
    state: any,
    lifecycle: 'UNRESOLVED' | 'PROCESSING' | 'RETRYABLE_SAME_OP',
    options?: { lookupNotFoundCount?: number; lastErrorMessage?: string | null }
  ) => any;
  recordPendingCreateOperationRef: (
    opType: 'CREATE_ORDER' | 'RELEASE_ORDER',
    opId: string,
    orderId: string | null | undefined,
    scope: { subjectUserId: string | null; sessionId: string | null; showtimeId?: string | null; orderId?: string | null }
  ) => void;
  readLastBookingOperationRef: (scope: {
    subjectUserId: string | null;
    sessionId: string | null;
    orderId?: string | null;
  }) => { operationType: string; operationId: string; orderId: string | null } | null;
  syncBookingSessionAuthScope: (state: any, scope: { subjectUserId: string | null; sessionId: string | null }) => any;
}

async function loadBffRouteOrFailPending(): Promise<BookingBffRouteModule> {
  try {
    const modPath = '../src/app/api/booking/v1/[...path]/route.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<BookingBffRouteModule>;
    if (typeof mod.GET === 'function' && typeof mod.POST === 'function') {
      return mod as BookingBffRouteModule;
    }
  } catch {
    // Expected prior to T028
  }
  throw new Error('PENDING_T028: Booking BFF route /api/booking/v1/[...path]/route.ts not implemented yet.');
}

async function loadBookingSessionOrFailPending(): Promise<BookingSessionModule> {
  try {
    const modPath = '../src/features/booking/model/booking-session.ts';
    const mod = (await import(/* @vite-ignore */ modPath)) as Partial<BookingSessionModule>;
    if (typeof mod.createEmptyBookingSessionState === 'function') {
      return mod as BookingSessionModule;
    }
  } catch {
    // Expected prior to T029
  }
  throw new Error('PENDING_T029: Booking session model src/features/booking/model/booking-session.ts not implemented yet.');
}

describe('T022 [US1] — Web Booking Core BFF Security, Allowlist, Header Filtering & Session Draft Scope', () => {
  let identityPort = 0;
  let corePort = 0;
  let closeIdentity: (() => Promise<void>) | undefined;
  let closeCore: (() => Promise<void>) | undefined;
  let capturedCoreRequests: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: string }> = [];
  let coreStatusOverride: number | null = null;
  let coreBodyOverride: unknown = null;

  const userA = '01955000-0000-7000-8000-0000000000a1';
  const sessionA = '01955000-0000-7100-8000-0000000000b1';
  const userB = '01955000-0000-7000-8000-0000000000a2';
  const sessionB = '01955000-0000-7100-8000-0000000000b2';
  const secretKey = 'test_web_bff_internal_service_key_32_chars_ok';
  const fakeAssertion = 'header.payload.signature-never-leak-to-browser';

  const priorEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    const identitySrv = createServer((req, res) => {
      if (req.url === '/api/auth/get-session' && req.method === 'GET') {
        const hasCookie = (req.headers.cookie ?? '').includes('better-auth.session_token=valid-a');
        if (!hasCookie) {
          res.writeHead(200, { 'content-type': 'application/json' }).end('null');
          return;
        }
        const snap: AuthSnapshot = {
          user: {
            id: userA,
            email: 'alice@cinora.vn',
            name: 'Alice',
            emailVerified: true,
            accountStatus: AccountStatus.ACTIVE,
          },
          session: {
            id: sessionA,
            mode: SessionMode.STANDARD,
            expiresAt: '2026-12-03T12:00:00.000Z',
            absoluteExpiresAt: '2026-12-03T23:00:00.000Z',
          },
        };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snap));
        return;
      }
      if (req.url === '/api/v1/internal/auth/issue-core-assertion' && req.method === 'POST') {
        if (req.headers['x-internal-service-key'] !== secretKey) {
          res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"bad key"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            assertionJwt: fakeAssertion,
            claims: { sub: userA, sid: sessionA, sessionEpoch: 1 },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    const coreSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedCoreRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });

        if (coreStatusOverride !== null) {
          res.writeHead(coreStatusOverride, { 'content-type': 'application/json' }).end(
            JSON.stringify(coreBodyOverride)
          );
          return;
        }

        if (req.url === '/api/v1/booking/showtimes/st-test-64-active/snapshot') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              showtimeId: 'st-test-64-active',
              cinemaId: 'cinema-test-dk',
              cinemaName: 'Cinora Đồng Khởi',
              auditoriumId: 'aud-test-64',
              auditoriumName: 'Phòng IMAX 01',
              showtimeStartsAtUtc: '2026-12-03T13:00:00.000Z',
              saleCutoffAtUtc: '2026-12-03T12:55:00.000Z',
              saleStatus: 'ACTIVE',
              layoutVersion: 1,
              pricingVersion: 'price-v1',
              comboMenuVersion: 'combo-menu-v1',
              totalSeats: 64,
              availableSeats: 64,
              serverTime: '2026-12-03T10:00:00.000Z',
              admissionPolicy: {
                version: 1,
                ageRating: 'T18',
                childCurfewNotice: 'Không dành cho khán giả dưới 18 tuổi.',
                idRequirementNotice: 'Mang theo CCCD.',
                acknowledgmentRequiredText: 'Tôi xác nhận đủ điều kiện nhóm.',
              },
              seats: [],
              seatPricingUnits: [],
              comboOffers: [],
            })
          );
          return;
        }

        if (req.url === '/api/v1/booking/me/active-hold') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              hasActiveHold: false,
              order: null,
              serverTime: '2026-12-03T10:00:00.000Z',
            })
          );
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((r) => identitySrv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => coreSrv.listen(0, '127.0.0.1', r));
    identityPort = (identitySrv.address() as AddressInfo).port;
    corePort = (coreSrv.address() as AddressInfo).port;
    closeIdentity = () => new Promise<void>((r) => identitySrv.close(() => r()));
    closeCore = () => new Promise<void>((r) => coreSrv.close(() => r()));

    for (const [k, v] of Object.entries({
      NODE_ENV: 'test',
      IDENTITY_SERVICE_URL: `http://127.0.0.1:${identityPort}`,
      IDENTITY_MTLS_REQUIRED: 'false',
      CINEMA_CORE_BASE_URL: `http://127.0.0.1:${corePort}`,
      CINEMA_CORE_BOOKING_ENABLED: 'true',
      WEB_BFF_INTERNAL_SERVICE_KEY: secretKey,
      WEB_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
    })) {
      priorEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
  });

  beforeEach(() => {
    capturedCoreRequests = [];
    coreStatusOverride = null;
    coreBodyOverride = null;
  });

  afterAll(async () => {
    for (const [k, v] of priorEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await closeCore?.();
    await closeIdentity?.();
  });

  it('proxies allowlisted public snapshots & authenticated Core calls with private no-store, Origin checks, and 0 credential leaks', async () => {
    const route = await loadBffRouteOrFailPending();

    // 1. Public snapshot works without auth cookies
    const snapRes = await route.GET(
      new Request('http://127.0.0.1:3000/api/booking/v1/showtimes/st-test-64-active/snapshot'),
      { params: Promise.resolve({ path: ['showtimes', 'st-test-64-active', 'snapshot'] }) }
    );
    expect(snapRes.status).toBe(200);
    BookingSnapshotSchema.parse(await snapRes.json());

    // 2. Non-allowlisted / internal / payment path rejected cleanly
    const blockedInternal = await route.GET(
      new Request('http://127.0.0.1:3000/api/booking/v1/internal/diagnostics', {
        headers: { cookie: 'better-auth.session_token=valid-a' },
      }),
      { params: Promise.resolve({ path: ['internal', 'diagnostics'] }) }
    );
    expect([403, 404]).toContain(blockedInternal.status);

    const blockedPay = await route.POST(
      new Request('http://127.0.0.1:3000/api/booking/v1/orders/ord-1/purchase', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:3000',
          cookie: 'better-auth.session_token=valid-a',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
      { params: Promise.resolve({ path: ['orders', 'ord-1', 'purchase'] }) }
    );
    expect([403, 404]).toContain(blockedPay.status);

    // 3. POST mutation rejects bad Origin & unauthenticated requests
    const badOrigin = await route.POST(
      new Request('http://127.0.0.1:3000/api/booking/v1/orders', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          cookie: 'better-auth.session_token=valid-a',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
      { params: Promise.resolve({ path: ['orders'] }) }
    );
    expect(badOrigin.status).toBe(403);

    const unauth = await route.GET(
      new Request('http://127.0.0.1:3000/api/booking/v1/me/active-hold'),
      { params: Promise.resolve({ path: ['me', 'active-hold'] }) }
    );
    expect(unauth.status).toBe(401);

    // 4. Subject request sets Cache-Control: private, no-store, strips internal secrets, preserves Core 409/operationRef
    const activeHoldRes = await route.GET(
      new Request('http://127.0.0.1:3000/api/booking/v1/me/active-hold', {
        headers: { cookie: 'better-auth.session_token=valid-a' },
      }),
      { params: Promise.resolve({ path: ['me', 'active-hold'] }) }
    );
    expect(activeHoldRes.status).toBe(200);
    expect(activeHoldRes.headers.get('cache-control')).toContain('private');
    expect(activeHoldRes.headers.get('cache-control')).toContain('no-store');
    expect(capturedCoreRequests.at(-1)?.headers.authorization).toBe(`Bearer ${fakeAssertion}`);
    const bodyText = await activeHoldRes.text();
    expect(bodyText).not.toContain(secretKey);
    expect(bodyText).not.toContain(fakeAssertion);

    coreStatusOverride = 409;
    coreBodyOverride = {
      code: 'SEATS_UNAVAILABLE',
      message: 'Ghế vừa có người khác chọn.',
      httpStatus: 409,
      retryable: true,
      nextAction: 'REFRESH_SNAPSHOT',
      operationRef: {
        operationType: 'CREATE_ORDER',
        operationId: '01955000-0000-7000-8000-000000009999',
        href: '/api/v1/booking/operations/CREATE_ORDER/01955000-0000-7000-8000-000000009999',
      },
      serverTime: '2026-12-03T10:00:00.000Z',
    };
    const conflictRes = await route.POST(
      new Request('http://127.0.0.1:3000/api/booking/v1/orders', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:3000',
          cookie: 'better-auth.session_token=valid-a',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
      { params: Promise.resolve({ path: ['orders'] }) }
    );
    expect(conflictRes.status).toBe(409);
    const conflictErr = BookingApiErrorSchema.parse(await conflictRes.json());
    expect(conflictErr.operationRef?.operationId).toBe('01955000-0000-7000-8000-000000009999');
  });

  it('scopes draft/quote/operationId pairs strictly by (subject, session) and keeps stable idempotency keys per quote retry', async () => {
    const sessMod = await loadBookingSessionOrFailPending();
    let state = sessMod.createEmptyBookingSessionState({
      subjectUserId: userA,
      sessionId: sessionA,
      showtimeId: 'st-test-64-active',
    });
    state = sessMod.applySeatDraftChange(state, ['H7', 'H8']);

    const quote1 = { quoteId: 'q-1', quoteVersion: 1, canonicalDigest: 'dig-1' };
    const first = sessMod.beginCreateOrderAttempt(state, quote1);
    const secondRetry = sessMod.beginCreateOrderAttempt(first.nextState, quote1);
    // Retrying same quote preserves exact operationId + confirmationId
    expect(secondRetry.operationId).toBe(first.operationId);
    expect(secondRetry.confirmationId).toBe(first.confirmationId);

    // Changing quote forces new confirmation/operation IDs
    const changedQuote = { quoteId: 'q-2', quoteVersion: 1, canonicalDigest: 'dig-2' };
    const thirdNewQuote = sessMod.beginCreateOrderAttempt(secondRetry.nextState, changedQuote);
    expect(thirdNewQuote.operationId).not.toBe(first.operationId);
    expect(thirdNewQuote.confirmationId).not.toBe(first.confirmationId);

    // Switching subject / session clears draft & pending command keys
    const switched = sessMod.syncBookingSessionAuthScope(thirdNewQuote.nextState, {
      subjectUserId: userB,
      sessionId: sessionB,
    });
    expect(switched.selectedSeatIds).toEqual([]);
    expect(switched.quote).toBeNull();
    expect(switched.pendingOperationId).toBeNull();
    expect(switched.pendingConfirmationId).toBeNull();

    // Unresolved command survives draft changes so draft mutations cannot discard in-flight op IDs
    let unresolvedState = sessMod.createEmptyBookingSessionState({
      subjectUserId: userA,
      sessionId: sessionA,
      showtimeId: 'st-test-64-active',
    });
    unresolvedState = sessMod.applySeatDraftChange(unresolvedState, ['A1']);
    const pendingAttempt = sessMod.beginCreateOrderAttempt(unresolvedState, quote1);
    unresolvedState = sessMod.markCreateCommandUnresolved(pendingAttempt.nextState, 'UNRESOLVED');
    const draftEditedWhileUnresolved = sessMod.applySeatDraftChange(unresolvedState, ['A1', 'A2']);
    expect(draftEditedWhileUnresolved.selectedSeatIds).toEqual(['A1', 'A2']);
    expect(draftEditedWhileUnresolved.pendingOperationId).toBe(pendingAttempt.operationId);
    expect(draftEditedWhileUnresolved.pendingConfirmationId).toBe(pendingAttempt.confirmationId);
    const blockedAttempt = sessMod.beginCreateOrderAttempt(draftEditedWhileUnresolved, changedQuote);
    expect(blockedAttempt.blockedByUnresolved).toBe(true);
    expect(blockedAttempt.operationId).toBe(pendingAttempt.operationId);
  });
});
