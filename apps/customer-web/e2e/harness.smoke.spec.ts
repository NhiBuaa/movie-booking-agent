import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test.describe('Playwright + axe-core harness qualification', () => {
  test('launches browser context and passes axe-core on minimal accessible markup', async ({ page }) => {
    await page.setContent(`
      <!doctype html>
      <html lang="vi">
        <head><title>Auth Harness Smoke</title></head>
        <body>
          <main>
            <h1>Đăng nhập Cinora</h1>
            <button type="button">Đăng nhập</button>
          </main>
        </body>
      </html>
    `);

    await expect(page.getByRole('button', { name: 'Đăng nhập' })).toBeVisible();
    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });
});
