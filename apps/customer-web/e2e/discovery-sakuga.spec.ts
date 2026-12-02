import { expect, test } from '@playwright/test';

test('quick booking responds immediately while the Secondary accent plays', async ({ page, isMobile }) => {
  await page.goto('/');
  const booking = page.getByRole('region', { name: 'Quick Booking' });
  const cinema = booking.getByRole('button', { name: 'Chọn Rạp' });
  const wedgePath = page.locator('#main-content [data-sakuga-wedges] path');

  if (isMobile) await cinema.tap();
  else await cinema.click();

  await expect(cinema).toHaveAttribute('aria-expanded', 'true');
  await expect(booking.getByRole('group', { name: 'Chọn rạp chiếu' })).toBeVisible();
  await expect(wedgePath).toHaveAttribute('d', /^M/, { timeout: 1500 });
  await expect(page.locator('[data-sakuga-auth-wedges]')).toBeHidden();
  await expect(page.locator('#main-content [data-sakuga-wedges]')).toBeHidden();
});

test('keyboard and reduced-motion users can open quick booking without Sakuga effects', async ({ page, isMobile }) => {
  await page.goto('/');
  const cinema = page.getByRole('region', { name: 'Quick Booking' }).getByRole('button', { name: 'Chọn Rạp' });
  const wedges = page.locator('#main-content [data-sakuga-wedges]');
  await cinema.press('Enter');
  await expect(cinema).toHaveAttribute('aria-expanded', 'true');
  await expect(cinema).not.toHaveAttribute('data-sakuga-pressing');
  await expect(wedges).toBeHidden();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (isMobile) await cinema.tap();
  else await cinema.click();
  await expect(cinema).toHaveAttribute('aria-expanded', 'false');
  await expect(cinema).not.toHaveAttribute('data-sakuga-pressing');
  await expect(wedges).toBeHidden();
});

test('Home links and submit actions navigate without Sakuga marks', async ({ page, isMobile }) => {
  await page.goto('/');
  const search = page.getByRole('region', { name: 'Quick Search' });
  const field = search.getByRole('textbox');
  await field.fill('chuyến tàu');
  await expect(field).toBeFocused();
  await expect(field).not.toHaveAttribute('data-sakuga-button');
  const submit = search.getByRole('button', { name: 'Tìm phim' });
  await expect(submit).not.toHaveAttribute('data-sakuga-button');
  if (isMobile) await submit.tap();
  else await submit.click();
  await expect(page).toHaveURL(url => url.pathname === '/search' && !url.searchParams.has('q'));
  await expect(page.getByText(/Chuyến tàu cuối hè/i).first()).toBeVisible();

  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Hero Spotlight' }).getByRole('link', {
    name: 'Đặt vé ngay',
  })).not.toHaveAttribute('data-sakuga-button');
  await expect(page.locator('#main-content a[data-sakuga-button]')).toHaveCount(0);
  const cinemas = page.getByRole('region', { name: 'Featured Cinemas' });
  const directory = cinemas.getByRole('link', { name: /tất cả/i });
  if (isMobile) await directory.tap();
  else await directory.click();
  await expect(page).toHaveURL(/\/cinemas$/);
  await expect(page.locator('#main-content [data-sakuga-wedges]')).toHaveCount(0);
});

test('the Save voucher button plays press feedback and keeps its existing state flow', async ({ page, isMobile }) => {
  await page.goto('/');
  const vouchers = page.getByRole('region', { name: 'Exclusive Vouchers' });
  const firstVoucher = vouchers.getByRole('button', { name: 'LƯU VOUCHER' }).first();
  const wedgePath = page.locator('#main-content [data-sakuga-wedges] path');
  await expect(firstVoucher).toHaveAttribute('data-sakuga-button');
  if (isMobile) await firstVoucher.tap();
  else await firstVoucher.click();
  await expect(wedgePath).toHaveAttribute('d', /^M/, { timeout: 1500 });
  await expect(vouchers.getByRole('button', { name: 'ĐÃ LƯU' })).toBeDisabled();
});
