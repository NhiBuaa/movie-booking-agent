import fs from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { SCREENSHOT_DIR, startRealAuthE2EStack, type RealE2EStack } from './helpers/real-stack.ts';

test.describe('T018 Customer Web Login E2E & Accessibility', () => {
  test.setTimeout(180_000);
  let stack: RealE2EStack;

  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    stack = await startRealAuthE2EStack();
  });

  test.afterAll(async () => {
    await stack?.close();
  });

  test.beforeEach(async () => {
    await stack.clearRateLimits();
  });

  test('renders clean empty login UI, passes axe-core and keyboard navigation, rejects bad/locked/compromised with uniform error, and logs in safely', async ({
    page,
  }, testInfo) => {
    const consoleLogs: string[] = [];
    page.on('console', (msg) => consoleLogs.push(msg.text()));

    await page.goto(`${stack.webBaseUrl}/auth/login?next=https://evil.example/phish`);

    const emailInput = page.getByLabel(/Địa chỉ email/i);
    const passwordInput = page.getByLabel(/^Mật khẩu$/i);
    const rememberCheckbox = page.getByRole('checkbox', {
      name: /Ghi nhớ đăng nhập trên thiết bị này/i,
    });

    await expect(emailInput).toHaveValue('');
    await expect(passwordInput).toHaveValue('');
    await expect(rememberCheckbox).not.toBeChecked();
    await expect(page.getByRole('button', { name: /Google/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Apple/i })).toHaveCount(0);

    // Run axe-core WCAG accessibility scan on /auth/login
    const loginAxe = await new AxeBuilder({ page }).analyze();
    expect(loginAxe.violations).toEqual([]);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, `login-empty-${testInfo.project.name}.png`),
      fullPage: true,
    });

    // Keyboard-only interaction: focus email -> fill -> Tab to password -> fill -> Tab to show-password toggle -> Space -> Tab to remember -> Submit with Enter
    await emailInput.focus();
    await expect(emailInput).toBeFocused();
    await page.keyboard.type('locked.customer@test.cinora.local');
    await page.keyboard.press('Tab');
    await expect(passwordInput).toBeFocused();
    const secretWrong = 'locked account passphrase 2026';
    await page.keyboard.type(secretWrong);
    await page.keyboard.press('Tab');
    const toggleBtn = page.getByRole('button', { name: /Hiển thị mật khẩu/i });
    await expect(toggleBtn).toBeFocused();
    const focusOutlineStyle = await toggleBtn.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(focusOutlineStyle).not.toBe('none');
    await page.keyboard.press('Enter');
    await expect(passwordInput).toHaveAttribute('type', 'text');

    // Submit LOCKED account -> uniform INVALID_CREDENTIALS alert
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    const lockedAlert = page.getByTestId('login-error-alert');
    await expect(lockedAlert).toContainText('Email hoặc mật khẩu không đúng.');
    const lockedErrorText = await lockedAlert.innerText();

    // Try wrong password and COMPROMISED credential -> identical public message (anti-enumeration)
    await emailInput.fill('compromised.customer@test.cinora.local');
    await passwordInput.fill('compromised secret phrase 2026');
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await expect(page.getByTestId('login-error-alert')).toContainText(lockedErrorText);

    await emailInput.fill('verified.customer@test.cinora.local');
    await passwordInput.fill('totally-wrong-secret');
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await expect(page.getByTestId('login-error-alert')).toContainText(lockedErrorText);

    // Log in with valid verified customer + unsafe external next -> redirects safely to `/` (Khám phá)
    const validSecret = 'correct horse battery staple';
    await emailInput.fill('  VERIFIED.CUSTOMER@test.cinora.local  ');
    await passwordInput.fill(validSecret);
    await page.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();

    await page.waitForURL(`${stack.webBaseUrl}/`);
    await expect(page.getByText('Minh Anh Khách Hàng')).toBeVisible();

    // Verify zero secret leakage in console or web storage
    const allLogs = consoleLogs.join('\n');
    expect(allLogs).not.toContain(validSecret);
    expect(allLogs).not.toContain(secretWrong);
    const storageDump = await page.evaluate(() =>
      JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } })
    );
    expect(storageDump).not.toContain(validSecret);
    expect(storageDump).not.toContain('session_token');

    // Visit /profile -> verify genuine Identity snapshot, zero mock CinePoints, and axe-core passes
    await page.goto(`${stack.webBaseUrl}/profile`);
    await expect(page.getByRole('heading', { name: 'Minh Anh Khách Hàng' })).toBeVisible();
    await expect(page.getByText('verified.customer@test.cinora.local').first()).toBeVisible();
    await expect(page.getByText('Tiêu chuẩn (STANDARD)')).toBeVisible();
    await expect(page.getByText(/CINORA-GOLD-88991/i)).toHaveCount(0);
    await expect(page.getByText(/1\.250 Điểm/i)).toHaveCount(0);

    const profileAxe = await new AxeBuilder({ page }).analyze();
    expect(profileAxe.violations).toEqual([]);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, `profile-authenticated-${testInfo.project.name}.png`),
      fullPage: true,
    });
  });

  test('supports unverified email, legacy V1 scrypt NFKC, and 007-compatible NFD Unicode login', async ({
    browser,
  }) => {
    // 1. Unverified ACTIVE user still logs in and sees unverified warning without fake perks
    const ctxUnver = await browser.newContext();
    const pageUnver = await ctxUnver.newPage();
    await pageUnver.goto(`${stack.webBaseUrl}/auth/login`);
    await pageUnver.getByLabel(/Địa chỉ email/i).fill('unverified.customer@test.cinora.local');
    await pageUnver.getByLabel(/^Mật khẩu$/i).fill('unverified valid passphrase 99');
    await pageUnver.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await pageUnver.waitForURL(`${stack.webBaseUrl}/`);
    await pageUnver.goto(`${stack.webBaseUrl}/profile`);
    await expect(pageUnver.getByText('Email chưa xác minh').first()).toBeVisible();
    expect(await stack.countActiveSessions('unverified.customer@test.cinora.local')).toBe(1);
    await ctxUnver.close();

    // 2. Legacy V1 scrypt user (< 15 chars with fullwidth Ａ NFKC equivalent)
    const ctxLegacy = await browser.newContext();
    const pageLegacy = await ctxLegacy.newPage();
    await pageLegacy.goto(`${stack.webBaseUrl}/auth/login`);
    await pageLegacy.getByLabel(/Địa chỉ email/i).fill('legacy.customer@test.cinora.local');
    await pageLegacy.getByLabel(/^Mật khẩu$/i).fill('Cinema99A');
    await pageLegacy.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await pageLegacy.waitForURL(`${stack.webBaseUrl}/`);
    await expect(pageLegacy.getByText('Khách Legacy V1')).toBeVisible();
    await ctxLegacy.close();

    // 3. Account seeded per 007 contract logs in with decomposed NFD Vietnamese password
    const ctx007 = await browser.newContext();
    const page007 = await ctx007.newPage();
    await page007.goto(`${stack.webBaseUrl}/auth/login?next=%2Fprofile`);
    await page007.getByLabel(/Địa chỉ email/i).fill('registered.007@test.cinora.local');
    await page007.getByLabel(/^Mật khẩu$/i).fill('m\u1EADt kh\u1EA9u r\u1EA5t d\u00E0i v\u00E0 an to\u00E0n'.normalize('NFD'));
    await page007.getByRole('button', { name: /ĐĂNG NHẬP/i }).click();
    await page007.waitForURL(`${stack.webBaseUrl}/profile`);
    await expect(page007.getByRole('heading', { name: 'Khách Đăng Ký 007' })).toBeVisible();
    expect(await stack.countActiveSessions('registered.007@test.cinora.local')).toBe(1);
    await ctx007.close();
  });
});
