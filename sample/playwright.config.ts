import { defineConfig } from '@playwright/test';

const port = Number(process.env.SHOP_PORT ?? 4555);

export default defineConfig({
  testDir: './tests',
  testMatch: '*.spec.ts',
  outputDir: process.env.SAMPLE_OUT ? `${process.env.SAMPLE_OUT}/results` : './test-results',
  timeout: 4000,
  expect: { timeout: 1200 },
  retries: 1,
  workers: 4,
  fullyParallel: true,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: process.env.SAMPLE_CHANNEL ?? 'msedge',
    viewport: { width: 1100, height: 700 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'desktop' }, { name: 'mobile', use: { viewport: { width: 420, height: 800 } }, testIgnore: /api\.spec/ }],
  webServer: { command: 'node shop.ts', url: `http://127.0.0.1:${port}/api/products`, reuseExistingServer: false },
});
