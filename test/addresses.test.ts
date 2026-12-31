import assert from 'node:assert/strict';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Addresses } from '../server/addresses.ts';
import { createApp } from '../server/app.ts';
import { Reruns } from '../server/reruns.ts';
import { files, realistic } from './made-up.ts';
import { setup } from './helpers.ts';

const modules = join(import.meta.dirname, '..', 'node_modules');

/** The realistic suite with a failure from it, and a Playwright of its own. */
async function suite(t: TestContext, failedAt: string, more: Record<string, string> = {}) {
  const { db, dir, store } = await setup(t), folder = join(dir, 'repo');
  await mkdir(folder);
  await symlink(modules, join(folder, 'node_modules'), 'junction');
  await files(folder, {
    ...realistic, 'configuration/sit.json': realistic['configuration/uat.json'].replaceAll('uat', 'sit'), 'configuration/prod.json': '{}',
    '.env.uat': 'DB_PASSWORD=very-private-1', '.env.sit': 'DB_PASSWORD=very-private-1', '.env.prod': 'DB_PASSWORD=very-private-1',
    'azure-pipelines.yml': 'trigger: none\nparameters:\n- name: environment\n  values: [uat, sit, prod]\nsteps:\n- script: npx playwright test\n  env:\n    TEST_ENV: ${{ parameters.environment }}\n    USER_TYPE: adviser\n', ...more,
  });
  await writeFile(join(dir, 'report.json'), JSON.stringify({
    config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [],
    suites: [{ title: 'isa.spec.ts', file: 'isa.spec.ts', specs: [], suites: [{ title: 'ISAs', specs: [{ title: 'shows fees', file: 'isa.spec.ts', line: 5, tests: [{ projectName: 'adviser-chromium', status: 'unexpected', results: [{ retry: 0, status: 'failed', duration: 1, startTime: '2026-12-01T09:00:00Z', errors: [{ message: `Error: page.goto: net::ERR_FAILED at ${failedAt}` }], attachments: [] }] }] }] }] }],
  }));
  const { id: run } = await store.import([{ path: join(dir, 'report.json'), name: 'report.json' }], dir);
  const id = (db.prepare('SELECT id FROM tests WHERE run_id = ?').get(run) as { id: number }).id;
  const { SystemRoot, PATH, Path, TEMP, TMP, USERPROFILE, HOME } = process.env;
  const reruns = new Reruns(store, { folder, environments: [], base: { SystemRoot, PATH: PATH ?? Path, TEMP, TMP, USERPROFILE, HOME } });
  t.after(() => reruns.close());
  return { dir, folder, id, store, reruns, addresses: new Addresses(reruns) };
}

test('shows where a test should have gone beside where it went', { timeout: 60_000 }, async t => {
  const s = await suite(t, 'https://portal.uat.wealth.example/accounts');
  const before = (await s.addresses.forTest(s.id, null))!;
  assert.deepEqual([before.environment, before.asked, before.verdict], ['uat', false, null], 'the config isn’t run where reruns aren’t allowed');
  assert.equal(before.opens[0].text, 'https://login-uat.wealth.example/adviser', 'but the code can still be read');

  s.reruns.allow(['uat', 'sit']);
  const now = (await s.addresses.forTest(s.id, null))!;
  assert.deepEqual([now.asked, now.verdict, now.used, now.notes], [true, 'same', ['portal.uat.wealth.example'], []]);
  assert.deepEqual(now.base!.parts.map(p => [p.text, p.name, p.line]), [['https://portal.', null, 2], ['uat', 'TEST_ENV', 3], ['.', null, 2], ['wealth.example', null, 1]]);

  const view = await s.reruns.view(s.id);
  assert.ok(view?.status === 'ok');
  const sit = (await s.addresses.forTest(s.id, view.environments.find(e => e.name === 'sit')!.id))!;
  assert.deepEqual([sit.environment, sit.base!.text, sit.verdict], ['sit', 'https://portal.sit.wealth.example', null], 'only the environment it failed in is compared');
  assert.ok(!/hunter22|very-private/.test(JSON.stringify([before, now, sit])));
});

