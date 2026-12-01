import { expect, test } from '@playwright/test';

const OTP_SECRET = '012345';
const GRANT_SECRET = 'rgt_e2e_zero_leak_grant_token_999';
const PWD_SECRET = 'ZeroLeakCinoraStrongPassword#2026';

test('T042 — autoComplete semantics, 0-secret in DOM/URL/Storage/Cookie, Hotline, Sakuga Step 3 eye scope, and 404 legacy reset routes', async ({
  page,
  isMobile,
}) => {
  await page.route('**/api/auth/forgot-password/request', async (route) => {
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        message: 'Accepted',
        cooldownSeconds: 60,
        estimatedExpiryMinutes: 15,
      }),
    });
  });

  await page.route('**/api/auth/forgot-password/verify-otp', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        verified: true,
        resetGrantToken: GRANT_SECRET,
        grantExpiresAt: '2026-12-01T00:00:00.000Z',
      }),
    });
  });

  await page.route('**/api/auth/forgot-password/confirm', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        message: 'Done',
        identityPasswordUpdated: true,
        identitySessionsRevoked: true,
        coreSyncStatus: 'PENDING_PROPAGATION',
        nextStep: 'SIGN_IN_REQUIRED',
        revokedClientSessionMatched: false,
        currentClientSessionInvalidated: false,
      }),
    });
  });

  // 1. Legacy reset token routes MUST return 404 (tokenless OTP model)
  for (const legacyUrl of ['/reset-password', '/reset-password/tok123', '/auth/forgot-password/reset', '/auth/forgot-password/reset/tok123']) {
    const res = await page.request.get(legacyUrl);
    expect(res.status()).toBe(404);
  }

  // 2. Step 1 Email: Hotline 1900-CINORA, autoComplete=email, ZERO Sakuga buttons inside #main-content
  await page.goto('/auth/forgot-password');
  await expect(page.getByTestId('recovery-support-hotline-card')).toContainText('1900-CINORA');
  await expect(page.getByTestId('recovery-email-input')).toHaveAttribute('autocomplete', 'email');
  await expect(page.getByTestId('recovery-email-input')).not.toHaveAttribute('data-sakuga-button');
  await expect(page.getByTestId('recovery-send-otp-btn')).not.toHaveAttribute('data-sakuga-button');
  await expect(page.locator('#main-content [data-sakuga-button]')).toHaveCount(0);

  await page.getByTestId('recovery-email-input').fill('sec.audit@example.com');
  if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
  else await page.getByTestId('recovery-send-otp-btn').click();

  // 3. Step 2 OTP: autoComplete=one-time-code on box 0 only, Guest D-01 link -> /movies,
  //    Sakuga ONLY on secondary "Thay đổi địa chỉ email" during cooldown (0 on OTP boxes / primary CTA / Guest link)
  await expect(page.getByTestId('recovery-otp-box-0')).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(page.getByTestId('recovery-otp-box-1')).toHaveAttribute('autocomplete', 'off');
  await expect(page.getByTestId('recovery-guest-discovery-btn')).toHaveAttribute('href', '/movies');
  await expect(page.locator('#main-content [data-sakuga-button]')).toHaveCount(1);
  await expect(page.getByTestId('recovery-change-email-btn')).toHaveAttribute('data-sakuga-button', '');
  await expect(page.getByTestId('recovery-verify-otp-btn')).not.toHaveAttribute('data-sakuga-button');
  await expect(page.getByTestId('recovery-guest-discovery-btn')).not.toHaveAttribute('data-sakuga-button');

  for (let i = 0; i < 6; i += 1) {
    await page.getByTestId(`recovery-otp-box-${i}`).fill(OTP_SECRET[i]!);
  }
  if (isMobile) await page.getByTestId('recovery-verify-otp-btn').tap();
  else await page.getByTestId('recovery-verify-otp-btn').click();

  // 4. Step 3 New Password: autoComplete=new-password, ZERO grant/OTP leak in DOM/URL/Storage/Cookie
  const pwdInput = page.getByTestId('recovery-new-password-input');
  const confirmInput = page.getByTestId('recovery-confirm-password-input');
  await expect(pwdInput).toBeVisible();
  await expect(pwdInput).toHaveAttribute('autocomplete', 'new-password');
  await expect(confirmInput).toHaveAttribute('autocomplete', 'new-password');

  const leakStateStep3 = await page.evaluate(() => ({
    html: document.body.innerHTML,
    href: window.location.href,
    ls: JSON.stringify(window.localStorage),
    ss: JSON.stringify(window.sessionStorage),
    cookie: document.cookie,
  }));
  expect(leakStateStep3.html).not.toContain(GRANT_SECRET);
  expect(leakStateStep3.href).not.toContain(GRANT_SECRET);
  expect(leakStateStep3.ls).not.toContain(GRANT_SECRET);
  expect(leakStateStep3.ss).not.toContain(GRANT_SECRET);
  expect(leakStateStep3.cookie).not.toContain(GRANT_SECRET);
  expect(leakStateStep3.html).not.toContain(OTP_SECRET);
  expect(leakStateStep3.ls).not.toContain(OTP_SECRET);

  // 5. Sakuga scope on Step 3: ONLY the 2 eye toggles have [data-sakuga-button]
  const card = page.locator('#main-content');
  await expect(card.locator('[data-sakuga-button]')).toHaveCount(2);
  await expect(pwdInput).not.toHaveAttribute('data-sakuga-button');
  await expect(confirmInput).not.toHaveAttribute('data-sakuga-button');
  await expect(page.getByTestId('recovery-save-password-btn')).not.toHaveAttribute('data-sakuga-button');

  const eyeNew = page.getByTestId('recovery-toggle-new-password');
  const wedges = card.locator('[data-sakuga-wedges]');
  const wedgePath = wedges.locator('path');

  // Pointer click/tap triggers Sakuga wedges on Step 3 eye toggle
  if (isMobile) await eyeNew.tap();
  else await eyeNew.click();
  await expect(pwdInput).toHaveAttribute('type', 'text');
  await expect(eyeNew).toHaveAttribute('aria-pressed', 'true');
  await expect(wedgePath).toHaveAttribute('d', /^M/, { timeout: 1500 });
  await expect(wedges).toBeHidden({ timeout: 1500 });

  // Keyboard toggle stays instant without Sakuga wedges
  const eyeConfirm = page.getByTestId('recovery-toggle-confirm-password');
  await eyeConfirm.focus();
  await page.keyboard.press('Enter');
  await expect(confirmInput).toHaveAttribute('type', 'text');
  await expect(eyeConfirm).not.toHaveAttribute('data-sakuga-pressing');
  await expect(wedges).toBeHidden();

  // Reduced motion disables Sakuga wedges for pointer click too
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (isMobile) await eyeNew.tap();
  else await eyeNew.click();
  await expect(pwdInput).toHaveAttribute('type', 'password');
  await expect(wedges).toBeHidden();

  await pwdInput.fill(PWD_SECRET);
  await confirmInput.fill(PWD_SECRET);
  if (isMobile) await page.getByTestId('recovery-save-password-btn').tap();
  else await page.getByTestId('recovery-save-password-btn').click();

  await expect(page.getByTestId('recovery-done-panel')).toBeVisible();
  const doneHtml = await page.evaluate(() => document.body.innerHTML);
  expect(doneHtml).not.toContain(GRANT_SECRET);
  expect(doneHtml).not.toContain(PWD_SECRET);
});

test('T042 — Guest D-01 flow navigates to /movies for browsing while BR-02 blocks anonymous booking holds', async ({
  page,
  isMobile,
}) => {
  await page.route('**/api/auth/forgot-password/request', async (route) => {
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        message: 'Accepted',
        cooldownSeconds: 60,
        estimatedExpiryMinutes: 15,
      }),
    });
  });

  await page.goto('/auth/forgot-password');
  await page.getByTestId('recovery-email-input').fill('guest.browse@example.com');
  if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
  else await page.getByTestId('recovery-send-otp-btn').click();

  const guestBtn = page.getByTestId('recovery-guest-discovery-btn');
  await expect(guestBtn).toBeVisible();
  if (isMobile) await guestBtn.tap();
  else await guestBtn.click();

  await expect(page).toHaveURL(/\/movies$/);

  // BR-02: Anonymous guest browsing from D-01 cannot create seat holds (401 Unauthenticated)
  const anonHoldStatus = await page.evaluate(async () => {
    const res = await fetch('/api/hold', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ showtimeId: 'slot-dk-04-1', seatIds: ['A1'] }),
    });
    return res.status;
  });
  expect(anonHoldStatus).toBe(401);
});
