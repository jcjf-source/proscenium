import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Docs } from '../server/docs.ts';
import { fragile } from '../server/inspect.ts';
import { Reruns } from '../server/reruns.ts';
import { endpointUrl, globToRegex, Suite } from '../server/suite.ts';
import type { ApiOperation, SuiteScan } from '../shared/types.ts';
import { setup } from './helpers.ts';
import { files } from './made-up.ts';
import { troubled } from './suite-fixture.ts';

const modules = join(import.meta.dirname, '..', 'node_modules');
type Done = Extract<SuiteScan, { status: 'done' }>;

async function scan(t: TestContext, all: Record<string, string>, results: { file: string; path?: string[]; title: string; statuses?: string[] }[] = [], operations: Partial<ApiOperation>[] = [], installed = false) {
  const { db, dir, store } = await setup(t), folder = join(dir, 'repo');
  await mkdir(folder);
  await files(folder, all);
  if (installed) await symlink(modules, join(folder, 'node_modules'), 'junction');
  if (results.length) {
    const specs = results.map(r => ({ title: r.title, file: r.file, line: 1, tests: [{ projectName: 'chromium', status: r.statuses?.length === 2 ? 'flaky' : 'expected', results: (r.statuses ?? ['passed']).map((status, retry) => ({ retry, status, duration: 1, startTime: '2026-12-01T09:00:00Z', errors: [], attachments: [] })) }] }));
    const suites = results.map((r, i) => ({ title: r.file, file: r.file, ...(r.path?.length ? { specs: [], suites: [{ title: r.path[0], specs: [specs[i]] }] } : { specs: [specs[i]] }) }));
    await writeFile(join(dir, 'r.json'), JSON.stringify({ config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [], suites }));
    await store.import([{ path: join(dir, 'r.json'), name: 'r.json' }], dir);
  }
  if (operations.length) db.prepare("INSERT INTO api_docs (id, name, title, hosts, pages, added_at, warnings, operations) VALUES ('d', 'platform.pdf', 'Platform API', ?, 9, 1, '[]', ?)").run(JSON.stringify(['api.sit.wealth.example']), JSON.stringify(operations.map((o, i) => ({ id: String(i), title: '', page: 1, statuses: [], text: '', ...o }))));
  const reruns = new Reruns(store, { folder, environments: [], base: {} }), suite = new Suite(reruns, store, new Docs(store));
  t.after(() => reruns.close());
  const finish = async (fresh = false): Promise<Done> => { for (let first = true; ; first = false) { const v = await suite.view(first && fresh); if (v.status === 'done') return v; assert.ok(v.status === 'scanning' && Date.now() - v.since < 60_000 && v.done <= v.total); await sleep(20); } };
  return { folder, suite, finish };
}

const ci = { '.env.uat': 'A=1', '.env.sit': 'A=1', 'azure-pipelines.yml': 'trigger: none\nparameters:\n- name: environment\n  values: [uat, sit]\nsteps:\n- script: npx playwright test\n  env:\n    TEST_ENV: ${{ parameters.environment }}\n' };

