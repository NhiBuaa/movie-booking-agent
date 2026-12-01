import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { withObservedSakugaWedge } from './helpers/sakuga-wedge-observer.ts';

const UNIFIED_MESSAGE =
  'Yêu cầu đăng ký đã được tiếp nhận. Nếu địa chỉ email hợp lệ và chưa có tài khoản, hướng dẫn xác minh tài khoản sẽ được gửi đến hộp thư của bạn. Nếu bạn đã có tài khoản từ trước, vui lòng đăng nhập hoặc sử dụng chức năng khôi phục mật khẩu.';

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
  const wedges = card.locator('[data-sakuga-wedges]');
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
    if (isMobile) await googleBtn.tap();
    else await googleBtn.click();
    await expect(page.getByTestId('sso-placeholder-notice')).toBeVisible();
  });
  expect(googleWedge).toMatch(/^M/);
  await expect(wedges).toBeHidden({ timeout: 1500 });

  const eye1Wedge = await withObservedSakugaWedge(wedgePath, async () => {
    if (isMobile) await eyeBtnPwd.tap();
    else await eyeBtnPwd.click();
    await expect(pwdInput).toHaveAttribute('type', 'text');
  });
  const eye1Pressed = card.getByRole('button', { name: 'Ẩn mật khẩu khởi tạo' });
  await expect(eye1Pressed).toHaveAttribute('aria-pressed', 'true');
  expect(eye1Wedge).toMatch(/^M/);
  const eye1After = await eye1Pressed.boundingBox();
  expect(Math.abs(eye1After!.x - eye1Before!.x)).toBeLessThan(6);
  await expect(wedges).toBeHidden({ timeout: 1500 });

  const eye2Wedge = await withObservedSakugaWedge(wedgePath, async () => {
    if (isMobile) await eyeBtnConfirm.tap();
    else await eyeBtnConfirm.click();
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

  if (isMobile) await termsLabel.tap();
  else await termsLabel.click();

  await expect(termsCheckbox).toBeChecked();
  await expect(fxCanvas).toHaveAttribute('data-playing', '');
  expect(await fxCanvas.evaluate((node) => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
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

test('register page applies Sakuga Input & Primary CTA, keeps exit links plain, submits into neutral success view, zero overflow, and passes WCAG axe audit', async ({
  page,
  isMobile,
}) => {
  await page.route('**/api/auth/register', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        message: UNIFIED_MESSAGE,
      }),
    });
  });

  await page.goto('/auth/register');

  const card = page.locator('#main-content');
  const fxCanvas = card.locator('[data-sakuga-fx-canvas]');
  await expect(fxCanvas).toHaveCount(1);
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
  await expect(registerBtn).toHaveAttribute('data-sakuga-primary-button', '');
  await expect(registerBtn).not.toHaveAttribute('data-sakuga-button');
  await expect(card.getByRole('link', { name: 'Đăng nhập ngay' })).not.toHaveAttribute(
    'data-sakuga-button'
  );
  await expect(
    card.getByRole('link', { name: /Tiếp tục với tư cách Khách/i })
  ).not.toHaveAttribute('data-sakuga-button');

  // Verify Sakuga input reaction, NFC length guide updates, zero horizontal overflow, and zero Axe violations
  await page.locator('#reg-full-name').focus();
  await expect(fxCanvas).toHaveAttribute('data-playing', '');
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

  if (isMobile) await registerBtn.tap();
  else await registerBtn.click();

  await expect(page.getByTestId('registration-success-view')).toBeVisible();
  await expect(fxCanvas).not.toHaveAttribute('data-playing', { timeout: 3000 });
  await expect(page.getByTestId('registration-success-message')).toContainText(UNIFIED_MESSAGE);
  const resendBtn = page.getByTestId('resend-verification-btn');
  await expect(resendBtn).toBeDisabled();
  await expect(resendBtn).not.toHaveAttribute('data-sakuga-button');

  // Zero session cookie issued after registration
  expect(await page.evaluate(() => document.cookie)).toBe('');

  const successOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(successOverflow.scrollWidth).toBeLessThanOrEqual(successOverflow.clientWidth);

  const successAxe = await new AxeBuilder({ page }).analyze();
  expect(successAxe.violations).toEqual([]);
});