test('spots a test that went to the wrong place', { timeout: 60_000 }, async t => {
  // The build says uat, but the browser ended up somewhere else.
  const s = await suite(t, 'https://portal.old.example/accounts');
  s.reruns.builds = async () => ({ yamlPath: '/azure-pipelines.yml', parameters: { environment: 'uat' }, variables: {}, expanded: null, logs: [] });
  s.reruns.allow(['uat']);
  const found = (await s.addresses.forTest(s.id, null))!;
  assert.deepEqual([found.environment, found.verdict, found.used], ['uat', 'different', ['portal.old.example']]);
});

test('lists every allowed environment, and knows one by its address', { timeout: 60_000 }, async t => {
  // Nothing in this address names the environment.
  const s = await suite(t, 'https://blue.wealth.example/x', { 'src/support/urls.ts': realistic['src/support/urls.ts'].replace('`https://portal.${env.toLowerCase()}.${DOMAIN}`', "({ uat: 'https://blue.wealth.example', sit: 'https://green.wealth.example' } as any)[env]") });
  s.reruns.allow(['uat', 'sit']);
  const book = await s.addresses.book();
  assert.deepEqual(book.environments.map(e => [e.name, e.problem, e.projects.map(p => [p.name, p.base?.text]), e.others.map(o => [o.address.host, o.tests])]), [
    ['sit', null, [['adviser-chromium', 'https://green.wealth.example'], ['adviser-edge', 'https://green.wealth.example']], [['login-sit.wealth.example', 1], ['api.sit.wealth.example', 1]]],
    ['uat', null, [['adviser-chromium', 'https://blue.wealth.example'], ['adviser-edge', 'https://blue.wealth.example']], [['login-uat.wealth.example', 1], ['api.uat.wealth.example', 1]]],
  ]);
  assert.deepEqual([book.waiting, book.tests], [['prod'], 1]);
  const view = await s.reruns.view(s.id);
  assert.ok(view?.status === 'ok');
  assert.deepEqual([view.found?.failedIn, view.environments.find(e => e.id === view.chosen)?.name, view.looking], ['uat', 'uat', false]);
});

test('says why a config wouldn’t load, without its secrets, and leaves nothing behind', { timeout: 60_000 }, async t => {
  const s = await suite(t, 'https://portal.uat.wealth.example/', { 'src/support/projects.ts': 'export function buildProjects() { throw new Error("no login for very-private-1"); }' });
  s.reruns.allow(['uat']);
  const before = (await readdir(s.folder)).sort();
  const found = (await s.addresses.forTest(s.id, null))!;
  assert.equal(found.asked, false);
  assert.match(found.notes[0], /couldn’t be loaded for uat: Error: no login for \[hidden\]/);
  assert.deepEqual((await readdir(s.folder)).sort(), before);
  assert.equal((await s.addresses.book()).environments[0].problem, found.notes[0]);
});

test('answers the pages, and ticking one environment leaves the others alone', { timeout: 60_000 }, async t => {
  const s = await suite(t, 'https://portal.uat.wealth.example/');
  const app = createApp(s.store, { dataDir: join(s.dir, 'data'), rerun: s.reruns.config, apis: [], ado: { links: [] }, datadog: { services: [] } } as never, { reruns: s.reruns });
  const at = 'http://localhost:4600', headers = { host: 'localhost:4600', 'content-type': 'application/json' };
  const tick = (names: string[], seen: string[]) => app.request(`${at}/api/reruns/environments`, { method: 'PUT', headers, body: JSON.stringify({ names, seen }) });
  await Promise.all([tick(['uat'], ['uat']), tick(['sit'], ['sit'])]);
  assert.deepEqual(s.reruns.allowed().sort(), ['sit', 'uat']);
  await tick([], ['sit']);
  assert.deepEqual(s.reruns.allowed(), ['uat']);
  const get = async (path: string) => { const r = await app.request(at + path, { headers }); return [r.status, await r.json()]; };
  const [status, found] = await get(`/api/tests/${s.id}/addresses`);
  assert.deepEqual([status, found.asked, found.verdict], [200, true, 'same']);
  assert.match((await get(`/api/tests/${s.id}/addresses?environment=found-nope`))[1].problem, /isn’t there any more/);
  assert.equal((await get('/api/tests/999/addresses'))[0], 404);
  const [, book] = await get('/api/addresses');
  assert.deepEqual([book.environments.length, book.waiting], [1, ['prod', 'sit']]);
});
