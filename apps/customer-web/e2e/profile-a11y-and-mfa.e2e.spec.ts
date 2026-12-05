import fs from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { startRealAuthE2EStack, type RealE2EStack } from './helpers/real-stack.ts';

const ARTIFACT_SCRATCH_DIR =
  'C:/Users/NhiBuaa/.gemini/antigravity/brain/c93f9bd5-db5d-415e-bf81-9bc84d5cee2d/scratch';

test.describe('T034 Profile S27, /help Q163, Dual-OTP Paste, Password Modal Escape, MFA Multi-Tab & WCAG 2.2 A/AA (320px & 200% Zoom)', () => {
  test.setTimeout(180_000);
  let stack: RealE2EStack;

  test.beforeAll(async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    fs.mkdirSync(ARTIFACT_SCRATCH_DIR, { recursive: true });
    stack = await startRealAuthE2EStack();
    const clockRes = await fetch(`${stack.controlUrl}/clock/set`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nowIso: new Date().toISOString() }),
    });
    expect(clockRes.status).toBe(200);
  });

  test.afterAll(async () => {
    await stack?.close();
  });

  test.beforeEach(async () => {
    await stack.clearRateLimits();
  });

  test('enforces real-browser multi-tab MFA_REQUIRED AUTH_LOCK_NAME serialization, cinora.auth.coord.v1 race protection & RECOVER_SESSION', async ({
    browser,
  }) => {
    const mfaEmail = 'registered.007@test.cinora.local';
    const mfaPassword = 'm\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n';
    const otherEmail = 'verified.customer@test.cinora.local';
    const otherPassword = 'correct horse battery staple';

    const enableRes = await fetch(`${stack.controlUrl}/test/mfa/enable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: mfaEmail, secretBase32: 'JBSWY3DPEHPK3PXP' }),
    });
    expect(enableRes.status).toBe(200);

    try {
      // Phase A: Lost-ACK timeout on VERIFY -> stays on MFA -> RECOVER_SESSION recovers existing SID cleanly
      const ctx = await browser.newContext();
      const tab1 = await ctx.newPage();

      await tab1.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
      await tab1.getByLabel(/Email hoặc Số điện thoại/i).fill(mfaEmail);
      await tab1.getByLabel(/^Mật khẩu$/i).fill(mfaPassword);
      await tab1.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
      await expect(tab1.getByTestId('login-mfa-step')).toBeVisible();
      await expect(tab1).toHaveURL(/\/auth\/login/);
      expect(await stack.countActiveSessions(mfaEmail)).toBe(0);

      // Web Lock MUST be released while waiting for user to type OTP
      const lockFreeWhileTyping = await tab1.evaluate(async () => {
        let acquired = false;
        await navigator.locks.request('cinora.auth.session.v1', { ifAvailable: true }, async (lock) => {
          acquired = lock !== null;
        });
        return acquired;
      });
      expect(lockFreeWhileTyping).toBe(true);

      // Forward VERIFY to server using isolated Node fetch so server creates SESSION_CREATED, then abort browser response
      let interceptOnce = true;
      await tab1.route('**/api/auth/verify-mfa', async (route) => {
        if (interceptOnce) {
          interceptOnce = false;
          const req = route.request();
          await fetch(req.url(), {
            method: req.method(),
            headers: await req.allHeaders(),
            body: req.postData() ?? undefined,
          });
          await route.abort('timedout');
          return;
        }
        await route.continue();
      });

      const totpRes = await fetch(`${stack.controlUrl}/test/mfa/totp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretBase32: 'JBSWY3DPEHPK3PXP' }),
      });
      const { totpCode } = (await totpRes.json()) as { totpCode: string };

      await tab1.getByLabel(/Mã xác thực 6 số|Mã dự phòng/i).fill(totpCode);
      await tab1.getByTestId('mfa-verify-submit-btn').click();
      await expect(tab1.getByTestId('mfa-recover-session-btn')).toBeVisible();
      expect(await stack.countActiveSessions(mfaEmail)).toBe(1);

      // Clicking RECOVER_SESSION recovers the SAME session cleanly without creating a 2nd session
      await tab1.getByTestId('mfa-recover-session-btn').click();
      await tab1.waitForURL(`${stack.webBaseUrl}/profile`);
      await expect(tab1.getByTestId('profile-email-display')).toContainText(mfaEmail);
      expect(await stack.countActiveSessions(mfaEmail)).toBe(1);

      await tab1.getByTestId('logout-current-btn').click();
      await expect(tab1.getByTestId('profile-email-display')).toHaveCount(0);
      await ctx.close();

      // Phase B: Cross-tab race via cinora.auth.coord.v1 (Tab 1 paused at MFA; Tab 2 signs in as Account B -> Tab 1 cancels stale VERIFY)
      const raceCtx = await browser.newContext();
      const raceTab1 = await raceCtx.newPage();
      const raceTab2 = await raceCtx.newPage();

      await raceTab1.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
      await raceTab1.getByLabel(/Email hoặc Số điện thoại/i).fill(mfaEmail);
      await raceTab1.getByLabel(/^Mật khẩu$/i).fill(mfaPassword);
      await raceTab1.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
      await expect(raceTab1.getByTestId('login-mfa-step')).toBeVisible();

      // Tab 2 signs in as verified.customer (updates cinora.auth.coord.v1 epoch & session cookie)
      await raceTab2.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
      await raceTab2.getByLabel(/Email hoặc Số điện thoại/i).fill(otherEmail);
      await raceTab2.getByLabel(/^Mật khẩu$/i).fill(otherPassword);
      await raceTab2.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
      await raceTab2.waitForURL(`${stack.webBaseUrl}/profile`);
      await expect(raceTab2.getByTestId('profile-email-display')).toContainText(otherEmail);

      // Even before BroadcastChannel delivery settles, Tab 1 submitting MFA checks cinora.auth.coord.v1 inside lock -> MUST NOT overwrite Account B!
      const totp2 = (await (await fetch(`${stack.controlUrl}/test/mfa/totp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretBase32: 'JBSWY3DPEHPK3PXP' }),
      })).json()) as { totpCode: string };

      await raceTab1.getByLabel(/Mã xác thực 6 số|Mã dự phòng/i).fill(totp2.totpCode);
      await raceTab1.getByTestId('mfa-verify-submit-btn').click();
      await raceTab2.reload();
      await expect(raceTab2.getByTestId('profile-email-display')).toContainText(otherEmail);
      expect(await stack.countActiveSessions(mfaEmail)).toBe(0);
      await raceTab2.getByTestId('logout-current-btn').click();
      await raceCtx.close();
    } finally {
      await fetch(`${stack.controlUrl}/test/mfa/disable`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: mfaEmail }),
      }).catch(() => undefined);
    }
  });

  test('verifies /help Q163, /profile WCAG 2.2 A/AA on desktop, 320 CSS px & 200% zoom, fail-closed email-change unavailable state + API 503 guards, Escape focus return & password change', async ({
    page,
  }, testInfo) => {
    // 1. /help Q163 FAQ guidance + WCAG 2.2 AA scan
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${stack.webBaseUrl}/help`);
    const q163Btn = page.getByRole('button', { name: /Q163/i });
    await q163Btn.click();
    await expect(page.getByText(/tuyệt đối không bỏ qua xác minh OTP hộp thư cũ/i)).toBeVisible();
    await expect(page.getByText(/khôi phục hộp thư qua nhà cung cấp email/i)).toBeVisible();

    const helpAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(helpAxe.violations).toEqual([]);

    // 2. Sign in to /profile
    await page.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
    await page.getByLabel(/Email hoặc Số điện thoại/i).fill('verified.customer@test.cinora.local');
    await page.getByLabel(/^Mật khẩu$/i).fill('correct horse battery staple');
    await page.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
    await page.waitForURL(`${stack.webBaseUrl}/profile`);
    await expect(page.getByTestId('profile-email-display')).toContainText('verified.customer@test.cinora.local');

    // PR-30-R02: Default runtime renders truthful unavailable state with zero interactive OTP promises
    await expect(page.getByTestId('email-change-unavailable-notice')).toBeVisible();
    await expect(page.getByTestId('email-change-unavailable-notice')).toContainText(/Tạm thời chưa khả dụng/i);
    await expect(page.getByTestId('toggle-email-change-btn')).toHaveCount(0);
    await expect(page.getByTestId('email-change-initiate-form')).toHaveCount(0);

    // Direct API bypass attempts via BFF AND direct Identity fail closed with 503 SERVICE_UNAVAILABLE
    const bffBypassStatus = await page.evaluate(async () => {
      const res = await fetch('/api/profile/email-change/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: 'correct horse battery staple',
          newEmail: 'bypass-should-fail@test.cinora.local',
        }),
      });
      return { status: res.status, body: await res.json() };
    });
    expect(bffBypassStatus.status).toBe(503);
    expect((bffBypassStatus.body as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');

    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((c) => c.name.includes('session_token'));
    expect(sessionCookie).toBeDefined();
    const directIdentityBypassRes = await stack.requestIdentity('/api/v1/identity/profile/email-change/initiate', {
      method: 'POST',
      headers: {
        Origin: stack.webBaseUrl,
        Cookie: `${sessionCookie!.name}=${sessionCookie!.value}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'correct horse battery staple',
        newEmail: 'direct-bypass-should-fail@test.cinora.local',
      }),
    });
    expect(directIdentityBypassRes.status).toBe(503);
    expect(((await directIdentityBypassRes.json()) as { code: string }).code).toBe('SERVICE_UNAVAILABLE');

    const checkNoOpenReq = await fetch(`${stack.controlUrl}/test/email-change/otps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'verified.customer@test.cinora.local' }),
    });
    expect(checkNoOpenReq.status).toBe(404);

    // Desktop 1440px axe scan + screenshot + 44x44 CSS px target verification
    const desktopAxe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(desktopAxe.violations).toEqual([]);

    for (const tid of ['open-change-password-btn', 'logout-current-btn', 'save-personal-btn']) {
      const box = await page.getByTestId(tid).boundingBox();
      expect(box, `Missing boundingBox for ${tid}`).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    await page.screenshot({
      path: path.join(ARTIFACT_SCRATCH_DIR, `profile-s27-desktop-${testInfo.project.name}.png`),
      fullPage: true,
    });

    // 3. Verify logout button layout/label, cinema select chevron spacing, save toast style/copy, and Escape focus return
    const logoutBtn = page.getByTestId('logout-current-btn');
    await expect(logoutBtn).toHaveText('Đăng xuất');
    const [logoutSvgBox, logoutSpanBox] = await Promise.all([
      logoutBtn.locator('svg').boundingBox(),
      logoutBtn.locator('span').boundingBox(),
    ]);
    expect(logoutSvgBox).not.toBeNull();
    expect(logoutSpanBox).not.toBeNull();
    const svgMidY = logoutSvgBox!.y + logoutSvgBox!.height / 2;
    const spanMidY = logoutSpanBox!.y + logoutSpanBox!.height / 2;
    expect(Math.abs(svgMidY - spanMidY)).toBeLessThan(6);

    const cinemaSelectPadRight = await page
      .locator('#pref-cinema-select')
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
    expect(cinemaSelectPadRight).toBeGreaterThanOrEqual(40);

    await page.locator('#profile-name-input').fill('Khách Hàng Đã Cập Nhật');
    await page.getByTestId('save-personal-btn').click();
    const toast = page.getByTestId('profile-toast');
    await expect(toast).toHaveText('Đã lưu thông tin hồ sơ.');
    const toastStyle = await toast.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, border: cs.borderColor };
    });
    expect(toastStyle.bg).not.toBe('rgb(26, 26, 26)');
    expect(toastStyle.border).not.toBe('rgb(218, 41, 28)');

    const openPwBtn = page.getByTestId('open-change-password-btn');
    await openPwBtn.click();
    const modal = page.getByTestId('change-password-modal');
    await expect(modal).toBeVisible();
    await modal.locator('#modal-current-password').fill('correct horse battery staple');
    await modal.locator('#modal-new-password').fill('short');
    await modal.locator('#modal-confirm-password').fill('short');
    await modal.getByTestId('change-password-submit-btn').click();
    const modalErr = modal.getByTestId('change-password-error');
    await expect(modalErr).toBeVisible();
    const [errSvgBox, errSpanBox] = await Promise.all([
      modalErr.locator('svg').boundingBox(),
      modalErr.locator('span').boundingBox(),
    ]);
    expect(errSvgBox).not.toBeNull();
    expect(errSpanBox).not.toBeNull();
    expect(errSpanBox!.x).toBeGreaterThan(errSvgBox!.x + errSvgBox!.width - 1);

    // Tab switch (`visibilitychange`) must preserve modal & typed password inputs in RAM
    await modal.locator('#modal-new-password').fill('DraftStrong#Keep2026!');
    await modal.locator('#modal-confirm-password').fill('DraftStrong#Keep2026!');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(300);
    await expect(modal).toBeVisible();
    await expect(modal.locator('#modal-current-password')).toHaveValue('correct horse battery staple');
    await expect(modal.locator('#modal-new-password')).toHaveValue('DraftStrong#Keep2026!');
    await expect(modal.locator('#modal-confirm-password')).toHaveValue('DraftStrong#Keep2026!');

    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    const focusedTestId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    expect(focusedTestId).toBe('open-change-password-btn');

    // 4. Separate viewport check A: 320 CSS px narrow width -> 0 horizontal overflow & 0 axe violations
    await page.setViewportSize({ width: 320, height: 640 });
    const overflow320 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow320).toBe(false);
    const axe320 = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(axe320.violations).toEqual([]);
    await page.screenshot({
      path: path.join(ARTIFACT_SCRATCH_DIR, `profile-s27-320px-${testInfo.project.name}.png`),
      fullPage: true,
    });

    // 5. Separate check B: 200% Zoom (640 CSS px reflow width + 200% root text size) -> 0 overflow & 0 axe violations
    await page.setViewportSize({ width: 640, height: 480 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const overflow200 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow200).toBe(false);
    const axe200 = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(axe200.violations).toEqual([]);
    await page.screenshot({
      path: path.join(ARTIFACT_SCRATCH_DIR, `profile-s27-zoom200-${testInfo.project.name}.png`),
      fullPage: true,
    });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    // 6. Password Change -> revokes sessions, redirects to `/auth/login`, shows one-time success banner, does NOT replay on refresh, & ignores raw ?notice query
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByTestId('open-change-password-btn').click();
    const openModal = page.getByTestId('change-password-modal');
    await expect(openModal).toBeVisible();
    const newStrongPwd = 'Updated#StrongPass2026_E2E!';
    await openModal.locator('#modal-current-password').fill('correct horse battery staple');
    await openModal.locator('#modal-new-password').fill(newStrongPwd);
    await openModal.locator('#modal-confirm-password').fill(newStrongPwd);
    await openModal.getByTestId('change-password-submit-btn').click();

    await page.waitForURL(/\/auth\/login$/);
    await expect(page.getByTestId('login-password-changed-notice')).toContainText(/Đã đổi mật khẩu thành công/i);
    expect(await stack.countActiveSessions('verified.customer@test.cinora.local')).toBe(0);

    // Reload MUST NOT replay single-use transition notice; raw ?notice=password-changed MUST NOT forge banner
    await page.reload();
    await expect(page.getByTestId('login-password-changed-notice')).toHaveCount(0);
    await page.goto(`${stack.webBaseUrl}/auth/login?notice=password-changed`);
    await expect(page.getByTestId('login-password-changed-notice')).toHaveCount(0);
    await page.goto(`${stack.webBaseUrl}/auth/login`);

    // Log back in with new password, scroll to bottom on /profile, click Logout, verify page scrolls back to top cleanly
    await page.getByLabel(/Email hoặc Số điện thoại/i).fill('verified.customer@test.cinora.local');
    await page.getByLabel(/^Mật khẩu$/i).fill(newStrongPwd);
    await page.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
    await page.waitForURL(`${stack.webBaseUrl}/`);
    await page.goto(`${stack.webBaseUrl}/profile`);
    await expect(page.getByTestId('logout-current-btn')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const scrollBeforeLogout = await page.evaluate(() => window.scrollY);
    expect(scrollBeforeLogout).toBeGreaterThan(100);
    await page.getByTestId('logout-current-btn').click();
    await expect(page.getByTestId('profile-unauthenticated')).toBeVisible();
    await page.waitForFunction(() => window.scrollY <= 5, { timeout: 3000 });
    const gateGap = await page.getByTestId('profile-unauthenticated').evaluate((root) => {
      const card = root.querySelector('section[aria-label="Yêu cầu đăng nhập"]');
      const breadcrumb = card?.previousElementSibling;
      if (!card || !breadcrumb) return -1;
      return card.getBoundingClientRect().top - breadcrumb.getBoundingClientRect().bottom;
    });
    expect(gateGap).toBeGreaterThanOrEqual(16);
  });

  test('verifies opt-in T031-harness dual-OTP clipboard paste -> commit email change UI & 44x44 targets', async ({
    browser,
  }, testInfo) => {
    const gatedStack = await startRealAuthE2EStack({ enableEmailChangeV2Harness: true });
    let ctx: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    try {
      const clockRes = await fetch(`${gatedStack.controlUrl}/clock/set`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nowIso: new Date().toISOString() }),
      });
      expect(clockRes.status).toBe(200);

      ctx = await browser.newContext();
      const page = await ctx.newPage();

      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${gatedStack.webBaseUrl}/auth/login?next=%2Fprofile`);
      await page.getByLabel(/Email hoặc Số điện thoại/i).fill('verified.customer@test.cinora.local');
      await page.getByLabel(/^Mật khẩu$/i).fill('correct horse battery staple');
      await page.getByRole('button', { name: /Đăng Nhập Vào Cinoragent/i }).click();
      await page.waitForURL(`${gatedStack.webBaseUrl}/profile`);

      for (const tid of ['toggle-email-change-btn', 'refresh-email-change-btn']) {
        const box = await page.getByTestId(tid).boundingBox();
        expect(box, `Missing boundingBox for ${tid}`).not.toBeNull();
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }

      await page.getByTestId('toggle-email-change-btn').click();
      await expect(page.getByTestId('email-change-initiate-form')).toBeVisible();
      await page.getByLabel('Địa chỉ email mới').fill('verified.customer.renamed@test.cinora.local');
      await page.getByLabel('Mật khẩu hiện tại').fill('correct horse battery staple');
      await page.getByTestId('submit-email-initiate-btn').click();
      await expect(page.getByTestId('email-change-pending-card')).toBeVisible();
      await page.screenshot({
        path: path.join(ARTIFACT_SCRATCH_DIR, `profile-s27-email-change-${testInfo.project.name}.png`),
        fullPage: true,
      });

      const otpRes = await fetch(`${gatedStack.controlUrl}/test/email-change/otps`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'verified.customer@test.cinora.local' }),
      });
      expect(otpRes.status).toBe(200);
      const otps = (await otpRes.json()) as { oldOtp: string; newOtp: string };
      expect(otps.oldOtp).toMatch(/^\d{6}$/);
      expect(otps.newOtp).toMatch(/^\d{6}$/);

      await page.evaluate(
        ({ codeNew, codeOld }) => {
          const triggerPaste = (selector: string, val: string) => {
            const el = document.querySelector(selector) as HTMLInputElement;
            const dt = new DataTransfer();
            dt.setData('text/plain', val);
            el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          };
          triggerPaste('[data-testid="new-otp-input"]', ` ${codeNew.slice(0, 3)}-${codeNew.slice(3)} `);
          triggerPaste('[data-testid="old-otp-input"]', codeOld);
        },
        { codeNew: otps.newOtp, codeOld: otps.oldOtp }
      );
      await expect(page.getByTestId('new-otp-input')).toHaveValue(otps.newOtp);
      await expect(page.getByTestId('old-otp-input')).toHaveValue(otps.oldOtp);

      await page.getByTestId('submit-new-otp-btn').click();
      await expect(page.getByTestId('new-otp-status-badge')).toContainText(/Đã xác minh/i);
      await page.getByTestId('submit-old-otp-btn').click();
      await expect(page.getByTestId('commit-email-change-btn')).toBeVisible();

      await page.getByTestId('commit-email-change-btn').click();
      await expect(page.getByTestId('profile-email-display')).toContainText('verified.customer.renamed@test.cinora.local');
      expect(await gatedStack.countActiveSessions('verified.customer.renamed@test.cinora.local')).toBeGreaterThanOrEqual(1);
    } finally {
      await ctx?.close();
      await gatedStack.close();
    }
  });
});
