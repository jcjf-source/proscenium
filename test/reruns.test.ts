import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listRuns } from '../server/queries.ts';
import { closest, findListed } from '../server/find.ts';
import type { ListedTest } from '../server/listing.ts';
import { checkReruns, readEnvironments, rerunFolder, Reruns, selectTest, type RerunEnvironment } from '../server/reruns.ts';
import { setup } from './helpers.ts';

const modules = resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules');

test('reads environments and the tests folder from settings', () => {
  assert.deepEqual(readEnvironments({ RERUN_1_NAME: 'Test', RERUN_1_URL: 'https://t.example.com/app, api.t.example.com', RERUN_1_SET_BASE_URL: 'x', RERUN_1_SET_EMPTY: '', RERUN_12_SET_A: 'y' }), [
    { id: '1', name: 'Test', hosts: ['t.example.com', 'api.t.example.com'], set: { BASE_URL: 'x' } }, { id: '12', name: 'Environment 12', hosts: [], set: { A: 'y' } },
  ]);
  assert.equal(rerunFolder(null, 'https://github.com/a/b', '/home'), null);
  assert.equal(rerunFolder('tests', 'https://github.com/a/b', resolve('/home')), resolve('/home/tests'));
});

test('picks out exactly one test, whatever is in its name', () => {
  const [file, grep, project] = selectTest({ file: 'a/pay.spec.ts', path: ['Pay (card)'], title: 'costs £5.00 --headed', project: 'edge' });
  assert.ok(new RegExp(file).test('C:\\x\\a\\pay.spec.ts') && !new RegExp(file).test('C:\\x\\ba\\pay.spec.ts'));
  const name = new RegExp(grep.slice('--grep='.length));
  assert.ok(name.test('edge a/pay.spec.ts Pay (card) costs £5.00 --headed') && name.test('edge a/pay.spec.ts Pay (card) costs £5.00 --headed @smoke'));
  assert.ok(!name.test('edge a/pay.spec.ts Pay (card) costs £5.00 --headed twice') && !name.test('edge a/pay.spec.ts Pay (card) costs £5x00 --headed'));
  assert.equal(project, '--project=edge');
  assert.ok(new RegExp(selectTest({ file: 'C:\\x\\a\\pay.spec.ts', path: [], title: 'x', project: '' })[0]).test('C:\\x\\a\\pay.spec.ts'));
});

test('finds a test in Playwright’s own list', () => {
  const listed = (file: string, title: string, projects = ['edge'], path: string[] = []): ListedTest => ({ file, at: file, line: 1, title, path, projects, skipped: false });
  const want = (file: string, title: string, project = 'edge') => ({ file, title, project, path: [] });
  const list = [listed('C:\\r\\a\\pay.spec.ts', 'pays'), listed('C:\\r\\b\\pay.spec.ts', 'pays'), listed('C:\\r\\cards.spec.ts', 'adds a card', ['chrome']), listed('C:\\r\\cards.spec.ts', 'removes a card', ['chrome', 'phone'])];
  const got = (w: ReturnType<typeof want>) => { const m = findListed(list, w); return m && ('problem' in m ? m.problem : [m.test.file, m.project, m.notes.length]); };
  assert.deepEqual(got(want('b/pay.spec.ts', 'pays')), ['C:\\r\\b\\pay.spec.ts', 'edge', 0]);
  assert.match(String(got(want('old/pay.spec.ts', 'pays'))), /has 2 tests with this name/);
  assert.deepEqual(got(want('old/wallet.spec.ts', 'adds a card')), ['C:\\r\\cards.spec.ts', 'chrome', 2]);
  assert.match(String(got(want('cards.spec.ts', 'removes a card'))), /“chrome”, “phone”/);
  assert.equal(got(want('cards.spec.ts', 'adds a bank card')), null);
  assert.equal(closest(list, want('cards.spec.ts', 'adds a bank card'))?.title, 'adds a card');
  assert.equal(closest(list, want('cards.spec.ts', 'signs in')), null);
});

