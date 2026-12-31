import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { readTiles } from '../server/dashboard.ts';
import type { Config } from '../server/env.ts';
import type { FailingView, FlakyView, FoundTest, PipelineFound, PipelineOverview, PipelineSource, RunDetail, RunSummary, TestDetail, Tile } from '../shared/types.ts';
import { meetsMark, passRate, rateText } from '../shared/pass.ts';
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
  assert.equal((await get<FailingView>(`/api/dashboard/failing?pipelines=${b}`)).items.some(i => i.isNew), false, 'b1 had the same error, in a test that passed on a retry');
  assert.deepEqual((await get<FailingView>('/api/dashboard/failing?pipelines=gone')).runs, []);

  const flaky = await get<FlakyView>(`/api/dashboard/flaky?pipelines=${a}&days=7`);
  assert.deepEqual([flaky.runs, flaky.tests.map(x => [x.title, x.flaky, x.runs])], [3, [['signs', 2, 3]]]);
  assert.equal((await get<FlakyView>('/api/dashboard/flaky?days=90')).tests[0].flaky, 3);
});

test('decides what’s new from the same pipeline only, and the same way everywhere', async t => {
  const { get, run, settled } = await start(t, ['https://dev.azure.com/org/proj/_build?definitionId=1', 'https://dev.azure.com/org/proj/_build?definitionId=2']);
  const [a, b] = (await settled()).pipelines.map(p => p.id);
  const both = async (id: string, link: string) => {
    const [cause] = (await get<RunDetail>(`/api/runs/${id}`)).causes, [item] = (await get<FailingView>(`/api/dashboard/failing?pipelines=${link}`)).items;
    assert.equal(cause.isNew, item.isNew, 'both pages agree');
    assert.equal(cause.history.length > 1, item.compared);
    return cause;
  };
  await run('a1', 9, { pays: 'passed' }, a);
  await run('b1', 8, { pays: 'failed' }, b);
  const a2 = await run('a2', 7, { pays: 'failed' }, a), first = await both(a2, a);
  assert.deepEqual([first.isNew, first.history.map(h => h.runName)], [true, ['a1', 'a2']], 'failing in another pipeline doesn’t make it old');
  assert.deepEqual((await get<TestDetail>(`/api/tests/${first.testIds[0]}`)).history.map(h => h.runName), ['a1', 'a2']);
  await run('a3', 6, { pays: 'passed' }, a);
  assert.equal((await both(await run('a4', 5, { pays: 'failed' }, a), a)).isNew, false, 'it came back, so it isn’t new');
  await run('b2', 4, { pays: 'passed' }, b);
  const alone = await start(t), [x] = (await alone.settled()).pipelines;
  assert.equal(x, undefined);
  const only = (await alone.get<RunDetail>(`/api/runs/${await alone.run('one', 1, { pays: 'failed' })}`)).causes[0];
  assert.deepEqual([only.isNew, only.history.length], [false, 1], 'with nothing earlier, there’s no telling');
});

test('a flaky test that starts failing isn’t new, and a whole-project link doesn’t mix its pipelines', async t => {
  const { get, run, settled, db, call } = await start(t, ['https://dev.azure.com/org/proj']);
  const [wide] = (await settled()).pipelines.map(p => p.id), set = db.prepare('UPDATE runs SET pipeline = ? WHERE id = ?');
  set.run('one', await run('one 1', 5, { pays: 'flaky' }, wide));
  set.run('two', await run('two 1', 4, { pays: 'passed' }, wide));
  const one = await run('one 2', 3, { pays: 'failed' }, wide), two = await run('two 2', 2, { pays: 'failed' }, wide);
  set.run('one', one); set.run('two', two);
  const cause = async (id: string) => (await get<RunDetail>(`/api/runs/${id}`)).causes[0];
  assert.deepEqual([(await cause(one)).isNew, (await cause(one)).history.map(h => h.runName)], [false, ['one 1', 'one 2']]);
  assert.deepEqual([(await cause(two)).isNew, (await cause(two)).history.map(h => h.runName)], [true, ['two 1', 'two 2']]);

  // Real imports record their pipeline, and older ones are filled in at the next check.
  await call('/api/downloads', 'POST', { source: wide, builds: [505] });
  const kept = () => db.prepare('SELECT pipeline FROM runs WHERE external_id IS NOT NULL').get() as { pipeline: string | null } | undefined;
  for (let i = 0; i < 500 && !kept(); i++) await new Promise(r => setTimeout(r, 20));
  assert.match(kept()!.pipeline!, /org\/proj\/pipeline 1$/);
  await settled();
  db.exec('UPDATE runs SET pipeline = NULL WHERE external_id IS NOT NULL');
  await call('/api/pipelines/overview', 'POST');
  for (let i = 0; i < 200 && !kept()!.pipeline; i++) await new Promise(r => setTimeout(r, 20));
  assert.match(kept()!.pipeline!, /pipeline 1$/);
});