test('finds what’s worth fixing, and which tests it affects', async t => {
  const s = await scan(t, { ...troubled, ...ci }, [
    { file: 'fees.spec.ts', title: 'waits', statuses: ['failed', 'passed'] }, { file: 'fees.spec.ts', title: 'checks nothing' }, { file: 'fees.spec.ts', title: 'client sees fees' }, { file: 'isa.spec.ts', path: ['ISAs'], title: 'shows fees' }, { file: 'gone.spec.ts', title: 'was deleted' },
  ]);
  const got = await s.finish(), f = got.findings, names = (ids: number[]) => ids.map(i => got.tests[i].title);
  assert.deepEqual([got.tests.length, got.files, got.runs, got.unknown], [17, 3, 1, 1]);
  assert.deepEqual(f.wait.map(w => [w.text, w.file, w.line, names(w.tests)]), [['this.page.waitForTimeout(3000)', 'src/pages/fees.page.ts', 3, ['waits']], ['setTimeout(r, ms)', 'src/support/api.ts', 6, ['waits']]]);
  assert.deepEqual(f.selector.map(w => [w.text, w.line, names(w.tests)]), [["'//table/tbody/tr[3]/td[2]'  depends on position", 2, ['waits']], ["'.css-1x2y3z'  uses a generated class name", 4, []]]);
  assert.deepEqual(f.unawaited.map(w => [w.text, names(w.tests)]), [["expect(page.getByText('Fee')).toBeVisible()", ['forgets to wait']]]);
  assert.deepEqual(f.unchecked.map(w => w.text), ['checks nothing']);
  assert.match(got.notes.join(), /1 test has no checks that could be found, but also uses code that couldn’t be followed/);
  assert.deepEqual(f.skipped.map(w => [w.text, names(w.tests)]), [['Always skipped', ['is skipped']], ['Skipped in some cases: not on Safari', ['is skipped sometimes']], ['Marked as needing a fix', ['is in a broken group']]]);
  assert.deepEqual(got.tests.filter(x => x.state !== 'runs').map(x => x.state), ['skipped', 'sometimes', 'skipped']);
  assert.deepEqual(f.only.map(w => [w.file, w.line, names(w.tests)]), [['tests/copies.spec.ts', 4, ['left in']]]);
  assert.deepEqual(f.duplicate.map(w => [w.text, names(w.tests)]), [['2 tests have the same steps with different values', ['buys', 'buys more']]], 'tests made in a loop aren’t copies');
  assert.deepEqual(f.unused.map(w => w.text).sort(), ['AccountsApi.neverCalled()', 'FeesPage.other()', 'class OrphanPage', 'neverUsed()']);
  assert.deepEqual(f.flaky.map(w => w.text), ['waits  uses a fixed wait, uses a fragile selector']);
  assert.ok(f.unseen.some(w => w.text === 'buys') && !f.unseen.some(w => /client sees|shows fees|is skipped$/.test(w.text)));
  assert.equal(got.tests.find(x => x.title === 'waits')?.last?.outcome, 'flaky');
});

test('shows which documented endpoints the tests call', async t => {
  const s = await scan(t, { ...troubled, ...ci }, [], [{ method: 'POST', path: '/v2/isas' }, { method: 'DELETE', path: '/v2/accounts/{id}' }, { method: 'GET', path: '/v2/accounts/{id}' }, { method: 'GET', path: '/v2/fees/{id}' }]);
  const got = await s.finish(), [doc] = got.docs, names = (ids: number[]) => ids.map(i => got.tests[i].title);
  assert.deepEqual(doc.endpoints.map(e => [e.method, e.path, names(e.tests), names(e.skipped)]), [
    ['POST', '/v2/isas', ['shows fees'], []], ['DELETE', '/v2/accounts/{id}', ['closes an account'], []], ['GET', '/v2/accounts/{id}', [], []], ['GET', '/v2/fees/{id}', [], ['is skipped']],
  ], 'the document’s address is for another environment, but it’s the same system');
  assert.deepEqual(doc.elsewhere, [{ host: 'reports.example', calls: 1 }]);
  assert.ok(!got.others.some(o => o.text.includes('reports.example')), 'it’s already mentioned');
  assert.ok(got.others.some(o => o.method === 'GET' && o.text.endsWith('/v2/unlisted')));
});

test('scans again only when the code changes', async t => {
  const s = await scan(t, { 'playwright.config.ts': 'export default { testMatch: ["**/*.check.ts"] };', 'e2e/a.check.ts': "import { test, expect } from '@playwright/test'; test('one', () => { expect(1).toBe(1); });" });
  const first = await s.finish();
  assert.deepEqual(first.tests.map(x => x.title), ['one'], 'the config names its own test files');
  assert.equal((await s.finish()).at, first.at);
  await files(s.folder, { 'e2e/a.check.ts': "import { test, expect } from '@playwright/test'; test('one', () => { expect(1).toBe(1); }); test('two', () => { expect(1).toBe(1); });" });
  assert.equal((await s.finish()).tests.length, 2);
  const { store } = await setup(t), none = new Suite(new Reruns(store, { folder: null, environments: [], base: {} }), store, new Docs(store));
  assert.equal((await none.view()).status, 'setup');
});

