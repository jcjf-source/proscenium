import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Addresses } from '../server/addresses.ts';
import { waysByProject } from '../server/environments.ts';
import { checkReruns, Reruns, toldEnvironments } from '../server/reruns.ts';
import type { RerunView } from '../shared/types.ts';
import { setup } from './helpers.ts';
import { files } from './made-up.ts';

const modules = resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules');
const { SystemRoot, PATH, Path, TEMP, TMP, USERPROFILE, HOME } = process.env;

/** A checkout with one failing test from the project given. */
async function checkout(t: TestContext, project: string, all: Record<string, string>) {
  const { db, dir, store } = await setup(t), root = join(dir, 'repo'), report = join(dir, 'report.json');
  await files(root, { 'package.json': '{"type":"module"}', 'tests/pay.spec.ts': "import { test, expect } from '@playwright/test';\ntest('pays', async ({ baseURL }, info) => { expect(`${info.project.name} ${baseURL}`).toBe('x'); });", ...all });
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(join(modules, '@playwright'), join(root, 'node_modules/@playwright'), 'junction');
  await writeFile(report, JSON.stringify({ config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [], suites: [{ title: 'pay.spec.ts', file: 'pay.spec.ts', specs: [{ title: 'pays', file: 'pay.spec.ts', line: 2, tests: [{ projectName: project, status: 'unexpected', results: [{ retry: 0, status: 'failed', duration: 5, startTime: '2026-12-01T09:00:00Z', errors: [{ message: 'Error: no' }] }] }] }] }] }));
  const { id: run } = await store.import([{ path: report, name: 'report.json' }], dir), { id } = db.prepare('SELECT id FROM tests WHERE run_id = ?').get(run) as { id: number };
  const config = { folder: root, environments: [], base: { SystemRoot, PATH: PATH ?? Path, TEMP, TMP, USERPROFILE, HOME } }, reruns = new Reruns(store, config);
  t.after(() => reruns.close());
  const view = async () => { for (;;) { const v = (await reruns.view(id)) as Extract<RerunView, { status: 'ok' }>; if (!v.looking && !v.running) return v; await sleep(50); } };
  const message = (test: number) => (db.prepare('SELECT message FROM tests WHERE id = ?').get(test) as { message: string }).message;
  return { db, id, config, reruns, view, message };
}

test('finds environments that are chosen by Playwright project', { timeout: 60_000 }, async t => {
  const p = await checkout(t, 'uat-adviser', { 'playwright.config.ts': "import { defineConfig } from '@playwright/test';\nconst all = ['sit', 'uat', 'prod'].flatMap(e => ['adviser', 'client'].map(u => ({ name: `${e}-${u}`, use: { baseURL: `https://${u}.${e}.wealth.example` } })));\nexport default defineConfig({ testDir: 'tests', projects: all });" });
  const first = await p.view();
  assert.deepEqual([first.setup, first.found?.source, first.found?.failedIn], [null, 'playwright', 'uat']);
  assert.deepEqual(first.found!.environments.map(e => [e.name, e.allowed, e.live]), [['prod', false, true], ['sit', false, false], ['uat', false, false]]);
  p.reruns.allow(['sit', 'uat']);
  const ready = await p.view();
  assert.deepEqual(ready.environments.map(e => [e.name, e.project, e.uses]), [['sit', 'sit-adviser', []], ['uat', 'uat-adviser', []]]);
  assert.equal(ready.chosen, ready.environments[1].id);
  await p.reruns.start(p.id, ready.environments[0].id, false);
  const done = await p.view();
  assert.equal(done.problem, null);
  assert.match(p.message(done.results[0].testId!), /sit-adviser https:\/\/adviser\.sit\.wealth\.example/);
  const book = await new Addresses(p.reruns).book();
  assert.deepEqual(book.environments.map(e => [e.name, e.projects.map(x => x.name)]), [['sit', ['sit-adviser', 'sit-client']], ['uat', ['uat-adviser', 'uat-client']]]);
  assert.deepEqual((await p.reruns.layout({ config: null, environment: null })).environments, []);
});