/** A small Playwright project that only calls an API, so it needs no browser. */
async function project(t: TestContext) {
  const { db, dir, store } = await setup(t);
  let status = 503;
  const server = createServer((_, res) => res.writeHead(status).end('{}'));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  // So a failed test can't keep the whole run waiting.
  server.unref();
  t.after(() => server.close());
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const folder = join(dir, 'repo', 'e2e');
  await mkdir(join(folder, 'tests'), { recursive: true });
  await symlink(modules, join(folder, 'node_modules'), 'junction');
  await writeFile(join(folder, 'package.json'), '{}');
  await writeFile(join(folder, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests', use: { baseURL: process.env.BASE_URL } });`);
  await writeFile(join(folder, 'tests', 'pay.spec.ts'), `import { expect, test } from '@playwright/test';
test('pays', async ({ request }) => { expect((await request.get('/api/pay')).status()).toBe(200); });
test('pays twice', async () => { throw new Error('the wrong test ran'); });
test('waits', async () => { await new Promise(r => setTimeout(r, 25_000)); });
test('shows settings', async () => { throw new Error('saw ' + [process.env.SECRET_KEY, process.env.DD_API_KEY].join()); });`);
  await writeFile(join(dir, 'report.json'), JSON.stringify({
    config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [],
    suites: [{ title: 'pay.spec.ts', file: 'pay.spec.ts', specs: ['pays', 'waits', 'shows settings', 'was renamed'].map((title, i) => ({ title, file: 'pay.spec.ts', line: i + 2, tests: [{ projectName: '', status: 'unexpected', results: [{ retry: 0, status: 'failed', duration: 1, startTime: '2026-12-01T09:00:00Z', errors: [{ message: `Error: GET http://${host}/api/pay said 503` }], attachments: [] }] }] })) }],
  }));
  const { id } = await store.import([{ path: join(dir, 'report.json'), name: 'report.json' }], dir);
  const find = (title: string) => (db.prepare('SELECT id FROM tests WHERE run_id = ? AND title = ?').get(id, title) as { id: number }).id;
  const { SystemRoot, PATH, Path, TEMP, TMP, USERPROFILE, HOME } = process.env;
  const environments: RerunEnvironment[] = [
    { id: '1', name: 'Test', hosts: [host], set: { BASE_URL: `http://${host}`, SECRET_KEY: 'very-secret-value' } },
    { id: '2', name: 'Staging', hosts: ['staging.example.test'], set: { BASE_URL: `http://${host}` } },
  ];
  const reruns = new Reruns(store, { folder: join(dir, 'repo'), environments, base: { SystemRoot, PATH: PATH ?? Path, TEMP, TMP, USERPROFILE, HOME } });
  t.after(() => reruns.close());
  const view = async (test: number) => { const v = (await reruns.view(test))!; assert.equal(v.status, 'ok'); return v as Extract<typeof v, { status: 'ok' }>; };
  const finish = async (test: number) => { for (;;) { const v = await view(test); if (!v.running) return v; await sleep(100); } };
  return { db, store, reruns, find, view, finish, id, folder, environments, fix: () => { status = 200; } };
}

test('reruns one test where it failed, and keeps it out of the history', { timeout: 60_000 }, async t => {
  const p = await project(t);
  const pays = p.find('pays');
  const before = await p.view(pays);
  assert.deepEqual([before.chosen, before.setup, before.reads, before.folder], ['1', null, ['BASE_URL'], p.folder]);

  await p.reruns.start(pays, '1', false);
  await assert.rejects(p.reruns.start(pays, '1', false), /Another test/);
  const failed = (await p.finish(pays));
  assert.equal(failed.problem, null);
  assert.deepEqual([failed.results.length, failed.results[0].outcome, failed.results[0].same, failed.results[0].warnings], [1, 'failed', false, []]);
  assert.ok(p.db.prepare("SELECT 1 FROM attachments a JOIN attempts x ON x.id = a.attempt_id WHERE x.test_id = ? AND a.name = 'trace' AND a.sha IS NOT NULL").get(failed.results[0].testId), 'keeps the trace');

  p.fix();
  await p.reruns.start(pays, '2', false);
  const [passed] = (await p.finish(pays)).results;
  assert.equal(passed.outcome, 'passed');
  assert.match(passed.warnings[0], /This ran against 127\.0\.0\.1:\d+, not Staging/);

  assert.deepEqual(listRuns(p.db).map(r => r.id), [p.id]);
  await p.store.remove([p.id]);
  assert.equal((p.db.prepare('SELECT COUNT(*) n FROM runs').get() as { n: number }).n, 0);
});

test('follows a test that has moved, and says when its file won’t load', { timeout: 60_000 }, async t => {
  const p = await project(t);
  const pays = p.find('pays'), spec = join(p.folder, 'tests', 'pay.spec.ts'), code = await readFile(spec, 'utf8');
  p.fix();
  await mkdir(join(p.folder, 'tests', 'cards'));
  await writeFile(join(p.folder, 'tests', 'cards', 'checkout.spec.ts'), code);
  await writeFile(spec, "import { test } from '@playwright/test';\ntest('other', () => {});");
  await p.reruns.start(pays, '1', false);
  const moved = await p.finish(pays);
  assert.equal(moved.problem, null);
  assert.equal(moved.results[0].outcome, 'passed');
  assert.match(moved.results[0].warnings[0], /moved to .*checkout\.spec\.ts/);

  await rm(join(p.folder, 'tests', 'cards'), { recursive: true });
  await writeFile(spec, `throw new Error('no key: very-secret-value');\n${code}`);
  await p.reruns.start(pays, '1', false);
  const broken = (await p.finish(pays)).problem!.message;
  assert.match(broken, /couldn’t load .*pay\.spec\.ts: .*no key/);
  assert.doesNotMatch(broken, /very-secret-value/);
});

test('stops a rerun, explains a missing test, and keeps settings private', { timeout: 60_000 }, async t => {
  const p = await project(t);
  const waits = p.find('waits');
  await p.reruns.start(waits, '1', false);
  await sleep(1500);
  const began = Date.now();
  p.reruns.stop(waits);
  const stopped = await p.finish(waits);
  assert.ok(Date.now() - began < 10_000);
  assert.deepEqual([stopped.results.length, stopped.problem], [0, null]);

  // Stopped while Playwright is still being asked for the test, by a config that never finishes loading.
  const config = join(p.folder, 'playwright.config.ts'), usual = await readFile(config, 'utf8');
  await writeFile(config, `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25_000);\n${usual}`);
  await p.reruns.start(waits, '1', false);
  await sleep(1000);
  assert.deepEqual((await p.view(waits)).running?.lines, ['Finding this test in your copy…']);
  const asked = Date.now();
  p.reruns.stop(waits);
  assert.equal((await p.finish(waits)).problem, null);
  assert.ok(Date.now() - asked < 10_000);
  await writeFile(config, usual);

  const gone = p.find('was renamed');
  await p.reruns.start(gone, '1', false);
  assert.match((await p.finish(gone)).problem!.message, /isn’t in .*renamed or removed/);

  const shows = p.find('shows settings');
  process.env.DD_API_KEY = 'proscenium-own-key';
  t.after(() => { delete process.env.DD_API_KEY; });
  await p.reruns.start(shows, '1', false);
  const shown = await p.finish(shows);
  assert.doesNotMatch(JSON.stringify([shown, p.db.prepare('SELECT errors FROM attempts').all(), p.db.prepare('SELECT message, headline FROM tests').all()]), /proscenium-own-key|very-secret-value/);
  await assert.rejects(p.reruns.start(shows, '9', false), /Choose an environment/);
});

test('checks the setup', async t => {
  const p = await project(t);
  const [ok] = await checkReruns({ folder: p.folder, environments: p.environments, base: {} });
  assert.equal(ok.status, 'ok');
  assert.equal((await checkReruns({ folder: p.folder, environments: [{ ...p.environments[0], set: {} }], base: {} }))[0].status, 'warn');
  assert.match((await checkReruns({ folder: join(p.folder, 'tests'), environments: p.environments, base: {} }))[0].detail, /no Playwright config/);
});
