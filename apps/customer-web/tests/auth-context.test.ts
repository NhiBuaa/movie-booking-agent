// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccountStatus,
  AuthErrorCode,
  BookingStatus,
  PaymentMethod,
  PaymentStatus,
  SessionMode,
  type AuthSnapshot,
} from '@platform/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as getMovies } from '../src/app/api/movies/route.ts';
import { POST as postHold, DELETE as deleteHold } from '../src/app/api/hold/route.ts';
import { POST as postOrder } from '../src/app/api/orders/route.ts';
import { POST as postPaymentIntent } from '../src/app/api/payment/intent/route.ts';
import { POST as postPaymentWebhook } from '../src/app/api/payment/webhook/route.ts';
import { GET as getTicketById } from '../src/app/api/tickets/[id]/route.ts';
import { signWebhookPayload } from '../src/server/crypto-utils.ts';

function makeSessionSnapshot(overrides: {
  userId: string;
  email: string;
  name: string;
  emailVerified: boolean;
  accountStatus: AccountStatus;
  sessionId: string;
}): AuthSnapshot {
  return {
    user: {
      id: overrides.userId,
      email: overrides.email,
      name: overrides.name,
      emailVerified: overrides.emailVerified,
      accountStatus: overrides.accountStatus,
    },
    session: {
      id: overrides.sessionId,
      mode: SessionMode.STANDARD,
      expiresAt: '2026-11-29T12:00:00.000Z',
      absoluteExpiresAt: '2026-11-29T23:00:00.000Z',
    },
  };
}

