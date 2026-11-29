import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { startRealAuthE2EStack, type RealE2EStack } from './helpers/real-stack.ts';

function signE2EWebhook(payload: Record<string, unknown>, secret: string): string {
  const canonical = [
    payload.transactionId,
    payload.bookingId,
    payload.partnerTxnId,
    payload.paymentMethod,
    payload.amount,
    payload.status,
    payload.payloadTimestamp,
  ].join(':');
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

test.describe('T034 Private Booking Auth Boundaries & Identity Outage Separation E2E', () => {
  test.setTimeout(180_000);
  let stack: RealE2EStack;
  const webhookSecret = 'e2e_test_webhook_secret_min_32_characters';

  test.beforeAll(async () => {
    stack = await startRealAuthE2EStack();
  });

  test.afterAll(async () => {
    await stack?.close();
  });

  test.beforeEach(async () => {
    await stack.startIdentity();
    await stack.clearRateLimits();
  });

  test('enforces IDOR/owner, unverified/PENDING_CLOSURE, and keeps public catalog + HMAC webhook working when Identity is stopped', async ({
    browser,
  }) => {
    // 1. Two independent authenticated Web sessions: User A & User B
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    await pageA.goto(`${stack.webBaseUrl}/auth/login`);
    await pageA.getByLabel(/Email hoặc Số điện thoại/i).fill('verified.customer@test.cinora.local');
    await pageA.getByLabel(/^Mật khẩu$/i).fill('correct horse battery staple');
    await pageA.getByRole('button', { name: /Đăng Nhập Vào CinoraAgent/i }).click();
    await pageA.waitForURL(`${stack.webBaseUrl}/`);

    await pageB.goto(`${stack.webBaseUrl}/auth/login`);
    await pageB.getByLabel(/Email hoặc Số điện thoại/i).fill('registered.007@test.cinora.local');
    await pageB.getByLabel(/^Mật khẩu$/i).fill('m\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n');
    await pageB.getByRole('button', { name: /Đăng Nhập Vào CinoraAgent/i }).click();
    await pageB.waitForURL(`${stack.webBaseUrl}/`);

    // 2. Unauthenticated/spoofed request rejected with 401
    const anonCtx = await browser.newContext();
    const anonHold = await anonCtx.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: {
        origin: stack.webBaseUrl,
        'x-user-email': 'verified.customer@test.cinora.local',
      },
      data: { showtimeId: 'slot-dk-04-1', seatIds: ['A1'], userEmail: 'verified.customer@test.cinora.local' },
    });
    expect(anonHold.status()).toBe(401);
    await anonCtx.close();

    // 3. Unverified and PENDING_CLOSURE users blocked (403) from creating holds
    const ctxUnver = await browser.newContext();
    await ctxUnver.request.post(`${stack.webBaseUrl}/api/auth/sign-in/email`, {
      headers: { origin: stack.webBaseUrl },
      data: {
        email: 'unverified.customer@test.cinora.local',
        password: 'unverified valid passphrase 99',
        rememberMe: false,
      },
    });
    const unverHold = await ctxUnver.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: { origin: stack.webBaseUrl },
      data: { showtimeId: 'slot-dk-04-1', seatIds: ['A1'] },
    });
    expect(unverHold.status()).toBe(403);
    expect(((await unverHold.json()) as { error: { code: string } }).error.code).toBe(
      'EMAIL_VERIFICATION_REQUIRED'
    );
    await ctxUnver.close();

    const ctxPending = await browser.newContext();
    await ctxPending.request.post(`${stack.webBaseUrl}/api/auth/sign-in/email`, {
      headers: { origin: stack.webBaseUrl },
      data: {
        email: 'pending.closure@test.cinora.local',
        password: 'pending closure passphrase 2026',
        rememberMe: false,
      },
    });
    const pendingHold = await ctxPending.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: { origin: stack.webBaseUrl },
      data: { showtimeId: 'slot-dk-04-1', seatIds: ['A1'] },
    });
    expect(pendingHold.status()).toBe(403);
    expect(((await pendingHold.json()) as { error: { code: string } }).error.code).toBe(
      'ACCOUNT_ACTION_RESTRICTED'
    );
    await ctxPending.close();

    // 4. User A creates hold, order, and payment intent; User B gets 403 IDOR on all of A's resources
    const holdARes = await ctxA.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: { origin: stack.webBaseUrl },
      data: { showtimeId: 'slot-dk-04-1', seatIds: ['E5', 'E6'] },
    });
    expect(holdARes.status()).toBe(201);
    const holdA = ((await holdARes.json()) as { data: { holdId: string } }).data;

    const bDeleteA = await ctxB.request.delete(`${stack.webBaseUrl}/api/hold`, {
      headers: {
        origin: stack.webBaseUrl,
        'x-user-email': 'verified.customer@test.cinora.local',
      },
      data: { holdId: holdA.holdId },
    });
    expect(bDeleteA.status()).toBe(403);

    const orderARes = await ctxA.request.post(`${stack.webBaseUrl}/api/orders`, {
      headers: { origin: stack.webBaseUrl },
      data: { holdId: holdA.holdId, showtimeId: 'slot-dk-04-1', paymentMethod: 'momo' },
    });
    expect(orderARes.status()).toBe(201);
    const orderA = ((await orderARes.json()) as { data: { bookingId: string; totalAmount: number } }).data;

    const intentARes = await ctxA.request.post(`${stack.webBaseUrl}/api/payment/intent`, {
      headers: { origin: stack.webBaseUrl },
      data: { bookingId: orderA.bookingId, paymentMethod: 'momo' },
    });
    expect(intentARes.status()).toBe(201);
    const transactionId = ((await intentARes.json()) as { data: { transactionId: string } }).data.transactionId;

    // 5. Stop Identity HTTP server completely -> verify isolation!
    await stack.stopIdentity();

    const privateWhileDown = await ctxB.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: { origin: stack.webBaseUrl },
      data: { showtimeId: 'slot-dk-04-1', seatIds: ['E8'] },
    });
    expect(privateWhileDown.status()).toBe(503);

    const publicMoviesWhileDown = await ctxB.request.get(`${stack.webBaseUrl}/api/movies`);
    expect(publicMoviesWhileDown.status()).toBe(200);

    // Invalid HMAC webhook still rejected 400 while Identity down
    const badWebhookPayload = {
      transactionId,
      bookingId: orderA.bookingId,
      partnerTxnId: 'MOMO-BAD-SIG',
      paymentMethod: 'momo',
      amount: orderA.totalAmount,
      status: 'succeeded',
      payloadTimestamp: new Date().toISOString(),
    };
    const badWebhookRes = await ctxA.request.post(`${stack.webBaseUrl}/api/payment/webhook`, {
      data: { ...badWebhookPayload, signature: 'deadbeef' },
    });
    expect(badWebhookRes.status()).toBe(400);

    // Valid HMAC webhook settles payment and issues ticket EVEN WHILE IDENTITY IS DOWN
    const goodWebhookPayload = {
      transactionId,
      bookingId: orderA.bookingId,
      partnerTxnId: 'MOMO-E2E-OK-1',
      paymentMethod: 'momo',
      amount: orderA.totalAmount,
      status: 'succeeded',
      payloadTimestamp: new Date().toISOString(),
    };
    const goodWebhookRes = await ctxA.request.post(`${stack.webBaseUrl}/api/payment/webhook`, {
      data: {
        ...goodWebhookPayload,
        signature: signE2EWebhook(goodWebhookPayload, webhookSecret),
      },
    });
    expect(goodWebhookRes.status()).toBe(200);
    expect(((await goodWebhookRes.json()) as { data: { bookingStatus: string } }).data.bookingStatus).toBe(
      'CONFIRMED'
    );

    // 6. Restart Identity -> User A fetches ticket 200 ISSUED; User B gets 403 IDOR!
    await stack.startIdentity();

    const bTicketA = await ctxB.request.get(`${stack.webBaseUrl}/api/tickets/${orderA.bookingId}`);
    expect(bTicketA.status()).toBe(403);

    const aTicketOwn = await ctxA.request.get(`${stack.webBaseUrl}/api/tickets/${orderA.bookingId}`);
    expect(aTicketOwn.status()).toBe(200);
    const ticketBody = (await aTicketOwn.json()) as { data: { status: string; ticketCode: string } };
    expect(ticketBody.data.status).toBe('ISSUED');
    expect(ticketBody.data.ticketCode).toMatch(/^TKT-/);

    await ctxA.close();
    await ctxB.close();
  });
});
