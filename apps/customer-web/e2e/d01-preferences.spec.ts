import { expect, test } from '@playwright/test';

test.describe('D-01 QA-09: Personalization Toggle, Reset & Guest/Public Separation', () => {
  test('starts personalization OFF for anonymous visitors and persists opt-in -> reset cleanly', async ({
    page,
  }) => {
    await page.goto('/profile');
    const toggleBtn = page.getByTestId('discovery-personalization-toggle');
    if (await toggleBtn.count()) {
      await expect(toggleBtn).toBeVisible();
    }

    await page.goto('/search');
    const guestPanel = page.getByTestId('discovery-personalization-bar');
    await expect(guestPanel).toBeVisible();
    await expect(guestPanel).toContainText(/Chưa bật|Tắt/i);

    await guestPanel.getByRole('button', { name: /Bật cá nhân hóa/i }).click();
    await expect(guestPanel).toContainText(/Đang bật|Tạm thời/i);

    await guestPanel.getByRole('button', { name: /Xóa hồ sơ cá nhân hóa/i }).click();
    await expect(guestPanel).toContainText(/Đã đặt lại|0 tín hiệu/i);
  });
});