test('only calls a selector fragile when it is', () => {
  for (const s of ['//button[2]', '(//div[@class="x"])[1]', 'xpath=//div/span/a/b/c', '//div/section/ul/li/a']) assert.ok(fragile(s, true), s);
  for (const s of ['div:nth-child(3) > a', '.sc-1a2b3c', '.Button_root__3xK9d', 'main > div > div > ul > li']) assert.ok(fragile(s, true), s);
  for (const s of ['<p>a b c d e f</p>', 'css=.a p >> text="First of the paragraphs"', '#save', '.btn-primary', '[data-testid="row-2"]', 'text=Save', '//*[@data-testid="x"]', '//cdn.example.com/a/b/c/d', 'https://x.test/a[1]', '.col-md-6', '.mt-4', 'form .field input', 'data-testid=a']) assert.equal(fragile(s, true), null, s);
});

test('knows a package’s own test, typed text and time limits for what they are', async t => {
  const s = await scan(t, { 'playwright.config.ts': 'export default {};', 'e2e/a.spec.ts': `import { test, expect } from '@company/e2e'; import { test as unit } from 'vitest';
unit('a unit test', () => {});
test.describe('Shared', () => { test('types', async ({ page, admin }) => { await admin.visit('/'); await page.keyboard.type('one two three four five six'); await page.locator('#a').fill('one two three four five six');
  await new Promise((done, reject) => { page.on('close', done); setTimeout(() => reject(new Error('late')), 9000); }); await new Promise<void>(r => setTimeout(() => r(), 10)); await expect(page).toHaveTitle('x'); }); });`,
    'e2e/b.spec.js': "const { test, expect } = require('@company/e2e'); test('older style', async ({ page }) => { await expect(page).toHaveTitle('x'); });" });
  const got = await s.finish();
  assert.deepEqual(got.tests.map(x => [x.path, x.title]), [[['Shared'], 'types'], [[], 'older style']]);
  assert.deepEqual([got.findings.selector, got.findings.wait.map(w => w.text)], [[], ['setTimeout(() => r(), 10)']]);
});

test('reads file patterns and addresses with gaps', () => {
  for (const [glob, yes, no] of [['**/*.@(spec|test).?(c|m)[jt]s?(x)', 'a/b.spec.ts', 'a/b.ts'], ['tests/*.ts', 'x/tests/a.ts', 'tests/a/b.ts'], ['**/*.{e2e,check}.ts', 'a.check.ts', 'a.checks.ts']]) assert.deepEqual([globToRegex(glob).test(yes), globToRegex(glob).test(no)], [true, false], glob);
  const part = (text: string, kind: 'text' | 'unknown' = 'text') => ({ text, kind, name: 'x', file: null, line: null });
  assert.equal(endpointUrl({ parts: [part('', 'unknown'), part('/accounts/'), part('', 'unknown'), part('/holdings?x=1')] }), 'https://any.invalid/accounts/0/holdings');
  assert.equal(endpointUrl({ parts: [part('https://a.test/'), part('', 'unknown')] }), null);
});

const lines = (got: Done) => got.tests.map(x => [[...x.path, x.title].join(' › '), x.file, x.line, x.state]);

test('lists what Playwright lists, however the tests are made', async t => {
  const s = await scan(t, {
    'package.json': '{}',
    // An unusual config name, deep down, with its tests in another folder.
    'apps/web/e2e/config/my.playwright.config.ts': "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: '../../specs', testMatch: '**/*.flow.ts', projects: [{ name: 'a' }, { name: 'b' }] });",
    'apps/web/lib/make.ts': "import { test, expect } from '@playwright/test'; export const scenario = (name: string, go: (page: any) => Promise<void>) => test(`Scenario: ${name}`, async ({ page }) => { await go(page); });\nexport const cases = JSON.parse('[\"isa\",\"sipp\"]');",
    'apps/web/specs/a.flow.ts': "import { test, expect } from '@playwright/test'; import { cases, scenario } from '../lib/make';\nscenario('opens', async page => { await page.waitForTimeout(500); });\nfor (const c of cases) test(`buys ${c}`, async ({ page }) => { await expect(page).toHaveTitle('x'); });\ntest.describe.skip('Off', () => { test('is off', () => {}); });",
    'apps/web/specs/not-a-test.ts': 'export {};',
  }, [], [], true);
  const got = await s.finish();
  assert.deepEqual([got.listed, got.problem, got.config], [true, null, 'apps/web/e2e/config/my.playwright.config.ts']);
  assert.deepEqual(lines(got).map(x => [x[0], x[3]]).sort(), [['Off › is off', 'skipped'], ['Scenario: opens', 'runs'], ['buys isa', 'runs'], ['buys sipp', 'runs']]);
  assert.ok(got.tests.every(x => x.file === 'apps/web/specs/a.flow.ts'));
  assert.equal((await s.finish()).at, got.at, 'nothing changed, so it isn’t asked again');
});

