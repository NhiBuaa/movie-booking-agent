import { expect, test } from '@playwright/test';

const movieUrl = '/movies/chuyen-tau-cuoi-he';
const movieTitle = 'Chuyến tàu cuối hè';

test('S06 reveals only the title and keeps booking available during the reveal', async ({ page, isMobile }) => {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.closest('h1')) animation.pause();
      return animation;
    };
  });
  await page.goto(movieUrl);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.reload();

  const title = page.getByRole('heading', { level: 1, name: movieTitle, exact: true });
  const lineTimings = () => title.locator('[data-title-reveal-layer]').evaluate(layer =>
    layer.getAnimations({ subtree: true }).map(animation => animation.effect?.getTiming())
  );
  await expect.poll(async () => (await lineTimings()).length).toBeGreaterThan(0);
  const timings = await lineTimings();
  expect(timings.map(timing => timing?.duration)).toEqual(timings.map(() => 480));
  expect(await page.evaluate(() => document.getAnimations().every(animation => {
    const target = (animation.effect as KeyframeEffect).target;
    return target instanceof Element && Boolean(target.closest('h1'));
  }))).toBe(true);

  const booking = page.getByTestId('hero-book-cta');
  await expect(booking).toHaveCSS('opacity', '1');
  if (isMobile) await booking.tap();
  else await booking.press('Enter');
  await expect(page).toHaveURL(/\/booking\/chuyen-tau-cuoi-he\/seats$/);
});

test('S06 shows the title immediately when reduced motion is enabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(movieUrl);
  const title = page.getByRole('heading', { level: 1, name: movieTitle, exact: true });
  await expect(title).toHaveCSS('opacity', '1');
  expect(await title.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  await expect(page.getByTestId('hero-book-cta')).toBeVisible();
});
