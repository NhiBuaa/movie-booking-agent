import { expect, test } from '@playwright/test';

for (const { width, stacked } of [
  { width: 1440, stacked: false },
  { width: 1152, stacked: false },
  { width: 640, stacked: false },
  { width: 393, stacked: false },
  { width: 320, stacked: true },
]) {
  test(`the recovery footer aligns store buttons at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.goto('/auth/forgot-password');
    const footer = page.getByRole('contentinfo');
    const buttons = footer.getByRole('button', { name: /^(app store|google play)$/i });
    await expect(footer).toHaveCount(1);
    await expect(buttons).toHaveCount(2);
    await expect(buttons.nth(0)).toHaveAccessibleName('APP STORE');
    await expect(buttons.nth(1)).toHaveAccessibleName('GOOGLE PLAY');

    const [appStore, googlePlay] = await buttons.evaluateAll(elements => elements.map(element => {
      const { x, y, width, height, right } = element.getBoundingClientRect();
      return { x, y, width, height, right };
    }));
    expect(appStore.width).toBeCloseTo(googlePlay.width, 0);
    expect(appStore.height).toBeCloseTo(googlePlay.height, 0);
    expect(appStore.height).toBeGreaterThanOrEqual(44);
    expect(googlePlay.right).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth));

    if (stacked) {
      expect(appStore.x).toBeCloseTo(googlePlay.x, 0);
      expect(googlePlay.y).toBeGreaterThanOrEqual(appStore.y + appStore.height);
    } else {
      expect(appStore.y).toBeCloseTo(googlePlay.y, 0);
      expect(googlePlay.x).toBeGreaterThan(appStore.right);
    }
  });
}

test('the root layout switches between full, minimal, and hidden footers', async ({ page }) => {
  const footer = page.getByRole('contentinfo');
  const footerLogo = footer.getByRole('img', { name: 'CinoraAgent' });
  await page.goto('/auth/login');
  await expect(footer).toHaveCount(1);
  await expect(footer.getByText(/ALL RIGHTS RESERVED/)).toBeVisible();
  await expect(footer.getByRole('button', { name: /app store/i })).toHaveCount(0);
  await expect(footerLogo).toHaveCount(0);

  const homeLink = page.getByRole('banner').getByRole('link', { name: /về trang chủ/i });
  const headerMark = homeLink.locator('img');
  await expect(headerMark).toBeVisible();
  await expect.poll(() => headerMark.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await homeLink.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(footer).toHaveCount(1);
  await expect(footer.getByRole('button', { name: /app store/i })).toBeVisible();
  await expect(footerLogo).toBeVisible();
  await footerLogo.scrollIntoViewIfNeeded();
  await expect.poll(() => footerLogo.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  await page.getByRole('link', { name: 'BUAA AI', exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(footer).toHaveCount(0);
});

test('the browser tab icon loads as an SVG', async ({ page, request }) => {
  await page.goto('/');
  const icon = page.locator('link[rel="icon"]');
  await expect(icon).toHaveAttribute('type', 'image/svg+xml');
  const url = await icon.getAttribute('href');
  expect(url).toBeTruthy();
  const response = await request.get(url!);
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toContain('image/svg+xml');
});
