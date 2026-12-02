import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('login secondary buttons and password eye toggle stay positioned and play Sakuga wedges', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/login');

  const card = page.locator('#main-content');
  const googleBtn = card.getByRole('button', { name: 'Tiếp tục với Google' });
  const eyeBtn = card.getByRole('button', { name: 'Hiển thị mật khẩu' });
  const passwordInput = page.locator('#login-password');
  const wedges = card.locator('[data-sakuga-auth-wedges]');
  const wedgePath = wedges.locator('path');

  const passwordBox = await passwordInput.boundingBox();
  const eyeBoxBefore = await eyeBtn.boundingBox();
  expect(passwordBox).not.toBeNull();
  expect(eyeBoxBefore).not.toBeNull();
  expect(eyeBoxBefore!.x + eyeBoxBefore!.width).toBeGreaterThanOrEqual(
    passwordBox!.x + passwordBox!.width - 12,
  );

  if (isMobile) await googleBtn.tap();
  else await googleBtn.click();

  await expect(page.getByTestId('sso-placeholder-notice')).toBeVisible();
  await expect(wedgePath).toHaveAttribute('d', /^M/, { timeout: 1500 });
  await expect(wedges).toBeHidden({ timeout: 1500 });

  if (isMobile) await eyeBtn.tap();
  else await eyeBtn.click();

  await expect(passwordInput).toHaveAttribute('type', 'text');
  const eyeBtnPressed = card.getByRole('button', { name: 'Ẩn mật khẩu' });
  await expect(eyeBtnPressed).toHaveAttribute('aria-pressed', 'true');
  await expect(wedgePath).toHaveAttribute('d', /^M/, { timeout: 1500 });

  const eyeBoxAfter = await eyeBtnPressed.boundingBox();
  expect(eyeBoxAfter).not.toBeNull();
  expect(Math.abs(eyeBoxAfter!.x - eyeBoxBefore!.x)).toBeLessThan(6);
  await expect(wedges).toBeHidden({ timeout: 1500 });
});

test('remember-me checkbox plays Sakuga VFX on pointer toggle and stays instant on keyboard or reduced motion', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/login');

  const rememberCheckbox = page.getByRole('checkbox', {
    name: 'Ghi nhớ đăng nhập trên thiết bị này',
  });
  const rememberLabel = page.locator('label[for="login-remember"]');
  const rememberBox = page.locator('input#login-remember + span');
  const fxCanvas = page.locator('[data-sakuga-checkbox-canvas]');

  await expect(rememberCheckbox).not.toBeChecked();
  await expect(rememberBox).toHaveCSS('will-change', 'auto');
  await expect(fxCanvas).not.toHaveAttribute('data-playing');

  if (isMobile) await rememberLabel.tap();
  else await rememberLabel.click();

  await expect(rememberCheckbox).toBeChecked();
  await expect(fxCanvas).toHaveAttribute('data-playing', '');
  expect(await fxCanvas.evaluate((node) => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
  await expect(fxCanvas).not.toHaveAttribute('data-playing', { timeout: 2500 });
  await expect(rememberBox).toHaveCSS('will-change', 'auto');

  // Keyboard Space toggles state immediately without canvas FX while keeping focus on input.
  await rememberCheckbox.focus();
  await page.keyboard.press('Space');
  await expect(rememberCheckbox).not.toBeChecked();
  await expect(rememberCheckbox).toBeFocused();
  await expect(fxCanvas).not.toHaveAttribute('data-playing');

  // Reduced motion disables canvas FX for pointer toggles too.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (isMobile) await rememberLabel.tap();
  else await rememberLabel.click();

  await expect(rememberCheckbox).toBeChecked();
  await expect(fxCanvas).not.toHaveAttribute('data-playing');
});

test('auth tab switcher stays mounted across /auth/login and /auth/register while playing Sakuga Tabs', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/login');

  const nav = page.getByRole('navigation', {
    name: 'Chuyển đổi đăng nhập và đăng ký tài khoản',
  });
  const registerTab = nav.getByRole('link', { name: 'Đăng ký tài khoản' });
  const loginTab = nav.getByRole('link', { name: 'Đăng nhập' });

  await nav.evaluate((node) => {
    const el = node as HTMLElement & {
      __sakugaPersistentNav?: boolean;
      __sakugaSawPlaying?: boolean;
    };
    el.__sakugaPersistentNav = true;
    el.__sakugaSawPlaying = false;
    const obs = new MutationObserver(() => {
      if (el.hasAttribute('data-sakuga-playing')) {
        el.__sakugaSawPlaying = true;
      }
    });
    obs.observe(el, { attributes: true, attributeFilter: ['data-sakuga-playing'] });
    (el as HTMLElement & { __sakugaObserver?: MutationObserver }).__sakugaObserver = obs;
  });

  if (isMobile) await registerTab.tap();
  else await registerTab.click();

  await expect(nav).toHaveAttribute('data-sakuga-playing', '');
  await expect(page).toHaveURL(/\/auth\/register$/);
  await expect(registerTab).toHaveAttribute('aria-current', 'page');
  expect(
    await nav.evaluate(
      (node) => (node as HTMLElement & { __sakugaPersistentNav?: boolean }).__sakugaPersistentNav === true,
    ),
  ).toBe(true);
  await expect
    .poll(() =>
      nav.evaluate(
        (node) =>
          (node as HTMLElement & { __sakugaSawPlaying?: boolean }).__sakugaSawPlaying === true ||
          node.hasAttribute('data-sakuga-playing'),
      ),
    )
    .toBe(true);
  await expect(nav).not.toHaveAttribute('data-sakuga-playing', { timeout: 2500 });
  await expect(page.getByTestId('subnav-back-btn')).toContainText('Quay lại Đăng nhập');

  await nav.evaluate((node) => {
    const el = node as HTMLElement & { __sakugaSawPlaying?: boolean };
    el.__sakugaSawPlaying = false;
  });

  if (isMobile) await loginTab.tap();
  else await loginTab.click();

  await expect(nav).toHaveAttribute('data-sakuga-playing', '');
  await expect(page).toHaveURL(/\/auth\/login$/);
  await expect(loginTab).toHaveAttribute('aria-current', 'page');
  expect(
    await nav.evaluate(
      (node) => (node as HTMLElement & { __sakugaPersistentNav?: boolean }).__sakugaPersistentNav === true,
    ),
  ).toBe(true);
  await expect
    .poll(() =>
      nav.evaluate(
        (node) =>
          (node as HTMLElement & { __sakugaSawPlaying?: boolean }).__sakugaSawPlaying === true ||
          node.hasAttribute('data-sakuga-playing'),
      ),
    )
    .toBe(true);
  await expect(nav).not.toHaveAttribute('data-sakuga-playing', { timeout: 2500 });
  await nav.evaluate((node) => {
    (node as HTMLElement & { __sakugaObserver?: MutationObserver }).__sakugaObserver?.disconnect();
  });
});