describe('T029 Authoritative AuthContext & BFF booking boundaries', () => {
  const tokenSessions = new Map<string, AuthSnapshot | null>();
  let identityDown = false;
  let serverPort = 0;
  let closeServer: (() => Promise<void>) | undefined;
  let prevIdentityUrl: string | undefined;

  const userAId = '01955000-0000-7000-8000-000000000a01';
  const userBId = '01955000-0000-7000-8000-000000000b02';
  const userUnverifiedId = '01955000-0000-7000-8000-000000000c03';
  const userPendingId = '01955000-0000-7000-8000-000000000d04';

  const cookieA = 'better-auth.session_token=sess-a.sig';
  const cookieB = 'better-auth.session_token=sess-b.sig';
  const cookieUnverified = 'better-auth.session_token=sess-unver.sig';
  const cookiePending = 'better-auth.session_token=sess-pending.sig';

  beforeAll(async () => {
    tokenSessions.set(
      'sess-a.sig',
      makeSessionSnapshot({
        userId: userAId,
        email: 'user.a@test.cinora.local',
        name: 'User A',
        emailVerified: true,
        accountStatus: AccountStatus.ACTIVE,
        sessionId: '01955000-0000-7000-8000-000000001001',
      })
    );
    tokenSessions.set(
      'sess-b.sig',
      makeSessionSnapshot({
        userId: userBId,
        email: 'user.b@test.cinora.local',
        name: 'User B',
        emailVerified: true,
        accountStatus: AccountStatus.ACTIVE,
        sessionId: '01955000-0000-7000-8000-000000001002',
      })
    );
    tokenSessions.set(
      'sess-unver.sig',
      makeSessionSnapshot({
        userId: userUnverifiedId,
        email: 'unverified@test.cinora.local',
        name: 'Unverified User',
        emailVerified: false,
        accountStatus: AccountStatus.ACTIVE,
        sessionId: '01955000-0000-7000-8000-000000001003',
      })
    );
    tokenSessions.set(
      'sess-pending.sig',
      makeSessionSnapshot({
        userId: userPendingId,
        email: 'pending@test.cinora.local',
        name: 'Pending User',
        emailVerified: true,
        accountStatus: AccountStatus.PENDING_CLOSURE,
        sessionId: '01955000-0000-7000-8000-000000001004',
      })
    );

    const server = createServer((req, res) => {
      if (identityDown) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Down' }));
        return;
      }
      if (req.url === '/api/auth/get-session' && req.method === 'GET') {
        const cookieHeader = req.headers.cookie ?? '';
        const match = /better-auth\.session_token=([^;\s]+)/.exec(cookieHeader);
        const snap = match ? tokenSessions.get(match[1]) ?? null : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(snap));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    serverPort = (server.address() as AddressInfo).port;
    prevIdentityUrl = process.env.IDENTITY_SERVICE_URL;
    process.env.IDENTITY_SERVICE_URL = `http://127.0.0.1:${serverPort}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    if (prevIdentityUrl === undefined) {
      delete process.env.IDENTITY_SERVICE_URL;
    } else {
      process.env.IDENTITY_SERVICE_URL = prevIdentityUrl;
    }
    await closeServer?.();
  });

  it('rejects unauthenticated and spoofed x-user-email/body-email requests with 401 across private routes', async () => {
    const spoofHold = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-user-email': 'victim@test.cinora.local',
        },
        body: JSON.stringify({
          showtimeId: 'slot-dk-04-1',
          seatIds: ['A1'],
          userEmail: 'victim@test.cinora.local',
          userId: userAId,
        }),
      })
    );
    expect(spoofHold.status).toBe(401);

    const spoofCancel = await deleteHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-user-email': 'victim@test.cinora.local',
        },
        body: JSON.stringify({ holdId: 'HOLD-ANY', userEmail: 'victim@test.cinora.local' }),
      })
    );
    expect(spoofCancel.status).toBe(401);

    const spoofOrder = await postOrder(
      new Request('http://localhost:3000/api/orders', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-user-email': 'victim@test.cinora.local',
        },
        body: JSON.stringify({
          holdId: 'HOLD-ANY',
          showtimeId: 'slot-dk-04-1',
          paymentMethod: PaymentMethod.MOMO,
          userEmail: 'victim@test.cinora.local',
        }),
      })
    );
    expect(spoofOrder.status).toBe(401);

    const spoofIntent = await postPaymentIntent(
      new Request('http://localhost:3000/api/payment/intent', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Content-Type': 'application/json',
          'x-user-email': 'victim@test.cinora.local',
        },
        body: JSON.stringify({
          bookingId: 'BK-ANY',
          paymentMethod: PaymentMethod.MOMO,
        }),
      })
    );
    expect(spoofIntent.status).toBe(401);

    const spoofTicket = await getTicketById(
      new Request('http://localhost:3000/api/tickets/BK-ANY', {
        headers: { 'x-user-email': 'victim@test.cinora.local' },
      }),
      { params: Promise.resolve({ id: 'BK-ANY' }) }
    );
    expect(spoofTicket.status).toBe(401);
  });

  it('blocks unverified email and PENDING_CLOSURE on mutations (403) while preserving owner read/cancel', async () => {
    const unverHold = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieUnverified,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ showtimeId: 'slot-dk-04-1', seatIds: ['A2'] }),
      })
    );
    expect(unverHold.status).toBe(403);
    expect(((await unverHold.json()) as { error: { code: string } }).error.code).toBe(
      AuthErrorCode.EMAIL_VERIFICATION_REQUIRED
    );

    const pendingHold = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookiePending,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ showtimeId: 'slot-dk-04-1', seatIds: ['A2'] }),
      })
    );
    expect(pendingHold.status).toBe(403);
    expect(((await pendingHold.json()) as { error: { code: string } }).error.code).toBe(
      AuthErrorCode.ACCOUNT_ACTION_RESTRICTED
    );

    // Verified User A creates hold, then User A transitions to PENDING_CLOSURE -> CAN still cancel own hold
    const holdA = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieA,
          'Content-Type': 'application/json',
          'x-user-email': 'user.b@test.cinora.local',
        },
        body: JSON.stringify({
          showtimeId: 'slot-dk-04-1',
          seatIds: ['A3'],
          userEmail: 'user.b@test.cinora.local',
          userId: userBId,
        }),
      })
    );
    expect(holdA.status).toBe(201);
    const holdAId = ((await holdA.json()) as { data: { holdId: string } }).data.holdId;

    // User B tries to cancel A's hold despite spoofed body/header email -> 403
    const bCancelA = await deleteHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieB,
          'x-user-email': 'user.a@test.cinora.local',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ holdId: holdAId, userEmail: 'user.a@test.cinora.local' }),
      })
    );
    expect(bCancelA.status).toBe(403);

    // Transition User A session to PENDING_CLOSURE -> read_or_cancel MUST still allow cancelling own hold!
    const origA = tokenSessions.get('sess-a.sig')!;
    tokenSessions.set('sess-a.sig', {
      ...origA,
      user: { ...origA.user, accountStatus: AccountStatus.PENDING_CLOSURE },
    });
    try {
      const aCancelOwn = await deleteHold(
        new Request('http://localhost:3000/api/hold', {
          method: 'DELETE',
          headers: {
            Origin: 'http://localhost:3000',
            Cookie: cookieA,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ holdId: holdAId }),
        })
      );
      expect(aCancelOwn.status).toBe(200);
    } finally {
      tokenSessions.set('sess-a.sig', origA);
    }
  });

  it('enforces full ownerUserId boundary through hold -> order -> intent -> webhook -> ticket and keeps public/webhook alive during Identity outage', async () => {
    const holdRes = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ showtimeId: 'slot-dk-04-1', seatIds: ['C1'] }),
      })
    );
    expect(holdRes.status).toBe(201);
    const holdId = ((await holdRes.json()) as { data: { holdId: string } }).data.holdId;

    // Account B cannot create an order using A's hold
    const bOrderA = await postOrder(
      new Request('http://localhost:3000/api/orders', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieB,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          holdId,
          showtimeId: 'slot-dk-04-1',
          paymentMethod: PaymentMethod.MOMO,
          userEmail: 'user.a@test.cinora.local',
        }),
      })
    );
    expect(bOrderA.status).toBe(403);

    const orderRes = await postOrder(
      new Request('http://localhost:3000/api/orders', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          holdId,
          showtimeId: 'slot-dk-04-1',
          paymentMethod: PaymentMethod.MOMO,
        }),
      })
    );
    expect(orderRes.status).toBe(201);
    const orderData = ((await orderRes.json()) as { data: { bookingId: string; totalAmount: number } }).data;

    // Account B cannot initiate payment for A's booking
    const bIntentA = await postPaymentIntent(
      new Request('http://localhost:3000/api/payment/intent', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieB,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bookingId: orderData.bookingId, paymentMethod: PaymentMethod.MOMO }),
      })
    );
    expect(bIntentA.status).toBe(403);

    const intentRes = await postPaymentIntent(
      new Request('http://localhost:3000/api/payment/intent', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: cookieA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bookingId: orderData.bookingId, paymentMethod: PaymentMethod.MOMO }),
      })
    );
    expect(intentRes.status).toBe(201);
    const transactionId = ((await intentRes.json()) as { data: { transactionId: string } }).data.transactionId;

    // Simulate Identity service OUTAGE (503) now!
    identityDown = true;
    try {
      // 1. Private route returns 503 AUTH_UNAVAILABLE (not 401!)
      const privateWhileDown = await postHold(
        new Request('http://localhost:3000/api/hold', {
          method: 'POST',
          headers: {
            Origin: 'http://localhost:3000',
            Cookie: cookieB,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ showtimeId: 'slot-dk-04-1', seatIds: ['C2'] }),
        })
      );
      expect(privateWhileDown.status).toBe(503);

      // 2. Public movie catalog MUST still return 200 OK
      const publicCatalog = await getMovies(new Request('http://localhost:3000/api/movies'));
      expect(publicCatalog.status).toBe(200);

      // 3. Cinema Core HMAC webhook MUST still process payment and confirm ticket even while Identity is down!
      const webhookPayload = {
        transactionId,
        bookingId: orderData.bookingId,
        partnerTxnId: 'MOMO-OUTAGE-OK-1',
        paymentMethod: PaymentMethod.MOMO,
        amount: orderData.totalAmount,
        status: PaymentStatus.SUCCEEDED,
        payloadTimestamp: new Date().toISOString(),
      };
      const signature = signWebhookPayload(webhookPayload);
      const webhookRes = await postPaymentWebhook(
        new Request('http://localhost:3000/api/payment/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...webhookPayload, signature }),
        })
      );
      expect(webhookRes.status).toBe(200);
      expect(((await webhookRes.json()) as { data: { bookingStatus: BookingStatus } }).data.bookingStatus).toBe(
        BookingStatus.CONFIRMED
      );
    } finally {
      identityDown = false;
    }

    // Account B still blocked from reading A's ticket (403); Account A succeeds even if marked PENDING_CLOSURE
    const bReadA = await getTicketById(
      new Request(`http://localhost:3000/api/tickets/${orderData.bookingId}`, {
        headers: { Cookie: cookieB, 'x-user-email': 'user.a@test.cinora.local' },
      }),
      { params: Promise.resolve({ id: orderData.bookingId }) }
    );
    expect(bReadA.status).toBe(403);

    const aReadOwn = await getTicketById(
      new Request(`http://localhost:3000/api/tickets/${orderData.bookingId}`, {
        headers: { Cookie: cookieA },
      }),
      { params: Promise.resolve({ id: orderData.bookingId }) }
    );
    expect(aReadOwn.status).toBe(200);
  });
});
