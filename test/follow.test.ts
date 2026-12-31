import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Follower, type FollowOptions } from '../server/follow.ts';
import type { Address } from '../shared/types.ts';
import { setup } from './helpers.ts';
import { files, realistic } from './made-up.ts';

/** Follows a made-up project. The answer lists what each test opens. */
async function follow(t: TestContext, all: Record<string, string>, more: Partial<FollowOptions> = {}, project = '') {
  const { dir } = await setup(t);
  const root = join(dir, 'code');
  await files(root, { 'playwright.config.ts': 'export default {};', ...all });
  const f = new Follower({ root, folder: root, config: join(root, 'playwright.config.ts'), vars: {}, hidden: [], complete: true, ...more });
  const base = f.project(project);
  const opens = (file: string, title?: string) => { const found = f.testsIn(join(root, file)); const it = title ? found.find(x => x.title === title) : found[0]; assert.ok(it, `${title} in ${found.map(x => x.title).join()}`); return f.opens(it, base); };
  return { f, base, root, opens, text: (file: string, title?: string) => opens(file, title).map(o => o.text) };
}
const made = (a: Address) => a.parts.map(p => [p.text || p.name, p.kind, p.kind === 'text' || p.kind === 'setting' ? `${p.file}${p.line ? `:${p.line}` : ''}` : p.name]);

test('follows a realistic suite from the config to every address', async t => {
  const s = await follow(t, realistic, { vars: { TEST_ENV: 'uat', USER_TYPE: 'adviser' } }, 'adviser-edge');
  const opened = s.opens('tests/isa.spec.ts', 'shows fees');
  assert.deepEqual(opened.map(o => o.text), [
    'https://login-uat.wealth.example/adviser', 'https://portal.uat.wealth.example/accounts', 'https://api.uat.wealth.example/v2/isas', 'https://portal.uat.wealth.example/accounts/isa/{made.id}?tab=fees',
  ]);
  assert.deepEqual(made(opened[0]), [['https://login-', 'text', 'src/support/urls.ts:4'], ['uat', 'variable', 'TEST_ENV'], ['.wealth.example/adviser', 'text', 'src/support/urls.ts:4']]);
  assert.deepEqual(opened[0].via, ['the accounts fixture', 'the signedIn fixture', 'LoginPage.signIn']);
  assert.deepEqual(made(opened[2]), [['https://api.uat.wealth.example/v2', 'setting', 'configuration/uat.json'], ['/isas', 'text', 'tests/isa.spec.ts:6']]);
  assert.deepEqual([opened[2].kind, opened[2].method, opened[2].host, opened[3].whole, opened[3].host], ['call', 'POST', 'api.uat.wealth.example', false, 'portal.uat.wealth.example']);
  assert.deepEqual(opened[3].parts.at(-3), { text: '', kind: 'unknown', name: 'made.id', file: 'tests/isa.spec.ts', line: 7 });
  assert.ok(!JSON.stringify(opened).includes('hunter22') && !JSON.stringify(opened).includes('adv1'));
  assert.deepEqual([...s.f.notes], []);
});

test('says what it can’t know, and never guesses', async t => {
  const code = { 'a.spec.ts': `import { test } from '@playwright/test'; import { site } from 'some-package';
const env = process.env.TEST_ENV ?? 'dev';
let host = 'https://a.test'; if (process.env.OTHER) host = 'https://b.test';
test('x', async ({ page }) => { await page.goto(\`https://\${env}.x.test\`); await page.goto(host); await page.goto(site.url); if (site.on) await page.goto('https://c.test'); await page.goto(site.on ? 'https://d.test' : 'https://e.test'); });` };
  const unasked = await follow(t, code, { complete: false });
  assert.deepEqual(unasked.text('a.spec.ts'), ['https://{TEST_ENV}.x.test', '{host}', '{site.url}', 'https://c.test', '{site.on ? \'https://d.test\' : \'https://e…}']);
  assert.deepEqual(unasked.opens('a.spec.ts').map(o => o.sometimes), [false, false, false, true, false]);
  const asked = await follow(t, code);
  assert.deepEqual(asked.text('a.spec.ts').slice(0, 2), ['https://dev.x.test', 'https://a.test'], 'a variable that isn’t set really isn’t');
});

