import { expect, test } from '@playwright/test';

test.describe('D-01 QA-01: Public Discovery & Verified Selection Handoff Before B-01 Seat Hold', () => {
  test('Quick Booking resets dependent choices when changing cinemas and passes the chosen offer to Core', async ({
    page,
  }) => {
    await page.goto('/');
    const booking = page.getByRole('region', { name: 'Quick Booking' });
    const book = booking.getByRole('button', { name: 'Đặt ngay' });
    const chooseCinema = (name: string) =>
      booking.getByRole('group', { name: 'Chọn rạp chiếu' }).getByRole('button', { name }).click();
    const chooseMovie = (name: string) =>
      booking.getByRole('group', { name: 'Phim đang chiếu' }).getByRole('button', { name }).click();
    const chooseDate = (name: RegExp) =>
      booking.getByRole('group', { name: 'Ngày chiếu' }).getByRole('button', { name }).click();
    const chooseShowtime = (name: RegExp) =>
      booking.getByRole('group', { name: 'Suất chiếu' }).getByRole('button', { name }).click();
    await booking.getByRole('button', { name: 'Chọn Rạp' }).click();
    await chooseCinema('CGV Vincom Đồng Khởi');
    await expect(booking.getByRole('button', { name: 'Một ngày ở Đà Lạt' })).toHaveCount(0);
    await chooseMovie('Chuyến tàu cuối hè');
    await chooseDate(/05\/12/);
    await chooseShowtime(/^19:30/);
    await expect(book).toBeEnabled();

    await booking.getByRole('button', { name: 'CGV Vincom Đồng Khởi' }).click();
    await chooseCinema('CGV Vincom Center Landmark 81');
    await expect(book).toBeDisabled();
    await expect(booking.getByRole('button', { name: 'Chọn Ngày' })).toBeDisabled();
    await expect(booking.getByRole('button', { name: 'Chọn Suất' })).toBeDisabled();
    await chooseMovie('Thành phố không ngủ');
    await chooseDate(/05\/12/);
    await chooseShowtime(/^01:15/);

    const [selection] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === '/api/discovery/selection'),
      book.click(),
    ]);
    expect(selection.ok()).toBe(true);
    expect(selection.request().postDataJSON()).toMatchObject({
      movieId: 'mov_thanh_pho_khong_ngu',
      cinemaId: 'cin_cgv_landmark_81',
      showtimeId: 'st_early_1205',
    });
    await expect(page).toHaveURL(/\/showtimes\/st_early_1205\/seats\?/);
    await expect(page.getByTestId('d01-selection-verified-boundary')).toBeVisible();
  });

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

    const movie = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: 'Chuyến tàu cuối hè' }),
    });
    const showtimeCta = movie.getByRole('link', { name: /^01:00/ });
    await expect(showtimeCta).toHaveCount(0);
    const nextDate = page.getByRole('button', { name: /06\/12/ });
    await nextDate.click();
    await expect(nextDate).toHaveAttribute('aria-pressed', 'true');
    await expect(showtimeCta).toBeVisible();
    const [selRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/discovery/selection') && res.request().method() === 'POST',
      ),
      showtimeCta.click(),
    ]);
    expect(selRes.status()).toBe(200);
    expect(selRes.request().postDataJSON()).toMatchObject({
      movieId: 'mov_chuyen_tau_cuoi_he',
      cinemaId: 'cin_cgv_vincom_dong_khoi',
      showtimeId: 'st_late_1206',
    });

    await expect(page).toHaveURL(/\/(showtimes|booking)\/.+\/seats/);
    await expect(
      page.getByText(/xác minh phim, rạp và suất|trước bước giữ ghế|BEFORE_SEAT_HOLD/i).first(),
    ).toBeVisible();
  });
});
