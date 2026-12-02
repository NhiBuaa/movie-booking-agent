import { expect, test } from '@playwright/test';

test.describe('D-01 QA-08: Public Reviews, 1-Decimal Average Rating & Click-to-Reveal Spoiler', () => {
  test('renders 1-decimal rating summary and keeps spoiler review hidden until explicit user click', async ({
    page,
  }) => {
    await page.goto('/movies/chuyen-tau-cuoi-he');
    await expect(page.getByText(/4\.7\s*\/\s*5/).first()).toBeVisible();

    const revealBtn = page.getByRole('button', { name: /Hiện nội dung spoiler/i }).first();
    await expect(revealBtn).toBeVisible();
    const spoilerText = page.getByText(/cảnh kết trên sân ga/i);
    await expect(spoilerText).toBeHidden();

    await revealBtn.click();
    await expect(spoilerText).toBeVisible();
  });

  test('renders honest 0-review state when a published movie has no public reviews yet', async ({
    page,
  }) => {
    await page.goto('/movies/soi-nang-cuoi-ngay');
    await expect(page.getByText(/Chưa có đánh giá công khai/i).first()).toBeVisible();
  });
});
