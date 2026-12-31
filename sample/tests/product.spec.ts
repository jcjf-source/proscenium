import { expect, test } from '@playwright/test';

test.describe('Product page', () => {
  for (const id of ['ridge-tent', 'head-torch', 'down-jacket']) {
    test(`adds ${id} to the basket`, async ({ page }) => {
      await page.goto(`/product/${id}`);
      await page.getByRole('button', { name: 'Medium' }).click();
      await page.getByRole('button', { name: 'Navy' }).click();
      await page.getByRole('button', { name: 'Add to basket' }).click({ timeout: 1500 });
      await expect(page.getByRole('status')).toHaveText('2 options, added to basket');
    });
  }
  test('marks a chosen size as selected', async ({ page }) => {
    await page.goto('/product/ridge-tent');
    const size = page.getByRole('button', { name: 'Large' });
    await size.click();
    await expect(size).toHaveAttribute('aria-pressed', 'true');
  });
  test('clears a size when clicked twice', async ({ page }) => {
    await page.goto('/product/ridge-tent');
    const size = page.getByRole('button', { name: 'Small' });
    await size.dblclick();
    await expect(size).toHaveAttribute('aria-pressed', 'false');
  });
});
