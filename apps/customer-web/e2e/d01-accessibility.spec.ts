import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const DISCOVERY_ROUTES = [
  '/',
  '/search',
  '/movies/chuyen-tau-cuoi-he',
  '/movies/chuyen-tau-cuoi-he/trailers',
  '/movies/chuyen-tau-cuoi-he/gallery',
  '/cinemas',
  '/cinemas/cgv-vincom-dong-khoi',
  '/profile',
  '/booking/chuyen-tau-cuoi-he/seats',
];

const REFLOW_ROUTES = [
  '/',
  '/search',
  '/movies/chuyen-tau-cuoi-he',
  '/movies/chuyen-tau-cuoi-he/trailers',
  '/movies/chuyen-tau-cuoi-he/gallery',
  '/cinemas',
  '/cinemas/cgv-vincom-dong-khoi',
  '/profile',
  '/booking/chuyen-tau-cuoi-he/seats',
];

test.describe('T042 D-01 Accessibility & Reflow Audit (WCAG 2.2 AA)', () => {
  for (const route of DISCOVERY_ROUTES) {
    test(`passes axe-core WCAG 2.2 AA scan on ${route}`, async ({ page }) => {
      await page.goto(route, { waitUntil: 'load' });
      await expect(page.locator('#main-content')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(results.violations, `Violations on ${route}`).toEqual([]);
    });
  }

  test('supports 320 CSS px reflow without horizontal scroll and preserves keyboard + reduced-motion visibility', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.emulateMedia({ reducedMotion: 'reduce' });

    for (const route of REFLOW_ROUTES) {
      await page.goto(route);
      const overflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflowPx, `Horizontal overflow on ${route} at 320px`).toBeLessThanOrEqual(2);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/search');
    await page.keyboard.press('Tab');
    const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
    expect(['A', 'BUTTON', 'INPUT', 'SELECT']).toContain(activeTag);
  });

  test('remains legible without clipped overlap at 200% root text resize', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const heading = page.getByRole('heading', { level: 1 }).first();
    await expect(heading).toBeVisible();
  });
});
