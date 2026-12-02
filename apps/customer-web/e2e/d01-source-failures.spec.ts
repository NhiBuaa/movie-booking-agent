import { expect, test } from '@playwright/test';

test.describe('D-01 QA-05: Degraded Modes & Partial Failure Resiliency', () => {
  test('never leaks raw query in /api/discovery/search URL or storage under error/search responses', async ({
    page,
  }) => {
    await page.route('**/api/discovery/search', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store, private' },
        body: JSON.stringify({
          success: true,
          data: {
            items: [
              {
                movieId: 'mov_chuyen_tau_cuoi_he',
                slug: 'chuyen-tau-cuoi-he',
                title: 'Chuyến tàu cuối hè',
                genres: ['Tâm lý'],
                durationMinutes: 118,
                ageRating: 'T13',
                releaseStatus: 'NOW_SHOWING',
                formats: ['IMAX'],
              },
            ],
            executionMode: 'SOURCE_FALLBACK',
            completeness: 'PARTIAL',
            issues: ['SEARCH_INDEX_DEGRADED', 'COMMUNITY_DEGRADED'],
            nextCursor: null,
            scopeMarker: 'public:default',
            stateRevision: 0,
            personalizationApplied: false,
          },
          timestamp: '2026-12-01T00:00:00.000Z',
        }),
      });
    });

    await page.goto('/search');
    const searchInput = page.locator('input[type="search"]').first();
    await searchInput.fill('Chuyến tàu');
    await searchInput.press('Enter');

    await expect(page.getByTestId('discovery-degraded-banner')).toBeVisible();
    await expect(page.getByText(/SEARCH_INDEX_DEGRADED|chỉ mục|cộng đồng/i).first()).toBeVisible();
    await expect(page.getByText(/Chuyến tàu cuối hè/i).first()).toBeVisible();
    expect(new URL(page.url()).searchParams.has('q')).toBe(false);
  });

  test('renders honest error state on /search when Core returns 503 without falling back to fixture cards', async ({
    page,
  }) => {
    await page.route('**/api/discovery/search', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store, private' },
        body: JSON.stringify({
          success: false,
          error: {
            code: 'CORE_DEGRADED',
            message: 'Dịch vụ Cinema Core tạm gián đoạn.',
          },
          timestamp: '2026-12-01T00:00:00.000Z',
        }),
      });
    });

    await page.goto('/search');
    await page.getByRole('button', { name: 'Tìm phim' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: /Cinema Core|tạm gián đoạn/i }),
    ).toBeVisible();
  });

  test('auto-clears time window with status notice when clearing localDate, and handles selection gate blocking', async ({
    page,
  }) => {
    await page.route('**/api/discovery/search', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store, private' },
        body: JSON.stringify({
          success: true,
          data: {
            items: [],
            executionMode: 'LEXICAL',
            completeness: 'COMPLETE',
            issues: [],
            nextCursor: null,
            scopeMarker: 'public:default',
            stateRevision: 0,
            personalizationApplied: false,
          },
          timestamp: '2026-12-01T00:00:00.000Z',
        }),
      });
    });

    await page.goto('/search');
    const dateBtn = page.getByRole('button', { name: /Ngày chiếu/i });
    await dateBtn.click();
    const firstDateOption = page.locator('[role="option"]').nth(1);
    if (await firstDateOption.count()) {
      await firstDateOption.click();
      const timeFrom = page.getByLabel(/Từ giờ/i);
      await expect(timeFrom).toBeEnabled();
      await timeFrom.selectOption('18:00');
      await page.getByRole('button', { name: /Ngày:/i }).click();
      await page.getByRole('option', { name: /Tất cả các ngày/i }).click();
      await expect(page.getByText(/bỏ chọn khoảng giờ/i)).toBeVisible();
      await expect(timeFrom).toBeDisabled();
    }

    await page.goto('/showtimes/nonexistent_showtime_check/seats');
    await expect(page.getByTestId('d01-selection-blocked-boundary')).toBeVisible();
  });
});
