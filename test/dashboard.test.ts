import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { readTiles } from '../server/dashboard.ts';
import type { Config } from '../server/env.ts';
import type { FailingView, FlakyView, PipelineFound, PipelineOverview, PipelineSource, RunSummary, Tile } from '../shared/types.ts';
import { readLines } from '../web/src/links.ts';
import { fakeAdo } from './fake-ado.ts';
import { setup } from './helpers.ts';

async function start(t: TestContext, links: string[] = []) {
  const s = await setup(t);
  const ado = fakeAdo();
  const config: Config = { port: 1, dataDir: join(s.dir, 'data'), maxUploadBytes: 50_000_000, rulesFile: null, updates: false, testRepo: null, rerun: { folder: null, environments: [], base: {} }, apis: [], ado: { links, pat: 'PAT' }, datadog: { site: null, apiKey: null, appKey: null, env: null, services: [] } };
  const app = createApp(s.store, config, { fetch: ado.fetch });
  const call = (path: string, method = 'GET', body?: unknown) => app.request(path, { method, headers: { host: 'localhost:1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const get = async <T>(path: string, method = 'GET', body?: unknown) => { const res = await call(path, method, body); assert.equal(res.status, 200, path); return await res.json() as T; };
  const settled = async () => { for (;;) { const o = await get<PipelineOverview>('/api/pipelines/overview'); if (!o.checking && o.pipelines.every(p => p.checked)) return o; await new Promise(r => setTimeout(r, 10)); } };
  /** Imports a report where each test has the given outcome, and ties it to a pipeline. */
  const run = async (name: string, day: number, tests: Record<string, 'passed' | 'failed' | 'flaky'>, link?: string, error = 'Error: Payment refused') => {
    const startedAt = new Date(Date.now() - day * 86_400_000).toISOString();
    const result = (status: string, retry = 0) => ({ retry, status, duration: 5, startTime: startedAt, errors: status === 'failed' ? [{ message: error }] : [], attachments: [] });
    const path = join(s.dir, `${name}.json`);
    await writeFile(path, JSON.stringify({ config: { version: '1.50.0' }, errors: [], stats: { startTime: startedAt, duration: 5 }, suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: Object.entries(tests).map(([title, o], i) => ({ title, file: 'a.spec.ts', line: i + 1, tests: [{ projectName: '', status: { passed: 'expected', failed: 'unexpected', flaky: 'flaky' }[o], results: o === 'flaky' ? [result('failed'), result('passed', 1)] : [result(o)] }] })) }] }));
    const { id } = await s.store.import([{ path, name: `${name}.json` }], s.dir, { name });
    if (link) s.db.prepare('INSERT INTO run_links VALUES (?, ?)').run(id, link);
    return id;
  };
  return { ...s, ado, call, get, settled, run };
}

test('finds what pasted links hold, then adds the chosen pipelines under their new names', async t => {
  const { get, call, settled } = await start(t);
  const found = await get<PipelineFound[]>('/api/pipelines/look', 'POST', { links: ['https://dev.azure.com/org/proj', 'https://dev.azure.com/org/proj/_build?definitionId=1&_a=summary', 'https://evil.test/a/b'] });
  assert.deepEqual(found.map(f => [f.kind, f.name]).slice(0, 2), [['project', 'proj'], ['pipeline', 'Nightly UI tests']]);
  assert.deepEqual(found[0].pipelines!.map(p => [p.name, p.folder]), [['PR checks', null], ['Nightly UI tests', null], ['Deploy', 'Ops/Live']], 'most recently run first');
  assert.match(found[2].error!, /isn’t an Azure DevOps address/);
  assert.equal(found[1].url, found[0].pipelines![1].url, 'one spelling, however the link was copied');
  assert.deepEqual(await get<PipelineSource[]>('/api/pipelines'), [], 'looking adds nothing');
  assert.equal((await call('/api/pipelines/look', 'POST', { links: Array(51).fill('https://dev.azure.com/org/proj') })).status, 422);

  const { ids } = await get<{ ids: string[] }>('/api/pipelines', 'POST', { items: [{ url: found[0].pipelines![1].url, name: '  Client   portal ' }, { url: found[0].pipelines![0].url, name: '' }] });
  const [portal, other] = await get<PipelineSource[]>('/api/pipelines');
  assert.deepEqual([portal.name, portal.label, other.name], ['Client portal', 'proj: pipeline 1', 'proj: pipeline 3']);
  const again = await get<PipelineFound[]>('/api/pipelines/look', 'POST', { links: ['https://dev.azure.com/ORG/proj/_build?definitionId=1&view=runs'] });
  assert.equal(again[0].known, true, 'the same pipeline from a different link');

  const o = await settled();
  assert.equal(o.newCount, 0, 'builds from before it was added aren’t new');
  assert.equal(o.pipelines[0].builds.length, 7, 'a pipeline’s own link shows builds with no report too');
  assert.equal((await call(`/api/pipelines/${ids[0]}`, 'PUT', { name: '' })).status, 200);
  assert.equal((await get<PipelineSource[]>('/api/pipelines'))[0].name, 'proj: pipeline 1');
  assert.equal((await call('/api/pipelines/nope', 'PUT', { name: 'x' })).status, 422);
});

test('names imported runs after the pipeline, and ties them to every link they belong to', async t => {
  const { get, settled, call, db } = await start(t, ['https://dev.azure.com/org/proj/_build?definitionId=1', 'https://dev.azure.com/org/proj']);
  const { pipelines: [one, wide], newCount } = await settled();
  assert.equal(newCount, 6);
  await call(`/api/pipelines/${one.id}`, 'PUT', { name: 'Portal' });
  await call('/api/downloads', 'POST', { source: one.id, builds: [505] });
  let runs: RunSummary[] = [];
  for (let i = 0; i < 500 && !runs.length; i++) { await new Promise(r => setTimeout(r, 20)); runs = (await get<RunSummary[]>('/api/runs')).filter(r => r.links.length === 2); }
  assert.match(runs[0].name, /^Portal 2026/);
  assert.deepEqual([...runs[0].links].sort(), [one.id, wide.id].sort());
  const after = await get<PipelineOverview>('/api/pipelines/overview');
  assert.equal(after.newCount, 5);
  assert.equal(after.pipelines[0].lastRun!.id, runs[0].id);
  assert.equal(after.pipelines[0].builds.find(b => b.id === 505)!.run!.counts.failed > 0, true);
  assert.equal((await get<PipelineOverview>('/api/pipelines/seen', 'POST')).newCount, 0);
  await call(`/api/runs/${runs[0].id}`, 'DELETE');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM run_links').get() as { n: number }).n, 0);
});

test('sums up what’s failing across pipelines, and which tests are flaky', async t => {
  const { get, run, settled } = await start(t, ['https://dev.azure.com/org/proj/_build?definitionId=1', 'https://dev.azure.com/org/proj/_build?definitionId=2']);
  const [a, b] = (await settled()).pipelines.map(p => p.id);
  await run('a1', 5, { pays: 'passed', signs: 'flaky' }, a);
  await run('a2', 4, { pays: 'failed', signs: 'flaky' }, a);
  await run('a3', 3, { pays: 'failed', signs: 'passed' }, a);
  await run('b1', 40, { signs: 'flaky' }, b);
  await run('b2', 1, { pays: 'failed', sends: 'failed' }, b);
  await run('by hand', 0, { other: 'failed' }, undefined, 'Error: Something else');
  const view = await get<FailingView>('/api/dashboard/failing');
  assert.equal(view.runs.length, 2);
  const shared = view.items.find(i => i.where.length === 2)!;
  assert.deepEqual([shared.streak, shared.isNew], [2, false], 'in a2 and a3');
  assert.ok(!view.items.some(i => /Something else/.test(i.headline)), 'only pipelines, once there are some');
  assert.equal((await get<FailingView>(`/api/dashboard/failing?pipelines=${b}`)).items.every(i => i.isNew), true);
  assert.deepEqual((await get<FailingView>('/api/dashboard/failing?pipelines=gone')).runs, []);

  const flaky = await get<FlakyView>(`/api/dashboard/flaky?pipelines=${a}&days=7`);
  assert.deepEqual([flaky.runs, flaky.tests.map(x => [x.title, x.flaky, x.runs])], [3, [['signs', 2, 3]]]);
  assert.equal((await get<FlakyView>('/api/dashboard/flaky?days=90')).tests[0].flaky, 3);
});

test('keeps a dashboard layout, and refuses one it can’t show', async t => {
  const { get, call } = await start(t);
  const first = await get<{ tiles: Tile[]; saved: boolean }>('/api/dashboard');
  assert.deepEqual([first.saved, first.tiles[0].type], [false, 'pipelines']);
  const saved = await get<{ tiles: Tile[]; saved: boolean }>('/api/dashboard', 'PUT', { tiles: [{ id: 'x', type: 'flaky', width: 4, title: ' Wobbly ', pipelines: ['abc', 7, 'a b'], days: 30 }, { id: 'x', type: 'runs', width: 99 }] });
  assert.deepEqual(saved.tiles[0], { id: 'x', type: 'flaky', width: 4, title: 'Wobbly', pipelines: ['abc'], days: 30, cron: null });
  assert.notEqual(saved.tiles[1].id, 'x');
  assert.equal(saved.tiles[1].width, 3);
  assert.equal((await call('/api/dashboard', 'PUT', { tiles: [{ type: 'nonsense' }] })).status, 422);
  assert.equal((await call('/api/dashboard', 'PUT', { tiles: 'no' })).status, 422);
  assert.equal((await get<{ saved: boolean }>('/api/dashboard')).saved, true);
  assert.equal((await get<{ saved: boolean }>('/api/dashboard', 'DELETE')).saved, false);
  assert.throws(() => readTiles(Array(31).fill({ type: 'runs' })), /up to 30/);
});

test('reads names beside pasted links, and points out lines without one', () => {
  assert.deepEqual(readLines('Portal: https://dev.azure.com/o/p/_build?definitionId=1\n\n  Payments API\thttps://dev.azure.com/o/p/_build?definitionId=2\nhttps://dev.azure.com/o/a, https://dev.azure.com/o/b\nnot a link\nhttps://dev.azure.com/o/a'), {
    links: [
      { url: 'https://dev.azure.com/o/p/_build?definitionId=1', name: 'Portal' }, { url: 'https://dev.azure.com/o/p/_build?definitionId=2', name: 'Payments API' },
      { url: 'https://dev.azure.com/o/a', name: '' }, { url: 'https://dev.azure.com/o/b', name: '' },
    ],
    unread: ['not a link'],
  });
});
