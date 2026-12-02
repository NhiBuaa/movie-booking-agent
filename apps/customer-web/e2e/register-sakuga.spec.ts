import AxeBuilder from '@axe-core/playwright';
import { UNIFIED_VERIFICATION_RESEND_MESSAGE } from '@platform/contracts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { withObservedSakugaWedge } from './helpers/sakuga-wedge-observer.ts';

const UNIFIED_MESSAGE =
  'Yêu cầu đăng ký đã được tiếp nhận. Nếu địa chỉ email hợp lệ và chưa có tài khoản, hướng dẫn xác minh tài khoản sẽ được gửi đến hộp thư của bạn. Nếu bạn đã có tài khoản từ trước, vui lòng đăng nhập hoặc sử dụng chức năng khôi phục mật khẩu.';

async function activateVisibleControl(control: Locator, isMobile: boolean) {
  await control.scrollIntoViewIfNeeded();
  // Scroll events reset the effect. Let Playwright's automatic scroll settle before clicking.
  await control.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  if (isMobile) await control.tap();
  else await control.click();
}

async function mockRegistration(page: Page) {
  await page.route('**/api/auth/register', (route) =>
    route.fulfill({ json: { success: true, message: UNIFIED_MESSAGE } })
  );
}

test('register secondary buttons & both password eye toggles stay aligned and play Sakuga wedges', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/register');

  const card = page.locator('#main-content');
  const googleBtn = card.getByRole('button', { name: 'Tiếp tục với Google' });
  const pwdInput = page.locator('#reg-password');
  const confirmInput = page.locator('#reg-confirm-password');
  const eyeBtnPwd = card.getByRole('button', { name: 'Hiển thị mật khẩu khởi tạo' });
  const eyeBtnConfirm = card.getByRole('button', { name: 'Hiển thị mật khẩu xác nhận' });
  const wedges = card.locator('[data-sakuga-auth-wedges]');
  const wedgePath = wedges.locator('path');

  const pwdBox = await pwdInput.boundingBox();
  const eye1Before = await eyeBtnPwd.boundingBox();
  expect(pwdBox).not.toBeNull();
  expect(eye1Before).not.toBeNull();
  expect(eye1Before!.x + eye1Before!.width).toBeGreaterThanOrEqual(pwdBox!.x + pwdBox!.width - 12);

  const confirmBox = await confirmInput.boundingBox();
  const eye2Before = await eyeBtnConfirm.boundingBox();
  expect(confirmBox).not.toBeNull();
  expect(eye2Before).not.toBeNull();
  expect(eye2Before!.x + eye2Before!.width).toBeGreaterThanOrEqual(
    confirmBox!.x + confirmBox!.width - 12
  );

  const googleWedge = await withObservedSakugaWedge(wedgePath, async () => {
    await activateVisibleControl(googleBtn, isMobile);
    await expect(page.getByTestId('sso-placeholder-notice')).toBeVisible();
  });
  expect(googleWedge).toMatch(/^M/);
  await expect(wedges).toBeHidden({ timeout: 1500 });

  const eye1Wedge = await withObservedSakugaWedge(wedgePath, async () => {
    await activateVisibleControl(eyeBtnPwd, isMobile);
    await expect(pwdInput).toHaveAttribute('type', 'text');
  });
  const eye1Pressed = card.getByRole('button', { name: 'Ẩn mật khẩu khởi tạo' });
  await expect(eye1Pressed).toHaveAttribute('aria-pressed', 'true');
  expect(eye1Wedge).toMatch(/^M/);
  const eye1After = await eye1Pressed.boundingBox();
  expect(Math.abs(eye1After!.x - eye1Before!.x)).toBeLessThan(6);
  await expect(wedges).toBeHidden({ timeout: 1500 });

  const eye2Wedge = await withObservedSakugaWedge(wedgePath, async () => {
    await activateVisibleControl(eyeBtnConfirm, isMobile);
    await expect(confirmInput).toHaveAttribute('type', 'text');
  });
  const eye2Pressed = card.getByRole('button', { name: 'Ẩn mật khẩu xác nhận' });
  await expect(eye2Pressed).toHaveAttribute('aria-pressed', 'true');
  expect(eye2Wedge).toMatch(/^M/);
  const eye2After = await eye2Pressed.boundingBox();
  expect(Math.abs(eye2After!.x - eye2Before!.x)).toBeLessThan(6);
  await expect(wedges).toBeHidden({ timeout: 1500 });
});

