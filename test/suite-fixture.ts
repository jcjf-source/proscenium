import { realistic } from './made-up.ts';

/** A suite with one of each problem, and things that look like problems but aren’t. */
export const troubled = {
  ...realistic,
  'src/support/api.ts': `import axios from 'axios';
export class AccountsApi { private http = axios.create({ baseURL: \`https://api.\${process.env.TEST_ENV}.wealth.example/v2\` });
  async close(id: string) { return this.http.delete(\`/accounts/\${id}\`); }
  async neverCalled() { return this.http.get('/nothing'); } }
export function neverUsed() { return 1; }
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function verifyBalance(page: any) { if (!(await page.locator('#balance').isVisible())) throw new Error('no balance'); }`,
  'src/pages/fees.page.ts': `export class FeesPage { constructor(private page: any) {}
  row = this.page.locator('//table/tbody/tr[3]/td[2]');
  async slow() { await this.page.waitForTimeout(3000); }
  async other() { await this.page.locator('.css-1x2y3z').click(); } }`,
  'src/pages/orphan.page.ts': 'export class OrphanPage { open() {} }',
  'tests/fees.spec.ts': `import { test, expect } from '@playwright/test'; import { FeesPage } from '../src/pages/fees.page'; import { AccountsApi, sleep, verifyBalance } from '../src/support/api'; import { mystery } from 'some-package';
test('waits', async ({ page }) => { const fees = new FeesPage(page); await fees.slow(); await sleep(50); await expect(fees.row).toBeVisible(); });
test('forgets to wait', async ({ page }) => { await page.goto('/fees'); expect(page.getByText('Fee')).toBeVisible(); expect(await page.title()).toBe('Fees'); });
test('checks nothing', async ({ page }) => { await page.goto('/fees'); await page.getByRole('button').click(); });
test('checks in a helper', async ({ page }) => { await page.goto('/fees'); await verifyBalance(page); });
test('checks with poll', async ({ page }) => { await expect.poll(() => page.title()).toBe('x'); });
test('might check', async ({ page }) => { await page.goto('/fees'); await mystery(page); });
test.skip('is skipped', async ({ request }) => { await request.get('https://api.uat.wealth.example/v2/fees/9'); expect(1).toBe(1); });
test('is skipped sometimes', async ({ page, browserName }) => { test.skip(browserName === 'webkit', 'not on Safari'); await expect(page).toHaveTitle('x'); });
test.describe.fixme('Broken', () => { test('is in a broken group', async ({ page }) => { await expect(page).toHaveTitle('x'); }); });
test('closes an account', async () => { const r = await new AccountsApi().close('7'); expect(r.status).toBe(204); });
test('reads the wrong system', async ({ request }) => { expect((await request.get('https://reports.example/v2/fees/9')).status()).toBe(200); expect((await fetch('https://api.uat.wealth.example/v2/unlisted')).status).toBe(200); });
for (const type of ['client', 'adviser']) test(\`\${type} sees fees\`, async ({ page }) => { await page.goto('/fees/' + type); await expect(page.getByText('Fees')).toBeVisible(); });`,
  'tests/copies.spec.ts': `import { test, expect } from '@playwright/test';
test('buys', async ({ page }) => { await page.goto('/deal'); await page.fill('#amount', '10'); await expect(page.getByText('Done')).toBeVisible(); });
test('buys more', async ({ page }) => { await page.goto('/deal'); await page.fill('#amount', '20'); await expect(page.getByText('Done')).toBeVisible(); });
test.only('left in', async ({ page }) => { await expect(page).toHaveTitle('x'); });`,
};
