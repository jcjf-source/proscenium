import { expect, test } from '@playwright/test';

test.describe('Account', () => {
  test('lists previous orders', async ({ page }) => {
    await page.goto('/account');
    await expect(page.getByText('HAL-19822')).toBeVisible();
  });
  test('opens from the header', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('link', { name: 'Account' }).click();
    await expect(page).toHaveTitle('Account');
  });
  test.skip('cancels an order', async () => {});
});
