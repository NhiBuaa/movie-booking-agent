import { expect, test } from '@playwright/test';

test.describe('D-01 QA-03/QA-07: Private POST Search, Zero URL q, and Date-Before-Time Validation', () => {
  test('transfers search query from homepage SearchBar to /search without putting q in URL or Web Storage', async ({
    page,
  }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const input = page.locator('input[type="search"], input[placeholder*="Tìm"]').first();
    await expect(input).toBeVisible();
    await input.fill('Chuyến tàu cuối hè');
    await input.press('Enter');

    await expect(page).toHaveURL(/\/search$/);
    const currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.has('q')).toBe(false);

    const storageDump = await page.evaluate(() => ({
      local: JSON.stringify(window.localStorage),
      session: JSON.stringify(window.sessionStorage),
    }));
    expect(storageDump.local).not.toContain('Chuyến tàu cuối hè');
    expect(storageDump.session).not.toContain('Chuyến tàu cuối hè');

    await expect(page.getByText(/Chuyến tàu cuối hè/i).first()).toBeVisible();
  });

  test('disables or guides selecting localDate before filtering by time range', async ({ page }) => {
    await page.goto('/search');
    const timeFromSelect = page.getByLabel(/Từ giờ/i);
    if (await timeFromSelect.count()) {
      await expect(timeFromSelect).toBeDisabled();
      await expect(
        page.locator('#main-content').getByText(/Chọn ngày trước khi lọc theo khoảng giờ/i),
      ).toBeVisible();
    }
  });
});