test('keeps a dashboard layout, and refuses one it can’t show', async t => {
  const { get, call } = await start(t);
  const first = await get<{ tiles: Tile[]; saved: boolean; older: boolean }>('/api/dashboard');
  assert.deepEqual([first.saved, first.older, first.tiles.slice(0, 3).map(x => x.type)], [false, false, ['overall', 'health', 'rates']], 'pass rates and cron jobs come first');
  const saved = await get<{ tiles: Tile[]; saved: boolean }>('/api/dashboard', 'PUT', { tiles: [{ id: 'x', type: 'flaky', width: 4, title: ' Wobbly ', pipelines: ['abc', 7, 'a b'], days: 30 }, { id: 'x', type: 'runs', width: 99 }] });
  assert.deepEqual(saved.tiles[0], { id: 'x', type: 'flaky', width: 4, title: 'Wobbly', pipelines: ['abc'], days: 30, cron: null, below: false, order: 'lowest', builds: 10, range: '24h', problems: false });
  assert.notEqual(saved.tiles[1].id, 'x');
  assert.equal(saved.tiles[1].width, 3);
  assert.equal((await get<{ older: boolean }>('/api/dashboard')).older, false, 'saved with this version');
  const [chosen, odd] = (await get<{ tiles: Tile[] }>('/api/dashboard', 'PUT', { tiles: [{ type: 'rates', below: true, order: 'name', builds: 20, range: '7d', problems: true }, { type: 'rates', below: 'yes', order: 'x', builds: 7, range: '1y' }] })).tiles;
  assert.deepEqual([chosen.below, chosen.order, chosen.builds, chosen.range, chosen.problems], [true, 'name', 20, '7d', true]);
  assert.deepEqual([odd.below, odd.order, odd.builds, odd.range, odd.problems], [false, 'lowest', 10, '24h', false]);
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

test('a pass mark decides what counts as failing, for every pipeline or just one', async t => {
  const c = (passed: number, failed: number, flaky = 0, skipped = 0) => ({ passed, failed, flaky, skipped });
  assert.equal(passRate(c(90, 5, 5, 40)), 95, 'retries that worked count, skipped tests don’t');
  assert.equal(passRate(c(0, 0, 0, 3)), null);
  assert.deepEqual([meetsMark(c(95, 5), 95), meetsMark(c(949, 51), 95), meetsMark(c(9999, 1), 100), meetsMark(c(1, 0, 1), 100), meetsMark(c(0, 0), 100)], [true, false, false, true, true]);
  assert.deepEqual([rateText(passRate(c(9499, 501))!), rateText(passRate(c(9999, 1))!), rateText(100), rateText(passRate(c(29, 71))!)], ['94.9%', '99.9%', '100%', '29%'], 'never rounds up to the mark');

  const { get, call, settled } = await start(t, ['https://dev.azure.com/org/proj/_build?definitionId=1', 'https://dev.azure.com/org/proj']);
  const first = await settled();
  const [one, two] = first.pipelines;
  assert.deepEqual([first.passMark, one.passMark, one.ownMark], [100, 100, false], 'any failure counts until someone changes it');
  const put = (body: unknown) => call('/api/pipelines/pass-mark', 'PUT', body);
  assert.equal((await put({ percent: 95 })).status, 200);
  assert.equal((await put({ percent: 80.5, pipeline: one.id })).status, 200);
  let o = await get<PipelineOverview>('/api/pipelines/overview');
  assert.deepEqual([o.passMark, ...o.pipelines.map(p => [p.passMark, p.ownMark])], [95, [80.5, true], [95, false]]);
  for (const bad of [{ percent: 0 }, { percent: 101 }, { percent: '90' }, { percent: null }, { percent: 90, pipeline: 'nope' }]) assert.equal((await put(bad)).status, 422, JSON.stringify(bad));
  await put({ percent: null, pipeline: one.id });
  o = await get<PipelineOverview>('/api/pipelines/overview');
  assert.deepEqual([o.pipelines[0].passMark, o.pipelines[0].ownMark, two.id === o.pipelines[1].id], [95, false, true]);
});

test('reads test totals from Azure DevOps, without importing anything', async t => {
  const { settled, ado } = await start(t, ['https://dev.azure.com/org/proj/_build?definitionId=1']);
  const { pipelines: [p] } = await settled();
  const of = (id: number) => p.builds.find(b => b.id === id)!;
  assert.deepEqual(of(505).tests, { passed: 95, failed: 3, flaky: 0, skipped: 2 }, 'counts failures that were already looked into');
  assert.deepEqual(of(504).tests, { passed: 14, failed: 6, flaky: 0, skipped: 0 }, 'adds up several test runs');
  assert.equal(of(502).tests, null, 'nothing published');
  const looked = ado.log.filter(l => l.url.includes('test/runs')).length;
  assert.equal(looked, p.builds.filter(b => ['failed', 'partiallySucceeded', 'succeeded'].includes(b.result!)).length, 'passing builds count towards the pass rate too');
  assert.ok(!ado.log.some(l => l.url.includes('_download')));
});

test('finds tests by title or file, with their newest result', async t => {
  const { get, run } = await start(t);
  await run('old', 3, { 'pays 100% in': 'passed', signs: 'passed' });
  await run('new', 1, { 'pays 100% in': 'failed', signs: 'passed' });
  const find = async (q: string) => (await get<FoundTest[]>(`/api/search?q=${encodeURIComponent(q)}`)).map(x => [x.title, x.outcome, x.run]);
  assert.deepEqual(await find('PAYS'), [['pays 100% in', 'failed', 'new']]);
  assert.deepEqual(await find('0% i'), [['pays 100% in', 'failed', 'new']], 'a percent sign is only a percent sign');
  assert.deepEqual((await find('a.spec')).map(x => x[0]), ['pays 100% in', 'signs'], 'failures first');
  assert.deepEqual([await find('_'), await find('  ')], [[], []]);
});