test('sees which variable a config reads through a helper, even when it won’t load without one', { timeout: 60_000 }, async t => {
  const p = await checkout(t, 'adviser', {
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@config/*": ["configuration/*"] } } }',
    'playwright.config.ts': "import { defineConfig } from '@playwright/test';\nimport { settings } from '@config/load';\nexport default defineConfig({ testDir: 'tests', projects: [{ name: 'adviser', use: { baseURL: settings.url } }] });",
    'configuration/load.ts': "import { readFileSync } from 'node:fs';\nconst read = (name: string) => process.env[name];\nconst copy = { ...process.env };\nexport const settings = JSON.parse(readFileSync(new URL(`./environments/${read('TARGET_ENV')}.json`, import.meta.url), 'utf8'));",
    ...Object.fromEntries(['sit', 'uat', 'preprod'].map(e => [`configuration/environments/${e}.json`, JSON.stringify({ url: `https://portal.${e}.wealth.example` })])),
  });
  const found = await p.view();
  assert.equal(found.setup, null);
  assert.deepEqual([found.found!.environments.map(e => e.name), found.found!.source, found.reads], [['preprod', 'sit', 'uat'], 'playwright', ['TARGET_ENV']]);
  p.reruns.allow(['sit']);
  const [sit] = (await p.view()).environments;
  assert.deepEqual(sit.uses, [{ name: 'TARGET_ENV', value: 'sit' }]);
  await p.reruns.start(p.id, sit.id, false);
  assert.match(p.message((await p.view()).results[0].testId!), /adviser https:\/\/portal\.sit\.wealth\.example/);
});

test('asks once when nothing says how the environment is chosen', { timeout: 60_000 }, async t => {
  const p = await checkout(t, 'adviser', { 'playwright.config.ts': "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests', projects: [{ name: 'adviser', use: { baseURL: `https://${process.env.REGION ?? 'none'}.wealth.example` } }] });" });
  const stuck = await p.view();
  assert.match(stuck.setup!, /couldn’t tell how/);
  assert.deepEqual(stuck.hints, { names: [], variables: ['REGION'], problem: null });
  assert.equal((await checkReruns(p.config))[0].status, 'warn');
  for (const bad of [{ variable: 'PATH', names: ['a'] }, { variable: 'NODE_OPTIONS', names: ['a'] }, { variable: 'A B', names: ['a'] }]) assert.throws(() => p.reruns.tell(bad), /Choose the variable/);
  for (const names of [[], ['a b'], 'uat', [1]]) assert.throws(() => p.reruns.tell({ variable: 'REGION', names }), /List your environments/);
  p.reruns.tell({ variable: 'REGION', names: ['jupiter', 'Saturn', 'saturn'] });
  const v = await p.view();
  assert.deepEqual([v.setup, v.found!.source, v.found!.environments.map(e => [e.name, e.allowed])], [null, 'you', [['jupiter', false], ['saturn', false]]]);
  assert.match((await checkReruns(p.config, [], toldEnvironments(p.db)))[0].detail, /Found jupiter, saturn, but/);
  p.reruns.allow(['jupiter']);
  assert.deepEqual((await p.view()).environments[0].uses, [{ name: 'REGION', value: 'jupiter' }]);
  p.reruns.tell(null);
  assert.match((await p.view()).setup!, /couldn’t tell how/);
});

test('doesn’t mistake kinds of test or user for environments', () => {
  const ways = (names: string[], known: string[] = []) => waysByProject({ projects: names.map(name => ({ name, baseURL: null })), names: known, commands: [], hosts: [], project: '', reads: [], source: 'playwright' })?.names ?? null;
  assert.equal(ways(['chromium', 'firefox', 'webkit']), null);
  assert.equal(ways(['integration', 'live-smoke']), null);
  assert.equal(ways(['uat-adviser', 'uat-client']), null, 'one alone may only be what it falls back to');
  assert.deepEqual(ways(['SIT Adviser', 'UAT Adviser', 'setup']), ['SIT', 'UAT']);
  assert.deepEqual(ways(['jupiter-adviser', 'saturn-adviser'], ['jupiter', 'saturn']), ['jupiter', 'saturn']);
});
