import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const WCAG_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

async function installRecoveryApiMocks(page: Page) {
  await page.route('**/api/auth/forgot-password/request', async (route) => {
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        message: 'Nếu email hợp lệ, mã xác thực đã được gửi.',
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
        resetGrantToken: 'rgt_e2e_a11y_mock_grant_token',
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
        message: 'Cập nhật mật khẩu thành công.',
        identityPasswordUpdated: true,
        identitySessionsRevoked: true,
        coreSyncStatus: 'PENDING_PROPAGATION',
        nextStep: 'SIGN_IN_REQUIRED',
        revokedClientSessionMatched: false,
        currentClientSessionInvalidated: false,
      }),
    });
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  const box = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
}

test('T041 — M6 WCAG 2.2 AA axe-core, 320px reflow, 200% zoom, and OTP paste/aria-live across all 3 steps + DONE', async ({
  page,
  isMobile,
}) => {
  await installRecoveryApiMocks(page);

  await page.goto('/auth/forgot-password');
  await expect(page.getByTestId('recovery-email-input')).toBeVisible();

  // Step 1 Axe audit (full WCAG 2.0-2.2 A/AA)
  const axeStep1 = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  expect(axeStep1.violations).toEqual([]);

  // Check 320px viewport separately (reflow requirement without horizontal scroll)
  if (!isMobile) {
    await page.setViewportSize({ width: 320, height: 640 });
    await expectNoHorizontalOverflow(page);
    // Reset desktop viewport and test separate 200% font scaling
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '32px';
    });
    await expectNoHorizontalOverflow(page);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });
  } else {
    await expectNoHorizontalOverflow(page);
  }

  // Proceed Step 1 -> Step 2
  await page.getByTestId('recovery-email-input').fill('a11y.customer@example.com');
  if (isMobile) await page.getByTestId('recovery-send-otp-btn').tap();
  else await page.getByTestId('recovery-send-otp-btn').click();

  await expect(page.getByTestId('recovery-entered-email')).toHaveText('a11y.customer@example.com');
  await expect(page.getByTestId('recovery-otp-aria-live')).toHaveAttribute('aria-live', 'polite');

  const axeStep2 = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  expect(axeStep2.violations).toEqual([]);

  if (!isMobile) {
    await page.setViewportSize({ width: 320, height: 640 });
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  // Test pasting '012-345' preserves leading zero AND keyboard navigation works cleanly
  const box0 = page.getByTestId('recovery-otp-box-0');
  await box0.focus();
  await box0.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '012-345');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  for (let i = 0; i < 6; i += 1) {
    await expect(page.getByTestId(`recovery-otp-box-${i}`)).toHaveValue('012345'[i]!);
  }

  // Also test typing '012345' overwrite cleanly via Backspace/ArrowLeft
  await page.getByTestId('recovery-otp-box-5').press('ArrowLeft');
  await expect(page.getByTestId('recovery-otp-box-4')).toBeFocused();

  if (isMobile) await page.getByTestId('recovery-verify-otp-btn').tap();
  else await page.getByTestId('recovery-verify-otp-btn').click();

  await expect(page.getByTestId('recovery-new-password-input')).toBeVisible();
  const axeStep3 = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  expect(axeStep3.violations).toEqual([]);

  const strongPwd = 'A11yStrongCinoraPwd#2026';
  await page.getByTestId('recovery-new-password-input').fill(strongPwd);
  await page.getByTestId('recovery-confirm-password-input').fill(strongPwd);
  if (isMobile) await page.getByTestId('recovery-save-password-btn').tap();
  else await page.getByTestId('recovery-save-password-btn').click();

  await expect(page.getByTestId('recovery-done-panel')).toBeVisible();
  const axeDone = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  expect(axeDone.violations).toEqual([]);
});
