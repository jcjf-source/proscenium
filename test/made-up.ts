import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function files(root: string, all: Record<string, string>) {
  for (const [name, text] of Object.entries(all)) { await mkdir(dirname(join(root, name)), { recursive: true }); await writeFile(join(root, name), text); }
}
/** Like a real suite: a config made from the environment and user type, page objects, fixtures and a configuration folder. */
export const realistic = {
  'package.json': '{"type":"module"}',
  'tsconfig.json': '{ // short names\n "compilerOptions": { "baseUrl": ".", "paths": { "@pages/*": ["src/pages/*"], "@support/*": ["src/support/*"], }, } }',
  'playwright.config.ts': `import { defineConfig, devices } from '@playwright/test';
import { buildProjects } from './src/support/projects';
export default defineConfig({ testDir: 'tests', use: { trace: 'on' }, projects: buildProjects(process.env.TEST_ENV!, process.env.USER_TYPE ?? 'client') });`,
  'src/support/projects.ts': `import { portalUrl } from './urls';
export function buildProjects(env: string, type: string) {
  return ['chromium', 'edge'].map(browser => ({ name: \`\${type}-\${browser}\`, use: { baseURL: portalUrl(env), userType: type } }));
}`,
  'src/support/urls.ts': `const DOMAIN = 'wealth.example';
export const portalUrl = (env: string) => \`https://portal.\${env.toLowerCase()}.\${DOMAIN}\`;
export function loginUrl(env: string, type: 'client' | 'adviser'): string {
  switch (type) { case 'adviser': return 'https://login-{env}.wealth.example/adviser'.replace('{env}', env); default: return \`https://login-\${env}.\${DOMAIN}/client\`; }
}`,
  'configuration/uat.json': '{ "api": { "baseUrl": "https://api.uat.wealth.example/v2" }, "users": { "adviser": { "username": "adv1", "password": "hunter22", "path": "/book" } } }',
  'src/support/settings.ts': `import { readFileSync } from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
export const settings = JSON.parse(readFileSync(path.join(here, '../../configuration', \`\${process.env.TEST_ENV}.json\`), 'utf-8'));`,
  'src/pages/base.page.ts': `import type { Page } from '@playwright/test';
export abstract class BasePage { protected abstract path: string; constructor(protected readonly page: Page) {} async open(suffix = '') { await this.page.goto(this.path + suffix); return this; } }`,
  'src/pages/accounts.page.ts': `import { BasePage } from './base.page';
export class AccountsPage extends BasePage { protected path = '/accounts'; async openIsa(id: string) { await this.open(\`/isa/\${id}?tab=\${Tab.Fees}\`); } }
enum Tab { Fees = 'fees' }`,
  'src/pages/login.page.ts': `import { loginUrl } from '@support/urls';
export class LoginPage { constructor(private page: any, private type: any) {} async signIn(user: { username: string; password: string }) { await this.page.goto(loginUrl(process.env.TEST_ENV!, this.type)); await this.page.fill('#u', user.username); } }`,
  'src/support/fixtures.ts': `import { test as base } from '@playwright/test'; import { AccountsPage } from '@pages/accounts.page'; import { LoginPage } from '@pages/login.page'; import { settings } from './settings';
export const test = base.extend<any>({ userType: ['client', { option: true }],
  signedIn: async ({ page, userType }, use) => { await new LoginPage(page, userType).signIn(settings.users[userType] ?? {}); await use(page); },
  accounts: async ({ signedIn }, use) => { await use(new AccountsPage(signedIn)); } });
export { expect } from '@playwright/test';`,
  'tests/isa.spec.ts': `import { test, expect } from '../src/support/fixtures';
import { settings } from '@support/settings';
test.describe('ISAs', () => {
  test.beforeEach(async ({ accounts }) => { await accounts.open(); });
  test('shows fees', async ({ accounts, request }) => {
    const made = await (await request.post(\`\${settings.api.baseUrl}/isas\`)).json();
    await test.step('open it', async () => { await accounts.openIsa(made.id); });
    await expect(accounts.page).toHaveTitle(/ISA/);
  });
});`,
};
