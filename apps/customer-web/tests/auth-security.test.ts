// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccountStatus,
  AuthErrorCode,
  BookingStatus,
  PaymentMethod,
  SessionMode,
  type AuthSnapshot,
} from '@platform/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POST as authRoutePost } from '../src/app/api/auth/[...path]/route.ts';
import { POST as postHold, DELETE as deleteHold } from '../src/app/api/hold/route.ts';
import { POST as postOrder } from '../src/app/api/orders/route.ts';
import { GET as getSeats } from '../src/app/api/seats/route.ts';
import { GET as getTicketById } from '../src/app/api/tickets/[id]/route.ts';
import { seedMissingOwnerHoldForTesting } from '../src/server/hold-adapter.ts';
import { seedMissingOwnerOrderAndTicketForTesting } from '../src/server/order-adapter.ts';

describe('T033 Web BFF Auth security, no-store cache, anti-spoofing, and fail-closed owner checks', () => {
  let closeServer: (() => Promise<void>) | undefined;
  let prevIdentityUrl: string | undefined;

  const legitimateUser: AuthSnapshot = {
    user: {
      id: '01955000-0000-7000-8000-000000009001',
      email: 'legit@test.cinora.local',
      name: 'Legit Customer',
      emailVerified: true,
      accountStatus: AccountStatus.ACTIVE,
    },
    session: {
      id: '01955000-0000-7000-8000-000000009011',
      mode: SessionMode.STANDARD,
      expiresAt: '2026-11-29T18:00:00.000Z',
      absoluteExpiresAt: '2026-11-29T23:00:00.000Z',
    },
  };

  beforeAll(async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/auth/get-session' && req.method === 'GET') {
        const hasCookie = (req.headers.cookie ?? '').includes('better-auth.session_token=legit.sig');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            hasCookie ? { ...legitimateUser, token: 'secret-raw-session-token-must-strip' } : null
          )
        );
        return;
      }
      if (req.url === '/api/auth/sign-in/email' && req.method === 'POST') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: AuthErrorCode.INVALID_CREDENTIALS,
            message: 'Email, số điện thoại hoặc mật khẩu không đúng.',
          })
        );
        return;
      }
      if (req.url === '/api/auth/sign-in/identifier' && req.method === 'POST') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: AuthErrorCode.INVALID_CREDENTIALS,
            message: 'Email, số điện thoại hoặc mật khẩu không đúng.',
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    prevIdentityUrl = process.env.IDENTITY_SERVICE_URL;
    process.env.IDENTITY_SERVICE_URL = `http://127.0.0.1:${port}`;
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

  it('rejects query overrides, strict guest-merge injections, and cross-site Sec-Fetch-Site requests without side effects', async () => {
    const queryOverride = await authRoutePost(
      new Request('http://localhost:3000/api/auth/sign-in/email?email=victim@cinora.local', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'legit@test.cinora.local',
          password: 'password-12345678',
          rememberMe: false,
        }),
      }),
      { params: Promise.resolve({ path: ['sign-in', 'email'] }) }
    );
    expect(queryOverride.status).toBe(400);
    expect(queryOverride.headers.get('cache-control')).toBe('no-store, private');

    // Guest-merge payload injection rejected by strict schema (FR-019)
    const guestMergeInjection = await authRoutePost(
      new Request('http://localhost:3000/api/auth/sign-in/email', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'legit@test.cinora.local',
          password: 'password-12345678',
          rememberMe: false,
          mergeGuestProfileId: 'guest-999',
        }),
      }),
      { params: Promise.resolve({ path: ['sign-in', 'email'] }) }
    );
    expect(guestMergeInjection.status).toBe(400);

    // Cross-site Sec-Fetch-Site rejected on private hold route with zero seat mutation
    const seatsBeforeRes = await getSeats(new Request('http://localhost:3000/api/seats?showtimeId=slot-dk-04-2'));
    const seatsBefore = ((await seatsBeforeRes.json()) as { data: { availableCount: number } }).data.availableCount;

    const crossSiteHold = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          'Sec-Fetch-Site': 'cross-site',
          Cookie: 'better-auth.session_token=legit.sig',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ showtimeId: 'slot-dk-04-2', seatIds: ['A1'] }),
      })
    );
    expect(crossSiteHold.status).toBe(403);
    expect(crossSiteHold.headers.get('cache-control')).toBe('no-store, private');

    const seatsAfterRes = await getSeats(new Request('http://localhost:3000/api/seats?showtimeId=slot-dk-04-2'));
    const seatsAfter = ((await seatsAfterRes.json()) as { data: { availableCount: number } }).data.availableCount;
    expect(seatsAfter).toBe(seatsBefore);
  });

  it('fails closed on missing-owner legacy holds/tickets even when email matches authenticated caller, and attaches no-store headers', async () => {
    seedMissingOwnerHoldForTesting({
      holdId: 'HOLD-LEGACY-NO-OWNER',
      showtimeId: 'slot-dk-04-2',
      seatIds: ['C7'],
      contactEmailSnapshot: legitimateUser.user.email,
    });
    seedMissingOwnerOrderAndTicketForTesting({
      bookingId: 'BK-LEGACY-NO-OWNER',
      ticketCode: 'TKT-LEGACY-NO-OWNER',
      contactEmailSnapshot: legitimateUser.user.email,
    });

    // Even authenticated user whose email matches contactEmailSnapshot MUST NOT adopt ownerless records
    const adoptOrder = await postOrder(
      new Request('http://localhost:3000/api/orders', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: 'better-auth.session_token=legit.sig',
          'x-user-email': legitimateUser.user.email,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          holdId: 'HOLD-LEGACY-NO-OWNER',
          showtimeId: 'slot-dk-04-2',
          paymentMethod: PaymentMethod.MOMO,
        }),
      })
    );
    expect(adoptOrder.status).toBe(403);
    expect(adoptOrder.headers.get('cache-control')).toBe('no-store, private');
    expect(adoptOrder.headers.get('vary')).toContain('Cookie');

    const cancelLegacyHold = await deleteHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: 'better-auth.session_token=legit.sig',
          'x-user-email': legitimateUser.user.email,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ holdId: 'HOLD-LEGACY-NO-OWNER' }),
      })
    );
    expect(cancelLegacyHold.status).toBe(403);
    expect(cancelLegacyHold.headers.get('cache-control')).toBe('no-store, private');

    const readLegacyTicket = await getTicketById(
      new Request('http://localhost:3000/api/tickets/BK-LEGACY-NO-OWNER', {
        headers: {
          Cookie: 'better-auth.session_token=legit.sig',
          'x-user-email': legitimateUser.user.email,
        },
      }),
      { params: Promise.resolve({ id: 'BK-LEGACY-NO-OWNER' }) }
    );
    expect(readLegacyTicket.status).toBe(403);
    expect(readLegacyTicket.headers.get('cache-control')).toBe('no-store, private');

    // Also verify valid private success attaches no-store & never leaks internal token or BookingStatus internals incorrectly
    const holdRes = await postHold(
      new Request('http://localhost:3000/api/hold', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:3000',
          Cookie: 'better-auth.session_token=legit.sig',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ showtimeId: 'slot-dk-04-2', seatIds: ['D8'] }),
      })
    );
    expect(holdRes.status).toBe(201);
    expect(holdRes.headers.get('cache-control')).toBe('no-store, private');
    const holdBodyText = await holdRes.text();
    expect(holdBodyText).not.toContain('secret-raw-session-token-must-strip');
    expect(holdBodyText).not.toContain(BookingStatus.CANCELLED);
  });
});
