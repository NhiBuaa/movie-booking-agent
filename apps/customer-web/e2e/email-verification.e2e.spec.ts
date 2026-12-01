import AxeBuilder from '@axe-core/playwright';
import {
  AUTHENTICATED_VERIFICATION_SENT_MESSAGE,
  AuthErrorCode,
  SeatStatus,
  type CreateHoldResponse,
  type SeatMapDto,
} from '@platform/contracts';
import { expect, test } from '@playwright/test';
import { startRealAuthE2EStack, type RealE2EStack } from './helpers/real-stack.ts';

let stack: RealE2EStack;

test.describe('A-02 Email Verification E2E & Accessibility', () => {
  test.describe.configure({ timeout: 180_000 });

  test.beforeAll(async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    stack = await startRealAuthE2EStack();
  });

  test.afterAll(async () => {
    if (stack) {
      await stack.close();
    }
  });

  test('Quick Booking opens the chosen published showtime with its matching seat map', async ({ page }) => {
    await page.goto(stack.webBaseUrl);
    const quickBooking = page.getByRole('region', { name: 'Quick Booking' });
    const book = quickBooking.getByRole('button', { name: 'Đặt ngay' });
    await quickBooking.getByRole('button', { name: 'Chọn Rạp' }).click();
    await quickBooking.getByRole('group', { name: 'Chọn rạp chiếu' })
      .getByRole('button', { name: 'CGV Đồng Khởi' }).click();
    await expect(quickBooking.getByRole('button', { name: 'Một ngày ở Đà Lạt' })).toHaveCount(0);
    await quickBooking.getByRole('group', { name: 'Phim đang chiếu' })
      .getByRole('button', { name: 'Chuyến tàu cuối hè' }).click();
    await quickBooking.getByRole('group', { name: 'Ngày chiếu' })
      .getByRole('button', { name: /04\/11/ }).click();
    await quickBooking.getByRole('group', { name: 'Suất chiếu' })
      .getByRole('button', { name: /18:15/ }).click();
    await expect(book).toBeEnabled();

    await quickBooking.getByRole('button', { name: 'CGV Đồng Khởi' }).click();
    await quickBooking.getByRole('group', { name: 'Chọn rạp chiếu' })
      .getByRole('button', { name: 'CGV Landmark' }).click();
    await expect(book).toBeDisabled();
    await expect(quickBooking.getByRole('button', { name: 'Chọn Ngày' })).toBeDisabled();
    await quickBooking.getByRole('group', { name: 'Phim đang chiếu' })
      .getByRole('button', { name: 'Thành phố không ngủ' }).click();
    await quickBooking.getByRole('group', { name: 'Ngày chiếu' })
      .getByRole('button', { name: /05\/11/ }).click();
    await quickBooking.getByRole('group', { name: 'Suất chiếu' })
      .getByRole('button', { name: '20:45 · 2D' }).click();

    const showtimeId = 'cgv-landmark-slot-tp-05-2';
    const inventory = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === '/api/seats' && url.searchParams.get('showtimeId') === showtimeId;
    });
    await book.click();
    await expect(page).toHaveURL(/\/showtimes\/cgv-landmark-slot-tp-05-2\/seats$/);
    const response = await inventory;
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({
      data: { showtimeId, movieId: 'thanh-pho-khong-ngu', cinemaName: 'CGV Landmark' },
    });
    await expect(page.getByRole('heading', { name: 'Thành phố không ngủ' })).toBeVisible();
    await expect(page.getByText(/CGV Landmark · Rạp 3 · 20:45/)).toBeVisible();
    await page.getByRole('button', { name: /Ghế C5,/i }).click();
    await expect(page.getByRole('button', { name: /Ghế C5,/i })).toHaveAttribute('aria-pressed', 'true');

    await page.goto(`${stack.webBaseUrl}/movies/thanh-pho-khong-ngu`);
    await page.getByTestId('hero-book-cta').click();
    await expect(page.getByRole('heading', { name: 'Thành phố không ngủ' })).toBeVisible();
    await expect(page.getByText(/CGV Đồng Khởi · Rạp 4 · 18:15/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Ghế C5,/i })).toHaveAttribute('aria-pressed', 'false');
  });

  test('Cinema schedule opens the canonical seat map and ignores a conflicting URL time', async ({ page }) => {
    await page.goto(`${stack.webBaseUrl}/cinemas/cgv-vincom-dong-khoi`);
    const movies = page.getByRole('region', { name: 'Danh sách phim và suất chiếu' });
    const cityMovie = movies.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Thành phố không ngủ' }) });
    await expect(cityMovie.getByRole('link', { name: /^19:30/ })).toHaveCount(0);
    await page.getByRole('button', { name: /05\/11/ }).click();
    await expect(page.getByRole('button', { name: /05\/11/ })).toHaveAttribute('aria-pressed', 'true');
    await cityMovie.getByRole('link', { name: /^19:30/ }).click();
    const seatsPath = '/showtimes/cgv-dong-khoi-slot-tp-05-1/seats';
    await expect(page).toHaveURL(`${stack.webBaseUrl}${seatsPath}`);
    await expect(page.getByRole('heading', { name: 'Thành phố không ngủ' })).toBeVisible();
    await expect(page.getByText(/CGV Đồng Khởi · Rạp 4 · 19:30/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Ghế C5,/i })).toBeEnabled();

    await page.goto(`${stack.webBaseUrl}${seatsPath}?time=00%3A01`);
    await expect(page.getByText(/CGV Đồng Khởi · Rạp 4 · 19:30/)).toBeVisible();
    await expect(page.getByText(/00:01/)).toHaveCount(0);

    await page.goto(`${stack.webBaseUrl}/cinemas/bhd-star-bitexco`);
    await expect(page.getByRole('heading', { name: 'BHD Star Cineplex Bitexco' })).toBeVisible();
    await expect(page.getByText('Rạp chưa có lịch chiếu công bố.')).toBeVisible();
  });

  test('Guest A-01 -> A-02 keeps session unauthenticated, validates strict paste/focus, and runs axe at three CSS viewport widths', async ({
    page,
    context,
  }, testInfo) => {
    const email = 'e2e.a02.guest@example.com';

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${stack.webBaseUrl}/auth/register`);

    await page.getByLabel(/Họ và tên/i).fill('Trần Minh Quân');
    await page.getByLabel(/Địa chỉ Email/i).fill(email);
    await page.getByLabel(/^Mật khẩu khởi tạo$/i).fill('chuyen tau cuoi he 2026');
    await page.getByLabel(/^Xác nhận mật khẩu$/i).fill('chuyen tau cuoi he 2026');
    await page.getByRole('checkbox', { name: /Điều khoản dịch vụ/i }).check({ force: true });
    await page.getByRole('button', { name: 'TẠO TÀI KHOẢN CINEMEMBER NGAY' }).click();

    const regSuccess = page.getByTestId('registration-success-view');
    await expect(regSuccess).toBeVisible();
    await expect(regSuccess).not.toHaveAttribute('aria-live', 'polite');

    const regSuccessHeading = page.getByRole('heading', { name: 'Yêu cầu đăng ký đã được tiếp nhận' });
    await expect(regSuccessHeading).toBeFocused();

    const resendBtn = page.getByTestId('resend-verification-btn');
    await expect(resendBtn).toBeEnabled();
    await expect(resendBtn).toHaveAttribute('data-sakuga-button', 'true');

    const originalClaim = await stack.getLatestVerificationOtp(email);
    expect(originalClaim.claimId).toBeTruthy();
    await stack.advanceClockMs(61_000);

    // Intake succeeds first, then the Identity worker commits a replacement OTP.
    await resendBtn.click();
    await expect(page.getByTestId('resend-status-message')).toBeVisible();
    await expect(resendBtn).toBeDisabled();
    await expect.poll(async () => {
      const { claimId } = await stack.getLatestVerificationOtp(email);
      return Boolean(claimId && claimId !== originalClaim.claimId);
    }).toBe(true);

    // Carry the submitted address through client navigation without putting it in the URL.
    await page.getByTestId('go-verify-email-link').click();
    await expect(page).toHaveURL(/\/auth\/verify-email$/);
    await expect(page.getByLabel('Địa chỉ Email')).toHaveValue(email);

    // Desktop 1440px visual & WCAG audit
    const desktopAxe = await new AxeBuilder({ page }).analyze();
    expect(desktopAxe.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('verify-email-desktop.png'),
      fullPage: false,
    });

    // Narrow 320 CSS px reflow & WCAG audit
    await page.setViewportSize({ width: 320, height: 740 });
    const overflow320 = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow320.scrollWidth).toBeLessThanOrEqual(overflow320.clientWidth);
    const axe320 = await new AxeBuilder({ page }).analyze();
    expect(axe320.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('verify-email-320px.png'),
      fullPage: false,
    });

    // Exercise layout at 640 CSS px. Browser zoom and assistive technology require a separate check.
    await page.setViewportSize({ width: 640, height: 800 });
    const overflow640 = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow640.scrollWidth).toBeLessThanOrEqual(overflow640.clientWidth);
    const axe640 = await new AxeBuilder({ page }).analyze();
    expect(axe640.violations).toEqual([]);

    // Restore Desktop and verify reduced-motion + strict OTP paste (#17, #18)
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });

    // Invalid mixed-character paste is rejected in full without partial digit fill (#17)
    await page.getByTestId('otp-box-0').focus();
    await page.evaluate(() => {
      const box = document.querySelector('[data-testid="otp-box-0"]');
      if (!box) throw new Error('Missing otp-box-0');
      const dt = new DataTransfer();
      dt.setData('text/plain', '12ab56');
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('verify-error-alert')).toBeVisible();
    await expect(page.getByTestId('otp-box-0')).toHaveValue('');

    const latest = await stack.getLatestVerificationOtp(email);
    expect(latest.otp).toMatch(/^\d{6}$/);

    const releaseVerify = Promise.withResolvers<void>();
    await page.route('**/api/auth/verification/verify', async (route) => {
      await releaseVerify.promise;
      await route.continue();
    }, { times: 1 });
    try {
      const sent = page.waitForRequest('**/api/auth/verification/verify');
      await page.evaluate((otp) => {
        const box = document.querySelector('[data-testid="otp-box-0"]');
        if (!box) throw new Error('Missing otp-box-0');
        const dt = new DataTransfer();
        dt.setData('text/plain', `${otp.slice(0, 3)}-${otp.slice(3)}`);
        box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, latest.otp!);
      await sent;
      await expect(page.getByTestId('otp-box-0')).toHaveValue(latest.otp![0]!);
      await expect(page.getByTestId('otp-box-5')).toHaveValue(latest.otp![5]!);
      const emailInput = page.getByLabel('Địa chỉ Email');
      await expect(emailInput).not.toBeEditable();
      await expect(page.getByTestId('verify-resend-btn')).toBeDisabled();
      await emailInput.press('End');
      await emailInput.press('Backspace');
      await expect(emailInput).toHaveValue(email);
      await testInfo.attach('R02 pending verification', {
        contentType: 'image/png',
        body: await page.screenshot({
          path: testInfo.outputPath('r02-verify-pending.png'),
          mask: [page.getByTestId('verify-otp-grid')],
          maskColor: '#181818',
        }),
      });
    } finally {
      releaseVerify.resolve();
    }
    await expect(page.getByTestId('verify-email-success')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Email đã được xác minh' })).toBeFocused();
    await expect(page.getByTestId('verify-success-login-link')).toHaveAttribute('href', '/auth/login');

    // Decision 3.1A: 0 sessions issued for unauthenticated verification (cookie jar & DB empty)
    expect(await stack.countActiveSessions(email)).toBe(0);
    expect(await context.cookies()).toEqual([]);

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const login = page.getByTestId('verify-success-login-link');
    const activate = testInfo.project.use.hasTouch ? 'tap' : 'click';
    await login[activate]();
    await expect(page.locator('[data-sakuga-auth-canvas]')).toHaveAttribute('data-sakuga-action', 'confirm');
    await expect(page).toHaveURL(/\/auth\/login$/);
    await page.getByLabel(/Email hoặc Số điện thoại/i).fill(email);
    await page.getByLabel(/^Mật khẩu$/i).fill('chuyen tau cuoi he 2026');
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await expect(page).toHaveURL(/\/($|profile)/, { timeout: 15_000 });
    await page.goto(`${stack.webBaseUrl}/profile`);
    await expect(page.getByText('Email đã xác minh', { exact: true })).toBeVisible();
  });

  test('OTP controls play Sakuga for a pointer and respect keyboard and reduced motion', async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`${stack.webBaseUrl}/auth/verify-email`);

    const submit = page.getByTestId('verify-submit-btn');
    const resend = page.getByTestId('verify-resend-btn');
    const wedges = page.locator('[data-sakuga-auth-wedges]').filter({ visible: true });
    const canvas = page.locator('[data-sakuga-auth-canvas]');
    const activate = testInfo.project.use.hasTouch ? 'tap' : 'click';
    await expect(submit).toBeEnabled();

    await page.getByTestId('otp-box-0')[activate]();
    await expect(canvas).toHaveAttribute('data-sakuga-action', 'input-focus');
    await page.keyboard.type('0');
    await expect(canvas).toHaveAttribute('data-sakuga-action', 'input-type');
    await expect(page.getByTestId('otp-box-0')).toHaveValue('0');
    await expect(page.getByTestId('otp-box-1')).toBeFocused();
    await expect(canvas).toBeHidden();

    await resend[activate]();
    await expect(page.getByTestId('verify-error-alert')).toBeVisible();
    await expect(wedges.locator('path')).toHaveAttribute('d', /\S/);
    await expect(wedges).toHaveCount(0);

    await submit.press('Enter');
    await expect(page.getByTestId('verify-error-alert')).toBeVisible();
    await expect(canvas).toBeHidden();
    await expect(wedges).toHaveCount(0);

    await submit[activate]();
    await expect(canvas).toHaveAttribute('data-sakuga-action', 'confirm');
    await expect(canvas).toBeVisible();
    // Focus and route transitions may scroll while the pointer feedback is playing.
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await expect(canvas).toHaveAttribute('data-sakuga-action', 'confirm');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(canvas).toBeHidden();
    await expect(wedges).toHaveCount(0);
    await page.getByTestId('otp-box-1')[activate]();
    await page.keyboard.type('3');
    await expect(page.getByTestId('otp-box-1')).toHaveValue('3');
    await expect(canvas).toBeHidden();
    await submit[activate]();
    await expect(page.getByTestId('verify-error-alert')).toBeVisible();
    await expect(canvas).toBeHidden();
    await expect(wedges).toHaveCount(0);
  });

  test('Authenticated unverified user gets server/UI blocked at booking, keeps custom seat draft across 2 showtimes, verifies, and unlocks server hold (#5, #18, #19)', async ({
    page,
    context,
  }, testInfo) => {
    const email = 'unverified.customer@test.cinora.local';
    const password = 'unverified valid passphrase 99';
    const returnedShowtimeId = 'cgv-dong-khoi-slot-dk-04-2';
    const selectedSeatId = 'C5';
    const mutationHeaders = { origin: stack.webBaseUrl, 'content-type': 'application/json' };

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${stack.webBaseUrl}/auth/login`);

    await page.getByLabel(/Email hoặc Số điện thoại/i).fill(email);
    await page.getByLabel(/^Mật khẩu$/i).fill(password);
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();

    await expect(page).toHaveURL(/\/($|profile)/, { timeout: 15_000 });
    expect((await context.cookies()).length).toBeGreaterThan(0);
    const initialSession = await stack.getLatestSession(email);
    expect(initialSession?.id).toBeTruthy();
    const initialSessionCount = await stack.countActiveSessions(email);
    expect(initialSessionCount).toBeGreaterThanOrEqual(1);

    // Server-side /api/hold MUST reject unverified customer with 403 (`#5`)
    const unverifiedHoldRes = await page.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: mutationHeaders,
      data: { showtimeId: returnedShowtimeId, seatIds: [selectedSeatId] },
    });
    expect(unverifiedHoldRes.status()).toBe(403);
    expect(await unverifiedHoldRes.json()).toMatchObject({
      error: { code: AuthErrorCode.EMAIL_VERIFICATION_REQUIRED },
    });

    // Profile banner displays live A-02 CTA WITHOUT wrapping banner in role="status" (`#18`)
    await page.goto(`${stack.webBaseUrl}/profile`);
    const profileBanner = page.getByTestId('profile-email-unverified-banner');
    await expect(profileBanner).toBeVisible();
    await expect(profileBanner).not.toHaveAttribute('role', 'status');
    await expect(page.getByTestId('profile-send-verification-btn')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('profile-unverified.png'),
      fullPage: false,
    });
    const profileAxe = await new AxeBuilder({ page }).analyze();
    expect(profileAxe.violations).toEqual([]);

    // Custom seat drafts are isolated across 2 distinct showtimes (`#5`)
    await page.goto(
      `${stack.webBaseUrl}/booking/chuyen-tau-cuoi-he/seats?showtimeId=cgv-dong-khoi-slot-dk-04-1&time=18%3A15`
    );
    await page.getByRole('button', { name: /Ghế C4,/i }).click();
    await expect(page.getByRole('button', { name: /Ghế C4,/i })).toHaveAttribute('aria-pressed', 'true');

    const releaseSession = Promise.withResolvers<void>();
    await page.route('**/api/auth/get-session', async (route) => {
      await releaseSession.promise;
      await route.fulfill({
        status: 503,
        json: { code: AuthErrorCode.AUTH_UNAVAILABLE, message: 'Không thể kiểm tra trạng thái đăng nhập.' },
      });
    });
    const confirm = page.getByRole('button', { name: /^XÁC NHẬN$/i });
    try {
      await page.goto(
        `${stack.webBaseUrl}/booking/chuyen-tau-cuoi-he/seats?showtimeId=${returnedShowtimeId}&time=19%3A30`
      );
      await page.getByRole('button', { name: /Ghế C5,/i }).click();
      await expect(page.getByRole('button', { name: /Ghế C5,/i })).toHaveAttribute('aria-pressed', 'true');
      await confirm.press('Enter');
      await expect(page.getByRole('alert').filter({ hasText: 'Đang kiểm tra trạng thái đăng nhập.' })).toBeInViewport();
      await expect(page.getByRole('link', { name: /^XÁC NHẬN$/i })).toHaveCount(0);
      await testInfo.attach('R01 unresolved session', {
        contentType: 'image/png',
        body: await page.screenshot({ path: testInfo.outputPath('r01-session-loading.png') }),
      });
    } finally {
      releaseSession.resolve();
    }
    await expect(page.getByRole('alert').filter({ hasText: 'Chưa thể kiểm tra trạng thái đăng nhập.' })).toBeInViewport();
    await testInfo.attach('R01 session refresh error', {
      contentType: 'image/png',
      body: await page.screenshot({ path: testInfo.outputPath('r01-session-error.png') }),
    });
    await page.unroute('**/api/auth/get-session');
    await confirm.press('Enter');
    await expect(page.getByTestId('booking-verification-gate')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('booking-gate.png'),
      fullPage: false,
    });

    await confirm.press('Enter');
    await expect(page.getByTestId('booking-verification-gate')).toHaveAttribute('role', 'alert');

    // Follow verify-email CTA preserving exact showtime returnTo
    await page.getByTestId('booking-verify-email-link').click();
    await expect(page).toHaveURL(/\/auth\/verify-email\?returnTo=.*slot-dk-04-2/);
    await expect(page.getByTestId('verify-email-locked-input')).toHaveValue(email);

    // Clear A-01 initial cooldown so authenticated resend emits fresh queued message (`#19`)
    await stack.advanceClockMs(61_000);
    await stack.clearRateLimits();

    await page.getByTestId('verify-resend-btn').click();
    await expect(page.getByTestId('verify-resend-info')).toHaveText(AUTHENTICATED_VERIFICATION_SENT_MESSAGE);

    const latest = await stack.getLatestVerificationOtp(email);
    expect(latest.otp).toMatch(/^\d{6}$/);

    // Fill 6 OTP boxes via real keyboard typing
    await page.getByTestId('otp-box-0').focus();
    await page.keyboard.type(latest.otp!);
    await expect(page.getByTestId('verify-email-success')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Email đã được xác minh' })).toBeFocused();
    expect((await stack.getLatestSession(email))?.id).toBe(initialSession?.id);
    expect(await stack.countActiveSessions(email)).toBe(initialSessionCount);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const continueAfterVerification = page.getByTestId('verify-success-continue-link');
    const activate = testInfo.project.use.hasTouch ? 'tap' : 'click';
    const canvas = page.locator('[data-sakuga-auth-canvas]');
    const verificationCanvas = await canvas.elementHandle();
    await continueAfterVerification[activate]();
    await expect(canvas).toHaveAttribute('data-sakuga-action', 'confirm');

    // Returned seamlessly to showtime #2 with gate cleared AND seat C5 preserved (`#5`)!
    await expect(page).toHaveURL(/\/booking\/chuyen-tau-cuoi-he\/seats\?showtimeId=cgv-dong-khoi-slot-dk-04-2/);
    await expect(page.getByTestId('booking-verification-gate')).toHaveCount(0);
    expect(await verificationCanvas.evaluate((element) => element.isConnected)).toBe(true);
    await expect(page.getByRole('button', { name: /Ghế C5,/i })).toHaveAttribute('aria-pressed', 'true');

    // Server-side /api/hold now succeeds (201) after verification, and UI navigation to /combo does NOT leak orphan holds (`#5`)
    const verifiedHoldRes = await page.request.post(`${stack.webBaseUrl}/api/hold`, {
      headers: mutationHeaders,
      data: { showtimeId: returnedShowtimeId, seatIds: [selectedSeatId] },
    });
    expect(verifiedHoldRes.status()).toBe(201);
    const { data: hold } = await verifiedHoldRes.json() as { data: CreateHoldResponse };
    expect(hold.holdId).toBeTruthy();
    try {
      expect(hold.showtimeId).toBe(returnedShowtimeId);
      expect(hold.seats.map(({ id }) => id)).toEqual([selectedSeatId]);
    } finally {
      const released = await page.request.delete(`${stack.webBaseUrl}/api/hold`, {
        headers: mutationHeaders,
        data: { holdId: hold.holdId, reason: 'USER_CANCELLED' },
      });
      expect(released.status()).toBe(200);
      expect(await released.json()).toMatchObject({ data: { released: true } });
    }
    const inventory = await page.request.get(
      `${stack.webBaseUrl}/api/seats?showtimeId=${returnedShowtimeId}`,
      { headers: { 'cache-control': 'no-cache' } }
    );
    expect(inventory.status()).toBe(200);
    const { data: seatMap } = await inventory.json() as { data: SeatMapDto };
    expect(seatMap.seats.find(({ id }) => id === selectedSeatId)?.status).toBe(SeatStatus.AVAILABLE);

    const holdCalls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/hold')) holdCalls.push(req.method());
    });
    await page.getByRole('link', { name: /XÁC NHẬN/i }).click();
    await expect(page).toHaveURL(/\/booking\/chuyen-tau-cuoi-he\/combo/, { timeout: 15_000 });
    expect(holdCalls).toEqual([]);

    await page.goto(`${stack.webBaseUrl}/auth/verify-email`);
    const result = page.getByTestId('verify-email-success');
    await expect(result.getByTestId('verify-success-continue-link')).toHaveAttribute('href', '/profile');
    const wedges = page.locator('[data-sakuga-auth-wedges]');
    const verificationWedges = await wedges.elementHandle();
    await result.getByRole('link', { name: 'Khám phá lịch chiếu phim' })[activate]();
    await expect(wedges.locator('path')).toHaveAttribute('d', /\S/);
    await expect(page).toHaveURL(/\/$/);
    expect(await verificationWedges.evaluate((element) => element.isConnected)).toBe(true);
  });
});
