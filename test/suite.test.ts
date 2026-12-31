import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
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

type Done = Extract<SuiteScan, { status: 'done' }>;

async function scan(t: TestContext, all: Record<string, string>, results: { file: string; path?: string[]; title: string; statuses?: string[] }[] = [], operations: Partial<ApiOperation>[] = []) {
  const { db, dir, store } = await setup(t), folder = join(dir, 'repo');
  await mkdir(folder);
  await files(folder, all);
  if (results.length) {
    const specs = results.map(r => ({ title: r.title, file: r.file, line: 1, tests: [{ projectName: 'chromium', status: r.statuses?.length === 2 ? 'flaky' : 'expected', results: (r.statuses ?? ['passed']).map((status, retry) => ({ retry, status, duration: 1, startTime: '2026-12-01T09:00:00Z', errors: [], attachments: [] })) }] }));
    const suites = results.map((r, i) => ({ title: r.file, file: r.file, ...(r.path?.length ? { specs: [], suites: [{ title: r.path[0], specs: [specs[i]] }] } : { specs: [specs[i]] }) }));
    await writeFile(join(dir, 'r.json'), JSON.stringify({ config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [], suites }));
    await store.import([{ path: join(dir, 'r.json'), name: 'r.json' }], dir);
  }
  if (operations.length) db.prepare("INSERT INTO api_docs (id, name, title, hosts, pages, added_at, warnings, operations) VALUES ('d', 'platform.pdf', 'Platform API', ?, 9, 1, '[]', ?)").run(JSON.stringify(['api.sit.wealth.example']), JSON.stringify(operations.map((o, i) => ({ id: String(i), title: '', page: 1, statuses: [], text: '', ...o }))));
  const reruns = new Reruns(store, { folder, environments: [], base: {} }), suite = new Suite(reruns, store, new Docs(store));
  t.after(() => reruns.close());
  const finish = async (fresh = false): Promise<Done> => { for (let first = true; ; first = false) { const v = await suite.view(first && fresh); if (v.status === 'done') return v; assert.equal(v.status, 'scanning'); await sleep(20); } };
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
