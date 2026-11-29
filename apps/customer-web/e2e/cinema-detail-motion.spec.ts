import { expect, test } from '@playwright/test';

const cinemaPage = '/cinemas/cgv-vincom-dong-khoi';

test('S18 reveals the venue and poster once while showtime links stay available', async ({ page }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 500 });
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    const plays = new WeakMap<Element, number>();
    Element.prototype.animate = function (keyframes, options) {
      plays.set(this, (plays.get(this) ?? 0) + 1);
      return animate.call(this, keyframes, options);
    };
    Object.defineProperty(window, 'revealPlayCount', { value: (node: Element) => plays.get(node) ?? 0 });
  });
  await page.goto(cinemaPage);
  const billboard = page.getByRole('region', { name: 'Hình ảnh cụm rạp' });
  const venue = page.getByRole('region', { name: 'Thông tin và tiện ích rạp' });
  const movies = page.getByRole('region', { name: 'Danh sách phim và suất chiếu' });
  const poster = movies.getByRole('img').first();
  const posterFrame = poster.locator('..');
  const showtime = movies.getByRole('link', { name: /còn \d+ ghế trống/i }).first();
  const plays = (locator: typeof venue) => locator.evaluate(node => (
    window as unknown as { revealPlayCount: (element: Element) => number }
  ).revealPlayCount(node));

  await expect(venue).toHaveCSS('opacity', '0');
  expect(await plays(billboard)).toBe(0);
  await venue.scrollIntoViewIfNeeded();
  await expect.poll(() => plays(venue)).toBe(1);
  await expect(venue).toHaveCSS('opacity', '1');
  await expect(showtime).toBeVisible();
  await expect(showtime).toHaveCSS('opacity', '1');

  await posterFrame.scrollIntoViewIfNeeded();
  await expect.poll(() => plays(posterFrame)).toBe(1);
  await expect(posterFrame).toHaveCSS('opacity', '1');
  await billboard.scrollIntoViewIfNeeded();
  await posterFrame.scrollIntoViewIfNeeded();
  expect(await plays(posterFrame)).toBe(1);
  await showtime.click({ trial: true });
});

test('S18 shows venue information and posters immediately with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(cinemaPage);
  const venue = page.getByRole('region', { name: 'Thông tin và tiện ích rạp' });
  const posterFrame = page.getByRole('region', { name: 'Danh sách phim và suất chiếu' }).getByRole('img').first().locator('..');
  await expect(venue).toHaveCSS('opacity', '1');
  await expect(posterFrame).toHaveCSS('opacity', '1');
  await posterFrame.scrollIntoViewIfNeeded();
  expect(await posterFrame.evaluate(node => node.getAnimations().length)).toBe(0);
});
