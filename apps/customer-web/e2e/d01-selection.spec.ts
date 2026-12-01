import { expect, test } from '@playwright/test';

test.describe('D-01 QA-01: Public Discovery & Verified Selection Handoff Before B-01 Seat Hold', () => {
  test('navigates movie discovery -> movie detail/trailers/gallery -> cinema detail -> verified selection gate without creating holds or orders', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /Chuyến tàu cuối hè/i }).first()).toBeVisible();

    await page.goto('/movies/chuyen-tau-cuoi-he');
    await expect(page.getByRole('heading', { name: /Chuyến tàu cuối hè/i }).first()).toBeVisible();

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
    await showtimeCta.click();

    await expect(page).toHaveURL(/\/(showtimes|booking)\/.+\/seats/);
    await expect(
      page.getByText(/xác minh phim, rạp và suất|trước bước giữ ghế|B-01/i).first(),
    ).toBeVisible();
  });
});
