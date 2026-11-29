import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    discoveryAnimations: Animation[];
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    window.discoveryAnimations = [];
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.closest('main')) window.discoveryAnimations.push(animation);
      return animation;
    };
  });
});

test('the opening reveals the natural title lines while booking stays available', async ({ page, isMobile }) => {
  // Hold the typographic beat so the interaction is exercised during the opening.
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.closest('h1')) animation.pause();
      return animation;
    };
  });
  // Warm the artwork and fonts so this test exercises the opening path independently
  // of the separate test for a slow client startup.
  await page.goto('/');
  await page.locator('[data-discovery-hero] img').evaluate(image => (image as HTMLImageElement).decode());
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.reload();
  const hero = page.getByRole('region', { name: 'Hero Spotlight' });
  const title = hero.getByRole('heading', { level: 1, name: /^chuyến tàu cuối hè$/i });
  const lines = () => title.evaluate(element => window.discoveryAnimations
    .map(animation => animation.effect as KeyframeEffect)
    .filter(effect => effect.target && element.contains(effect.target))
    .map(effect => effect.getTiming()));

  await expect.poll(async () => (await lines()).length).toBeGreaterThan(1);
  const timings = await lines();
  expect(timings.map(timing => timing.duration)).toEqual(timings.map(() => 480));
  const delays = timings.map(timing => timing.delay ?? 0);
  delays.slice(1).forEach((delay, index) => {
    expect(delay - delays[index]).toBeCloseTo(60, 0);
  });
  const booking = hero.getByRole('link', { name: /đặt vé ngay/i });
  await expect(booking).toHaveCSS('opacity', '1');
  if (isMobile) await booking.tap();
  else await booking.press('Enter');
  await expect(page).toHaveURL(/\/movies\/chuyen-tau-cuoi-he$/);
});

test('reveals a movie card on its first visit and shows focused content at once', async ({ page }) => {
  await page.goto('/');
  const gallery = page.getByRole('region', { name: 'Movie Gallery' });
  const movie = gallery.getByRole('heading', { name: 'Chuyến tàu cuối hè', exact: true });
  const plays = () => movie.evaluate(element => window.discoveryAnimations
    .map(animation => animation.effect as KeyframeEffect)
    .filter(effect => effect.target?.contains(element) && effect.getTiming().duration === 450).length);

  expect(await plays()).toBe(0);
  await movie.scrollIntoViewIfNeeded();
  await expect.poll(plays).toBe(1);
  await page.getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded();
  await movie.scrollIntoViewIfNeeded();
  await expect.poll(plays).toBe(1);

  const cinema = page.getByRole('region', { name: 'Featured Cinemas' });
  await cinema.getByRole('link', { name: /tất cả/i }).focus();
  await expect(cinema.getByRole('link', { name: /tất cả/i })).toBeFocused();
  expect(await cinema.getByRole('link', { name: /tất cả/i }).evaluate(element => (
    getComputedStyle(element.parentElement!).opacity
  ))).toBe('1');
});

test('reduced motion makes the title and scrolled content available immediately', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const title = page.getByRole('heading', { level: 1, name: /^chuyến tàu cuối hè$/i });
  const cinemas = page.getByRole('region', { name: 'Featured Cinemas' });
  await expect(title).not.toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  await cinemas.scrollIntoViewIfNeeded();
  const heading = cinemas.getByRole('heading', { level: 2 });
  expect(await heading.evaluate(element => getComputedStyle(element.parentElement!).opacity)).toBe('1');
  expect(await page.evaluate(() => window.discoveryAnimations)).toEqual([]);
});

test('a late client startup leaves the already visible hero in place', async ({ page }) => {
  let releaseScripts: () => void = () => {};
  const scriptsCanLoad = new Promise<void>(resolve => { releaseScripts = resolve; });
  await page.route(/\/_next\/static\/.*\.js(?:\?|$)/, async route => {
    await scriptsCanLoad;
    await route.continue();
  });
  const hero = page.getByRole('region', { name: 'Hero Spotlight' });
  const title = hero.getByRole('heading', { level: 1 });
  try {
    await page.goto('/', { waitUntil: 'commit' });
    await expect(title).toHaveCSS('position', 'relative');
    await expect(title).toHaveCSS('opacity', '1');
    await expect(hero.getByRole('link', { name: /đặt vé ngay/i })).toHaveCSS('opacity', '1');
  } finally {
    releaseScripts();
  }
  await expect(page.locator('[data-discovery-ready]')).toBeAttached();
  expect(await page.evaluate(() => window.discoveryAnimations.length)).toBe(0);
});
