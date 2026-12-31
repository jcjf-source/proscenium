import { expect, test } from '@playwright/test';

test.describe('Search', () => {
  for (const [term, title] of [['torch', 'Head Torch'], ['jacket', 'Down Jacket'], ['pack', 'Trail Pack'], ['stove', 'Camp Stove']]) {
    test(`finds "${title}" when searching for ${term}`, async ({ page }) => {
      await page.goto('/');
      await page.getByLabel('Search products').fill(term);
      await page.getByRole('button', { name: 'Search' }).click();
      await expect(page.getByRole('listitem')).toHaveText([title]);
    });
  }
  test('shows a message when nothing matches', async ({ page }) => {
    await page.goto('/');
    await page.getByLabel('Search products').fill('kayak');
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByText('No products found')).toBeVisible();
  });
});
