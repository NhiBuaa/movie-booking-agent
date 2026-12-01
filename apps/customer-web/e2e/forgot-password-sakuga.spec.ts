import { expect, test } from '@playwright/test';
import { withObservedSakugaWedge } from './helpers/sakuga-wedge-observer.ts';

const OTP_CODE = '012345';
const GRANT_TOKEN = 'rgt_e2e_sakuga_grant_token_001';
const STRONG_PASSWORD = 'CinoraDarkCinemaStrongPassword#2026';

test.describe('S31 — Forgot Password Sakuga Motion Alignment', () => {
  test('Step 1 applies Sakuga Input & Primary CTA across wizard transition while keeping exit link plain', async ({
    page,
    isMobile,
  }) => {
    await page.route('**/api/auth/forgot-password/request', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }),
      });
    });

    await page.goto('/auth/forgot-password');

    const main = page.locator('#main-content');
    const fxCanvas = main.locator('[data-sakuga-fx-canvas]');
    const emailInput = page.getByTestId('recovery-email-input');
    const sendBtn = page.getByTestId('recovery-send-otp-btn');

    await expect(main.locator('[data-sakuga-wedges]')).toHaveCount(1);
    await expect(fxCanvas).toHaveCount(1);
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(0);
    await expect(emailInput).toHaveAttribute('data-sakuga-input', '');
    await expect(sendBtn).toHaveAttribute('data-sakuga-primary-button', '');
    await expect(sendBtn).not.toHaveAttribute('data-sakuga-button');
    await expect(page.getByTestId('recovery-back-to-login-link')).not.toHaveAttribute(
      'data-sakuga-button'
    );
    await expect(page.getByTestId('recovery-back-to-login-link')).not.toHaveAttribute(
      'data-sakuga-primary-button'
    );

    await emailInput.focus();
    await expect(fxCanvas).toHaveAttribute('data-playing', '');
    await emailInput.fill('sakuga.step1@example.co');
    await emailInput.type('m');
    await expect(fxCanvas).toHaveAttribute('data-playing', '');

    if (isMobile) await sendBtn.tap();
    else await sendBtn.click();

    await expect(page.getByTestId('recovery-entered-email')).toBeVisible();
    // Persistent FX canvas survives Step 1 -> Step 2 transition cleanly and settles afterwards
    await expect(fxCanvas).toHaveCount(1);
    await expect(fxCanvas).not.toHaveAttribute('data-playing', { timeout: 3000 });
  });

  test('Step 2 "Thay đổi địa chỉ email" plays Button - Secondary across step change while staying instant on keyboard and reduced motion', async ({
    page,
    isMobile,
  }) => {
    await page.route('**/api/auth/forgot-password/request', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }),
      });
    });

    await page.goto('/auth/forgot-password');
    await page.getByTestId('recovery-email-input').fill('sakuga.change@example.com');
    if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
    else await page.getByTestId('recovery-send-otp-btn').click();

    const main = page.locator('#main-content');
    const wedges = main.locator('[data-sakuga-wedges]');
    const wedgePath = wedges.locator('path');
    const changeEmailBtn = page.getByTestId('recovery-change-email-btn');

    await expect(changeEmailBtn).toBeVisible();
    await expect(changeEmailBtn).toHaveAttribute('data-sakuga-button', '');
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(1);

    // Clicking/tapping returns to Step 1 immediately while wizard-level wedges continue playing
    const changeEmailWedge = await withObservedSakugaWedge(wedgePath, async () => {
      if (isMobile) await changeEmailBtn.tap();
      else await changeEmailBtn.click();
      await expect(page.getByTestId('recovery-email-input')).toBeVisible();
    });
    expect(changeEmailWedge).toMatch(/^M/);
    await expect(wedges).toBeHidden({ timeout: 1500 });

    // Re-enter Step 2 to test keyboard Enter + reduced motion
    if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
    else await page.getByTestId('recovery-send-otp-btn').click();

    await expect(changeEmailBtn).toBeVisible();
    await changeEmailBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('recovery-email-input')).toBeVisible();
    await expect(wedges).toBeHidden();

    // Reduced motion disables Sakuga wedges for pointer interaction
    if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
    else await page.getByTestId('recovery-send-otp-btn').click();
    await expect(changeEmailBtn).toBeVisible();

    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (isMobile) await changeEmailBtn.tap();
    else await changeEmailBtn.click();
    await expect(page.getByTestId('recovery-email-input')).toBeVisible();
    await expect(wedges).toBeHidden();
  });

  test('Step 2 "Gửi lại mã OTP" enables Button - Secondary only after cooldown while keeping OTP boxes, primary CTA, and guest link plain', async ({
    page,
    isMobile,
  }) => {
    let resendCalls = 0;
    await page.route('**/api/auth/forgot-password/request', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }),
      });
    });
    await page.route('**/api/auth/forgot-password/resend', async (route) => {
      resendCalls += 1;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }),
      });
    });

    await page.clock.install();
    await page.goto('/auth/forgot-password');

    await page.getByTestId('recovery-email-input').fill('sakuga.resend@example.com');
    if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
    else await page.getByTestId('recovery-send-otp-btn').click();

    const main = page.locator('#main-content');
    const wedges = main.locator('[data-sakuga-wedges]');
    const wedgePath = wedges.locator('path');

    // During cooldown: only "Thay đổi địa chỉ email" has Button - Secondary; 6 OTP boxes have Input; CTA has Primary; Guest link plain
    await expect(page.getByTestId('recovery-resend-cooldown')).toBeVisible();
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(1);
    for (let i = 0; i < 6; i += 1) {
      await expect(page.getByTestId(`recovery-otp-box-${i}`)).toHaveAttribute('data-sakuga-input', '');
      await expect(page.getByTestId(`recovery-otp-box-${i}`)).not.toHaveAttribute('data-sakuga-button');
    }
    await expect(page.getByTestId('recovery-verify-otp-btn')).toHaveAttribute(
      'data-sakuga-primary-button',
      ''
    );
    await expect(page.getByTestId('recovery-verify-otp-btn')).not.toHaveAttribute('data-sakuga-button');
    await expect(page.getByTestId('recovery-guest-discovery-btn')).not.toHaveAttribute(
      'data-sakuga-button'
    );
    await expect(page.getByTestId('recovery-guest-discovery-btn')).not.toHaveAttribute(
      'data-sakuga-primary-button'
    );

    // Advance clock past 60s cooldown (real RAF continues running for Sakuga)
    await page.clock.fastForward(61_000);

    const resendBtn = page.getByTestId('recovery-resend-otp-btn');
    await expect(resendBtn).toBeEnabled();
    await expect(resendBtn).toHaveAttribute('data-sakuga-button', '');
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(2);

    const resendWedge = await withObservedSakugaWedge(wedgePath, async () => {
      if (isMobile) await resendBtn.tap();
      else await resendBtn.click();
      expect(resendCalls).toBe(1);
      await expect(page.getByTestId('recovery-resend-cooldown')).toBeVisible();
    });
    expect(resendWedge).toMatch(/^M/);
    await expect(wedges).toBeHidden({ timeout: 2500 });
  });

  test('Step 3 eye toggles apply CSS scope squash-stretch transform and wedges while DONE state stays clean', async ({
    page,
    isMobile,
  }) => {
    await page.route('**/api/auth/forgot-password/request', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, message: 'Accepted', cooldownSeconds: 60 }),
      });
    });
    await page.route('**/api/auth/forgot-password/verify-otp', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          verified: true,
          resetGrantToken: GRANT_TOKEN,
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

    await page.goto('/auth/forgot-password');
    await page.getByTestId('recovery-email-input').fill('sakuga.step3@example.com');
    if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
    else await page.getByTestId('recovery-send-otp-btn').click();

    for (let i = 0; i < 6; i += 1) {
      await page.getByTestId(`recovery-otp-box-${i}`).fill(OTP_CODE[i]!);
    }
    if (isMobile) await page.getByTestId('recovery-verify-otp-btn').tap();
    else await page.getByTestId('recovery-verify-otp-btn').click();

    const main = page.locator('#main-content');
    const wedges = main.locator('[data-sakuga-wedges]');
    const wedgePath = wedges.locator('path');
    const eyeNew = page.getByTestId('recovery-toggle-new-password');
    const eyeConfirm = page.getByTestId('recovery-toggle-confirm-password');

    await expect(eyeNew).toBeVisible();
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(2);
    await expect(eyeNew).toHaveAttribute('data-sakuga-button', '');
    await expect(eyeConfirm).toHaveAttribute('data-sakuga-button', '');

    if (isMobile) {
      const wedgeNew = await withObservedSakugaWedge(wedgePath, async () => {
        await eyeNew.tap();
        await expect(page.getByTestId('recovery-new-password-input')).toHaveAttribute('type', 'text');
      });
      expect(wedgeNew).toMatch(/^M/);
      await expect(wedges).toBeHidden({ timeout: 1500 });

      const wedgeConfirm = await withObservedSakugaWedge(wedgePath, async () => {
        await eyeConfirm.tap();
        await expect(page.getByTestId('recovery-confirm-password-input')).toHaveAttribute('type', 'text');
      });
      expect(wedgeConfirm).toMatch(/^M/);
      await expect(wedges).toBeHidden({ timeout: 1500 });
    } else {
      // Hold pointer down briefly to verify sakugaStyles.scope actually applies transform scale + will-change
      const box = await eyeNew.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await page.mouse.down();
      await expect(eyeNew).toHaveAttribute('data-sakuga-pressing', '');
      await expect(eyeNew).toHaveCSS('will-change', 'transform');
      await expect
        .poll(() => eyeNew.evaluate((el) => getComputedStyle(el).transform))
        .not.toBe('none');
      const wedgeEye = await withObservedSakugaWedge(wedgePath, async () => {
        await page.mouse.up();
        await expect(page.getByTestId('recovery-new-password-input')).toHaveAttribute('type', 'text');
      });
      expect(wedgeEye).toMatch(/^M/);
      await expect(wedges).toBeHidden({ timeout: 1500 });
    }

    const saveBtn = page.getByTestId('recovery-save-password-btn');
    await expect(page.getByTestId('recovery-new-password-input')).toHaveAttribute('data-sakuga-input', '');
    await expect(page.getByTestId('recovery-confirm-password-input')).toHaveAttribute('data-sakuga-input', '');
    await expect(saveBtn).toHaveAttribute('data-sakuga-primary-button', '');

    await page.getByTestId('recovery-new-password-input').fill(STRONG_PASSWORD);
    await page.getByTestId('recovery-confirm-password-input').fill(STRONG_PASSWORD);
    if (isMobile) await saveBtn.tap();
    else await saveBtn.click();

    await expect(page.getByTestId('recovery-done-panel')).toBeVisible();
    await expect(main.locator('[data-sakuga-button]')).toHaveCount(0);
    await expect(main.locator('[data-sakuga-primary-button]')).toHaveCount(0);
    await expect(main.locator('[data-sakuga-input]')).toHaveCount(0);
    await expect(main.locator('[data-sakuga-wedges]')).toHaveCount(1);
    await expect(main.locator('[data-sakuga-fx-canvas]')).toHaveCount(1);
    await expect(main.locator('[data-sakuga-fx-canvas]')).not.toHaveAttribute('data-playing', { timeout: 3000 });
    await expect(page.getByTestId('recovery-go-login-btn')).not.toHaveAttribute('data-sakuga-button');
    await expect(page.getByTestId('recovery-go-login-btn')).not.toHaveAttribute('data-sakuga-primary-button');
  });
});