test('handles the many ways addresses get put together', async t => {
  const line = (code: string) => `import { test } from '@playwright/test'; import * as all from './lib'; import cfg from './cfg.json' with { type: 'json' }; const { sites, Env, make } = all;\ntest('x', async ({ page, context, browser, playwright }) => { ${code} });`;
  const lib = `export * from './more'; export enum Env { Uat = 'UAT' } export const make = { url(app: string, { path = '/' } = {}) { return new URL(path, 'https://' + [app, 'x', 'test'].join('.')).toString(); } };
export const sites: Record<string, string> = { uat: 'https://uat.test', ...{ dev: 'https://dev.test/' } }; class S { static host = 's.test'; static get url() { return \`https://\${S.host}\`; } #p = '/deep'; get deep() { return S.url + this.#p; } } export { S as Site };`;
  const cases: [string, string[]][] = [
    ['await page.goto(sites[Env.Uat.toLowerCase()])', ['https://uat.test']],
    ['await page.goto(make.url("app", { path: "/a?b=1" })); await page.goto(make.url("app"))', ['https://app.x.test/a?b=1', 'https://app.x.test/']],
    ['await page.goto(all.Site.url); await page.goto(new all.Site().deep)', ['https://s.test', 'https://s.test/deep']],
    ['await page.goto(all.fromMore)', ['https://more.test']],
    ['await page.goto(sites.dev.replace(/\\/$/, "") + "/x")', ['https://dev.test/x']],
    ['for (const [k, v] of Object.entries(sites)) await page.goto(`${v}?k=${k}`)', ['https://uat.test?k=uat', 'https://dev.test/?k=dev']],
    ['const u = new URL(sites.uat); u.pathname = "/p"; u.searchParams.set("q", "1"); await page.goto(u.href)', ['https://uat.test/p?q=1']],
    ['await page.goto("/rel"); await page.goto("next"); await page.goto("./")', ['https://base.test/rel', 'https://base.test/app/next', 'https://base.test/app/']],
    ['const p = await browser.newPage({ baseURL: "https://own.test" }); await p.goto("/z")', ['https://own.test/z']],
    ['const api = await playwright.request.newContext({ baseURL: "https://api.test" }); await api.get("/y"); await page.request.get("/w"); await context.request.put("/v")', ['https://api.test/y', 'https://base.test/w', 'https://base.test/v']],
    ['await page.goto(cfg.site); await page.goto(`https://x.test?token=${cfg.token}`); await page.goto("https://bob:secret1@x.test/?access_token=abc&a=1")', ['https://cfg.test', 'https://x.test?token=[hidden]', 'https://[hidden]@x.test/?access_token=[hidden]&a=1']],
    ['await Promise.all([page.waitForNavigation(), page.goto("https://both.test")])', ['https://both.test']],
    ['const go = async (n: number) => { if (n) { await page.goto("https://r.test/" + n); await go(n - 1); } }; await go(2)', ['https://r.test/2', 'https://r.test/1']],
    ['await page.goto("about:blank"); await page.goto(undefined as any)', []],
  ];
  const all: Record<string, string> = { 'playwright.config.ts': 'module.exports = { use: { baseURL: "https://base.test/app/" } };', 'lib.ts': lib, 'more.ts': 'export const fromMore = "https://more.test";', 'cfg.json': '{"site":"https://cfg.test","token":"abcdef"}' };
  cases.forEach(([code], i) => { all[`${i}.spec.ts`] = line(code); });
  const s = await follow(t, all);
  for (const [i, [code, wanted]] of cases.entries()) assert.deepEqual(s.text(`${i}.spec.ts`), wanted, code);
});

test('stays in its folder, leaves .env files alone, and survives odd code', async t => {
  const s = await follow(t, {
    '.env': 'SITE=https://private.test', '../outside.json': '{"u":"https://outside.test"}', '../outside.ts': 'export const u = "https://outside.test";', 'loop-a.ts': 'import { b } from "./loop-b"; export const a = b;', 'loop-b.ts': 'import { a } from "./loop-a"; export const b = a;',
    'broken.ts': 'export const x = {{{',
    'a.spec.ts': `import { test } from '@playwright/test'; import { u } from '../outside'; import { a } from './loop-a'; import { x } from './broken'; import fs from 'fs';
const out = JSON.parse(fs.readFileSync('../outside.json', 'utf8')), env = fs.readFileSync('.env', 'utf8'); const forever = () => forever(); let n = ''; while (true) { n += 'x'; break; }
for (const type of ['client', 'adviser']) test(\`\${type} signs in\`, async ({ page }) => { forever(); await page.goto(u); await page.goto(out.u); await page.goto(env); await page.goto(a); await page.goto(x); await page.goto('https://ok.test/' + type); });`,
  });
  const got = s.text('a.spec.ts', 'adviser signs in');
  assert.equal(got.at(-1), 'https://ok.test/adviser');
  assert.ok(!/private|outside\.test/.test(got.join()), got.join());
  assert.match([...s.f.notes].join(), /broken\.ts couldn’t be read/);
  const slow = await follow(t, { 'a.spec.ts': `import { test } from '@playwright/test'; const many = [1,2,3,4,5,6,7,8,9,10]; test('x', async ({ page }) => { ${'many.forEach(() => '.repeat(8)}page.goto('https://x.test')${')'.repeat(8)}; });` });
  const began = Date.now();
  slow.opens('a.spec.ts');
  assert.ok(Date.now() - began < 5000);
  assert.match([...slow.f.notes].join(), /too long to follow/);
});

test('doesn’t assume a project’s settings when it can’t tell which project it is', async t => {
  const unasked = await follow(t, realistic, { vars: { TEST_ENV: 'uat' }, complete: false }, 'adviser-edge');
  assert.equal(unasked.opens('tests/isa.spec.ts')[0].whole, false, 'the type of user isn’t known');
  const lost = await follow(t, realistic, { vars: { TEST_ENV: 'uat', USER_TYPE: 'client' } }, 'something-else');
  assert.deepEqual([lost.base, lost.opens('tests/isa.spec.ts')[0].whole], [null, false]);
});
