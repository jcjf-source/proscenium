import { expect, test } from '@playwright/test';

test.describe('API', () => {
  for (const [product, qty, total] of [['ridge-tent', 1, 42.5], ['camp-stove', 3, 93.75], ['head-torch', 2, 73.5], ['down-jacket', 2, 90]] as const) {
    test(`quotes ${qty} x ${product}`, async ({ request }) => {
      const response = await request.get(`/api/quote?product=${product}&qty=${qty}`);
      expect((await response.json()).total).toBe(total);
    });
  }
  test('takes a payment', async ({ request }) => {
    const response = await request.post('/api/pay');
    expect(response.status()).toBe(200);
  });
  test('returns the catalogue', async ({ request }) => {
    expect(await (await request.get('/api/products')).json()).toHaveLength(5);
  });
  test('returns past orders', async ({ request }) => {
    expect((await request.get('/api/orders')).ok()).toBe(true);
  });
});
