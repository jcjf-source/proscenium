import { expect, test } from '@playwright/test';

const products = ['Ridge Tent', 'Trail Pack', 'Camp Stove', 'Down Jacket', 'Head Torch'];

test.describe('Catalogue', () => {
  for (const product of products) {
    test(`lists ${product}`, async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('link', { name: product })).toBeVisible();
    });
  }
  test('opens a product from the catalogue', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('link', { name: 'Camp Stove' }).click();
    await expect(page.getByRole('heading', { name: 'Camp Stove' })).toBeVisible();
  });
  test.skip('filters by price', async () => {});
});