test('terms checkbox plays Sakuga VFX on pointer/tap and stays instant on keyboard Space or reduced motion', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/register');

  const termsCheckbox = page.getByRole('checkbox', {
    name: /Điều khoản dịch vụ.*Chính sách bảo mật/i,
  });
  const termsLabel = page.locator('label[for="reg-terms"]');
  const fxCanvas = page.locator('[data-sakuga-checkbox-canvas]');

  await expect(termsCheckbox).not.toBeChecked();
  await expect(fxCanvas).not.toHaveAttribute('data-playing');

  await activateVisibleControl(termsLabel, isMobile);

  await expect(termsCheckbox).toBeChecked();
  await expect(fxCanvas).toHaveAttribute('data-playing', '');
  await expect.poll(() => fxCanvas.evaluate((node) => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
  await expect(fxCanvas).not.toHaveAttribute('data-playing', { timeout: 2500 });

  await termsCheckbox.focus();
  await page.keyboard.press('Space');
  await expect(termsCheckbox).not.toBeChecked();
  await expect(termsCheckbox).toBeFocused();
  await expect(fxCanvas).not.toHaveAttribute('data-playing');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (isMobile) await termsLabel.tap();
  else await termsLabel.click();

  await expect(termsCheckbox).toBeChecked();
  await expect(fxCanvas).not.toHaveAttribute('data-playing');
});

test('register plays Sakuga Input and Confirm, passes WCAG axe, and carries Sakuga into OTP', async ({
  page,
  isMobile,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockRegistration(page);
  await page.route('**/api/auth/get-session', (route) =>
    route.fulfill({ json: { success: true, data: null, timestamp: new Date().toISOString() } })
  );
  await page.route('**/api/auth/verification/request', (route) =>
    route.fulfill({ json: { accepted: true, message: UNIFIED_VERIFICATION_RESEND_MESSAGE, cooldownSeconds: 60 } })
  );

  await page.goto('/auth/register');

  const card = page.locator('#main-content');
  const canvas = card.locator('[data-sakuga-auth-canvas]');
  await expect(canvas).toHaveCount(1);
  for (const selector of [
    '#reg-full-name',
    '#reg-phone',
    '#reg-email',
    '#reg-password',
    '#reg-confirm-password',
  ]) {
    await expect(card.locator(selector)).toHaveAttribute('data-sakuga-input', '');
    await expect(card.locator(selector)).not.toHaveAttribute('data-sakuga-button');
  }
  const registerBtn = card.getByRole('button', { name: 'TẠO TÀI KHOẢN CINEMEMBER NGAY' });
  await expect(registerBtn).toHaveAttribute('data-sakuga-confirm', '');
  await expect(registerBtn).not.toHaveAttribute('data-sakuga-button');
  await expect(card.getByRole('link', { name: 'Đăng nhập ngay' })).not.toHaveAttribute(
    'data-sakuga-button'
  );
  await expect(
    card.getByRole('link', { name: /Tiếp tục với tư cách Khách/i })
  ).not.toHaveAttribute('data-sakuga-button');

  // Verify NFC length guide updates & zero horizontal overflow + zero Axe violations on Form view
  await activateVisibleControl(page.locator('#reg-full-name'), isMobile);
  await expect(canvas).toHaveAttribute('data-sakuga-action', 'input-focus');
  await page.keyboard.type('N');
  await expect(canvas).toHaveAttribute('data-sakuga-action', 'input-type');
  await page.locator('#reg-full-name').fill('Nguyễn Minh Anh');
  await page.locator('#reg-email').fill('minhanh@example.com');
  await page.locator('#reg-password').fill('CinoraPassphrase2026!');
  await expect(page.getByTestId('password-nfc-counter')).toHaveText('21 / 128 ký tự (NFC)');
  await page.locator('#reg-confirm-password').fill('CinoraPassphrase2026!');
  await expect(page.getByTestId('confirm-password-feedback')).toContainText('đã khớp');

  const formOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(formOverflow.scrollWidth).toBeLessThanOrEqual(formOverflow.clientWidth);

  const formAxe = await new AxeBuilder({ page }).analyze();
  expect(formAxe.violations).toEqual([]);

  const termsLabel = page.locator('label[for="reg-terms"]');
  if (isMobile) await termsLabel.tap();
  else await termsLabel.click();

  await activateVisibleControl(registerBtn, isMobile);
  await expect(canvas).toHaveAttribute('data-sakuga-action', 'confirm');
  await expect(canvas).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('sakuga-register-confirm.png') });

  await expect(page.getByTestId('registration-success-view')).toBeVisible();
  await expect(canvas).toBeHidden({ timeout: 3000 });
  await expect(page.getByTestId('registration-success-message')).toContainText(UNIFIED_MESSAGE);
  const resendBtn = page.getByTestId('resend-verification-btn');
  await expect(resendBtn).toBeEnabled();
  await expect(resendBtn).toHaveAttribute('data-sakuga-button', 'true');
  await expect(page.getByTestId('go-verify-email-link')).toHaveAttribute('href', '/auth/verify-email');

  // Zero session cookie issued after registration
  expect(await page.evaluate(() => document.cookie)).toBe('');

  const successOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(successOverflow.scrollWidth).toBeLessThanOrEqual(successOverflow.clientWidth);

  const successAxe = await new AxeBuilder({ page }).analyze();
  expect(successAxe.violations).toEqual([]);

  const wedges = card.locator('[data-sakuga-auth-wedges]');
  expect(await withObservedSakugaWedge(wedges.locator('path'), () =>
    activateVisibleControl(resendBtn, isMobile)
  )).toMatch(/^M/);
  await expect(page.getByTestId('resend-status-message')).toBeVisible();
  await expect(resendBtn).toBeDisabled();
  await expect(wedges).toBeHidden();

  const receiptCanvas = await canvas.elementHandle();
  await expect(canvas).toBeHidden();
  await activateVisibleControl(page.getByTestId('go-verify-email-link'), isMobile);
  await expect(canvas).toHaveAttribute('data-sakuga-action', 'confirm');
  await expect(canvas).toBeVisible();
  await expect(wedges).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('sakuga-otp-transition.png') });
  // The dev server may fetch or compile the OTP route on its first visit.
  await expect(page).toHaveURL(/\/auth\/verify-email$/, { timeout: 15_000 });
  await expect(page.getByTestId('verify-email-input')).toHaveValue('minhanh@example.com');
  expect(await receiptCanvas.evaluate((element) => element.isConnected)).toBe(true);
});