test('login page binds Sakuga Input & Primary CTA, keeps exit links plain, zero overflow, and passes WCAG axe audit', async ({
  page,
  isMobile,
}) => {
  await page.goto('/auth/login');

  const card = page.locator('#main-content');
  const fxCanvas = card.locator('[data-sakuga-auth-canvas]');
  const identifierInput = card.locator('#login-identifier');
  const passwordInput = card.locator('#login-password');
  const submitBtn = card.getByRole('button', { name: 'Đăng Nhập Vào Cinoragent' });

  await expect(fxCanvas).toHaveCount(1);
  await expect(identifierInput).toHaveAttribute('data-sakuga-input', '');
  await expect(passwordInput).toHaveAttribute('data-sakuga-input', '');
  await expect(submitBtn).toHaveAttribute('data-sakuga-primary-button', '');
  await expect(submitBtn).not.toHaveAttribute('data-sakuga-button');
  await expect(card.getByRole('link', { name: 'Quên mật khẩu?' })).not.toHaveAttribute('data-sakuga-button');
  await expect(card.getByRole('link', { name: 'Khám phá phim & lịch chiếu' })).not.toHaveAttribute(
    'data-sakuga-button',
  );
  await expect(card.getByTestId('subnav-back-btn')).not.toHaveAttribute('data-sakuga-button');

  await identifierInput.focus();
  await expect(fxCanvas).toHaveAttribute('data-sakuga-action', 'input-focus');
  await identifierInput.press('u');
  await expect(fxCanvas).toHaveAttribute('data-sakuga-action', 'input-type');
  await identifierInput.fill('user@cinora.vn');
  await expect(fxCanvas).toBeHidden({ timeout: 2500 });

  await passwordInput.fill('ExamplePassword123!');
  if (isMobile) await submitBtn.tap();
  else await submitBtn.click();
  await expect(fxCanvas).toBeHidden({ timeout: 3000 });

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

  const axeResults = await new AxeBuilder({ page }).analyze();
  expect(axeResults.violations).toEqual([]);
});
