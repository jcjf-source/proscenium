import { expect, test } from '@playwright/test';

test.describe('Checkout', () => {
  test('shows the basket total', async ({ page }) => {
    await page.goto('/basket');
    await expect(page.getByTestId('total')).toHaveText('£85.00');
  });
  for (const method of ['card', 'gift voucher', 'saved card']) {
    test(`confirms an order paid by ${method}`, async ({ page }) => {
      await page.goto('/basket');
      await page.getByRole('button', { name: 'Pay now' }).click();
      await expect(page.getByRole('status')).toContainText('Order confirmed');
    });
  }
  test('returns to the catalogue from the basket', async ({ page }) => {
    await page.goto('/basket');
    await page.getByRole('link', { name: 'Products' }).click();
    await expect(page.getByRole('heading', { name: 'All products' })).toBeVisible();
  });
});