for (const [label, destination] of [
  ['Quay về đăng nhập', /\/auth\/login$/],
  ['Khôi phục mật khẩu', /\/auth\/forgot-password$/],
] as const) {
  test(`receipt plays Sakuga Secondary for ${label}`, async ({ page, isMobile }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await mockRegistration(page);
    await page.goto('/auth/register');

    await page.locator('#reg-full-name').fill('Nguyễn Minh Anh');
    await page.locator('#reg-email').fill('minhanh@example.com');
    await page.locator('#reg-password').fill('CinoraPassphrase2026!');
    await expect(page.getByTestId('password-nfc-counter')).toHaveText('21 / 128 ký tự (NFC)');
    await page.locator('#reg-confirm-password').fill('CinoraPassphrase2026!');
    await page.getByRole('checkbox', { name: /Điều khoản dịch vụ/i }).check({ force: true });
    await page.getByRole('button', { name: 'TẠO TÀI KHOẢN CINEMEMBER NGAY' }).press('Enter');

    const receipt = page.getByTestId('registration-success-view');
    const wedges = page.locator('#main-content [data-sakuga-auth-wedges]');
    expect(await withObservedSakugaWedge(wedges.locator('path'), () =>
      activateVisibleControl(receipt.getByRole('link', { name: label }), isMobile)
    )).toMatch(/^M/);
    await expect(page).toHaveURL(destination, { timeout: 15_000 });
  });
}