test('one broken file doesn’t hide the rest', async t => {
  const s = await scan(t, {
    'package.json': '{}', 'playwright.config.ts': 'export default { testDir: "tests" };',
    'src/bad.ts': "export const x = 1; throw new Error('needs a login');",
    'tests/good.spec.ts': "import { test, expect } from '@playwright/test'; test('is fine', () => { expect(1).toBe(1); });",
    'tests/bad.spec.ts': "import { test, expect } from '@playwright/test'; import { x } from '../src/bad'; test('needs the broken one', () => { expect(x).toBe(1); });",
  }, [], [], true);
  const got = await s.finish();
  assert.equal(got.listed, true);
  assert.deepEqual(got.tests.map(x => x.title).sort(), ['is fine', 'needs the broken one']);
  assert.match(got.notes.join('\n'), /couldn’t load src\/bad\.ts: .*needs a login/);
});

test('uses the editor’s variables, and lets you choose the config and environment', async t => {
  const s = await scan(t, {
    'package.json': '{}', '.vscode/settings.json': '{ // for the extension\n "playwright.env": { "TEAM": "dealing", }, }',
    'playwright.config.ts': "if (!process.env.TEAM) throw new Error('TEAM is missing'); export default { testDir: 'tests', testMatch: `${process.env.TEAM}.spec.ts` };",
    'playwright.other.config.ts': "throw new Error('password=hunter2hunter2 is wrong');",
    'tests/dealing.spec.ts': "import { test, expect } from '@playwright/test'; test('deals', () => { expect(1).toBe(1); });",
    'tests/more.spec.ts': "import { test, expect } from '@playwright/test'; test('is for another team', async ({ page }) => { await page.waitForTimeout(9); expect(1).toBe(1); });",
  }, [], [], true);
  const first = await s.finish();
  assert.deepEqual([first.config, first.configs, first.tests.map(x => x.title)], ['playwright.config.ts', ['playwright.config.ts', 'playwright.other.config.ts'], ['deals']]);
  assert.deepEqual(first.findings.wait, [], 'test files this config leaves out aren’t looked at');
  s.suite.choose({ config: 'playwright.other.config.ts', environment: null });
  const second = await s.finish();
  assert.deepEqual([second.listed, second.config, second.tests.length], [false, 'playwright.other.config.ts', 2], 'the code is read instead');
  assert.ok(second.problem && !second.problem.includes('hunter2'), String(second.problem));
});

test('doesn’t load the config for an environment nobody has allowed', async t => {
  const s = await scan(t, { ...ci, 'package.json': '{}', 'playwright.config.ts': "export default { testDir: 'tests', testMatch: `${process.env.TEST_ENV ?? 'none'}.spec.ts` };",
    'tests/none.spec.ts': "import { test } from '@playwright/test'; test('without one', () => {});", 'tests/uat.spec.ts': "import { test } from '@playwright/test'; test('for uat', () => {});" }, [], [], true);
  const first = await s.finish();
  assert.deepEqual([first.environment, first.tests.map(x => x.title), first.environments.map(e => e.name).sort()], [null, ['without one'], ['sit', 'uat']]);
  s.suite.choose({ config: null, environment: first.environments.find(e => e.name === 'uat')!.id });
  assert.deepEqual((await s.finish()).tests.map(x => x.title), ['for uat']);
});
