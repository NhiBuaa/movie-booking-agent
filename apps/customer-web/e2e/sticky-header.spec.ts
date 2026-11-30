import { expect, test } from '@playwright/test';

const scrollingPages = [
  '/',
  '/movies/chuyen-tau-cuoi-he',
  '/cinemas/cgv-vincom-dong-khoi',
  '/movies/chuyen-tau-cuoi-he/gallery',
];

test('the shared header stays pinned and changes appearance as the document scrolls', async ({ page, isMobile }) => {
  for (const route of scrollingPages) {
    await page.goto(route);
    const header = page.getByRole('banner');
    await expect(header).toHaveCount(1);
    const bounds = () => header.evaluate(node => {
      const { top, height } = node.getBoundingClientRect();
      return { top, height };
    });
    const initial = await bounds();
    expect(initial.top).toBe(0);
    await expect(header).not.toHaveAttribute('data-scrolled');
    await page.evaluate(() => window.scrollTo(0, 500));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(await bounds()).toEqual(initial);
    await expect(header).toHaveAttribute('data-scrolled');
    await expect.poll(() => header.evaluate(node => getComputedStyle(node, '::before').opacity)).toBe('1');

    if (route.endsWith('/gallery')) {
      const subheader = page.locator('header[aria-label="Movie context subnav"]');
      expect(await subheader.evaluate(node => node.getBoundingClientRect().top)).toBe(initial.height);
      if (!isMobile) await subheader.getByTestId('subheader-book-cta').click({ trial: true });
    }

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(header).not.toHaveAttribute('data-scrolled');
    await expect.poll(() => header.evaluate(node => getComputedStyle(node, '::before').opacity)).toBe('0');
    expect(await bounds()).toEqual(initial);
  }
});

test('navigating from a scrolled page to chat returns the header to its top state', async ({ page, isMobile }) => {
  await page.goto('/');
  await page.evaluate(() => window.scrollTo(0, 400));
  const header = page.getByRole('banner');
  await expect(header).toHaveAttribute('data-scrolled');
  const chat = header.getByRole('link', { name: 'BUAA AI', exact: true });
  if (isMobile) await chat.tap();
  else await chat.click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(chat).toHaveAttribute('aria-current', 'page');
  await expect(header).not.toHaveAttribute('data-scrolled');
  expect(await header.evaluate(node => node.getBoundingClientRect().top)).toBe(0);
});

test('shared header press feedback stays mounted across navigation', async ({ page, isMobile }) => {
  await page.goto('/');
  await page.evaluate(() => window.scrollTo(0, 400));
  const header = page.getByRole('banner');
  const chat = header.getByRole('link', { name: 'BUAA AI', exact: true });
  const overlay = header.locator('..').locator('[data-sakuga-wedges]');
  await expect(header).toHaveAttribute('data-scrolled');
  await expect(chat).toHaveAttribute('data-sakuga-button');
  const layer = await overlay.elementHandle();

  if (isMobile) await chat.tap();
  else await chat.click();
  await expect(overlay.locator('path')).toHaveAttribute('d', /^M/, { timeout: 1500 });
  await expect(page).toHaveURL(/\/chat$/);
  await expect(chat).toHaveAttribute('aria-current', 'page');
  expect(await layer?.evaluate(element => element.isConnected)).toBe(true);
  await expect(overlay).toBeHidden();
});

test('reduced motion keeps the header pinned and changes its surface instantly', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#movies');
  const header = page.getByRole('banner');
  await expect(header).toHaveAttribute('data-scrolled');
  const headerBottom = await header.evaluate(node => node.getBoundingClientRect().bottom);
  const galleryTop = await page.locator('#movies').evaluate(node => node.getBoundingClientRect().top);
  expect(headerBottom).toBeGreaterThan(0);
  expect(galleryTop).toBeGreaterThanOrEqual(headerBottom - 1);
  expect(await header.evaluate(node =>
    parseFloat(getComputedStyle(node, '::before').transitionDuration)
  )).toBeLessThan(0.001);

  const beforeFocus = await page.evaluate(() => window.scrollY);
  const tickets = header.getByRole('link', { name: 'VÉ CỦA TÔI', exact: true });
  await tickets.focus();
  await expect(tickets).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(beforeFocus);
  expect(await header.evaluate(node => node.getBoundingClientRect().top)).toBe(0);
  await tickets.press('Enter');
  await expect(page).toHaveURL(/\/my-tickets$/);
  await expect(header.locator('..').locator('[data-sakuga-wedges]')).toBeHidden();
});
