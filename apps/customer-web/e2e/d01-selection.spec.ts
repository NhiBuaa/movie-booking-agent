import { expect, test } from '@playwright/test';

test.describe('D-01 QA-01: Public Discovery & Verified Selection Handoff Before B-01 Seat Hold', () => {
  test('verifies movie detail showtime click through /api/discovery/selection to BEFORE_SEAT_HOLD boundary', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /Chuyến tàu cuối hè/i }).first()).toBeVisible();

    await page.goto('/movies/chuyen-tau-cuoi-he');
    await expect(page.getByRole('heading', { name: /Chuyến tàu cuối hè/i }).first()).toBeVisible();
    const movieSlot = page.locator('[data-testid^="slot-"]').first();
    await expect(movieSlot).toBeVisible();

    const [selRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/discovery/selection') && res.request().method() === 'POST',
      ),
      movieSlot.click(),
    ]);
    expect(selRes.status()).toBe(200);
    await expect(page).toHaveURL(/\/(showtimes|booking)\/.+\/seats/);
    await expect(page.getByTestId('d01-selection-verified-boundary')).toBeVisible();
    await expect(page.getByText(/BEFORE_SEAT_HOLD/i)).toBeVisible();
  });

  test('verifies media pages and cinema detail showtime selection boundary without creating holds or orders', async ({
    page,
  }) => {
    await page.goto('/movies/chuyen-tau-cuoi-he/trailers');
    await expect(page.getByText(/Trailer|Teaser/i).first()).toBeVisible();

    await page.goto('/movies/chuyen-tau-cuoi-he/gallery');
    await expect(page.getByRole('heading', { name: /Chuyến tàu cuối hè/i }).first()).toBeVisible();

    await page.goto('/cinemas');
    await expect(page.getByText(/CGV Vincom Đồng Khởi/i).first()).toBeVisible();

    await page.goto('/cinemas/cgv-vincom-dong-khoi');
    await expect(
      page.getByRole('region', { name: /Danh sách phim và suất chiếu/i }),
    ).toBeVisible();

    const showtimeCta = page.locator('a[href*="/seats"]').first();
    await expect(showtimeCta).toBeVisible();
    const [selRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/discovery/selection') && res.request().method() === 'POST',
      ),
      showtimeCta.click(),
    ]);
    expect(selRes.status()).toBe(200);

    await expect(page).toHaveURL(/\/(showtimes|booking)\/.+\/seats/);
    await expect(
      page.getByText(/xác minh phim, rạp và suất|trước bước giữ ghế|BEFORE_SEAT_HOLD/i).first(),
    ).toBeVisible();
  });
});
