import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/db.ts';
import type { Config } from '../server/env.ts';
import { TestRepo } from '../server/repo.ts';
import type { Download, PipelineBuild, PipelineNews, PipelineSource, RunDetail } from '../shared/types.ts';
import { fakeAdo } from './fake-ado.ts';
import { samples, setup } from './helpers.ts';

const dropped = JSON.parse(readFileSync(join(samples, 'manifest.json'), 'utf8'))[4].files[0] as string;

async function start(t: TestContext, links = ['https://dev.azure.com/org/proj'], download?: Parameters<typeof fakeAdo>[1]) {
  const s = await setup(t);
  const ado = fakeAdo(undefined, download);
  const config: Config = { port: 1, dataDir: join(s.dir, 'data'), maxUploadBytes: 50_000_000, rulesFile: null, updates: false, testRepo: null, rerun: { folder: null, environments: [], base: {} }, apis: [], ado: { links, pat: 'PAT' }, datadog: { site: null, apiKey: null, appKey: null, env: null, services: [] } };
  const app = createApp(s.store, config, { fetch: ado.fetch });
  const call = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { host: 'localhost:1', ...init.headers } });
  const get = async <T>(path: string) => await (await call(path)).json() as T;
  const queue = (source: string, ...builds: number[]) => call('/api/downloads', { method: 'POST', body: JSON.stringify({ source, builds }) });
  const until = async (test: (d: Download[]) => boolean) => {
    for (let i = 0; i < 1500; i++) { const d = await get<Download[]>('/api/downloads'); if (test(d)) return d; await new Promise(r => setTimeout(r, 20)); }
    throw new Error('Timed out');
  };
  const load = async (source: string, build: number) => { await queue(source, build); return (await until(d => d.every(x => x.state === 'done' || x.state === 'failed'))).find(d => d.build === build)!; };
  return { ...s, ado, call, get, load, queue, until };
}

test('lists builds, downloads only the report artifacts, and imports each build once', async t => {
  const { get, load, ado } = await start(t);
  const [source] = await get<PipelineSource[]>('/api/pipelines');
  const builds = await get<PipelineBuild[]>(`/api/pipelines/${source.id}/builds`);
  const pr = builds.find(b => b.id === 504)!;
  assert.equal(pr.branch, 'feature/product-page');
  assert.deepEqual(pr.artifacts.map(a => a.wanted), [false, true, true]);
  assert.equal(builds.find(b => b.id === 600)!.hasReport, false);

  const done = await load(source.id, 504);
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.deepEqual(done.files.map(f => [f.name, f.state, f.received === f.total, f.received > 0]), [['blob-report-1', 'done', true, true], ['blob-report-2', 'done', true, true]]);
  const { run } = await get<RunDetail>(`/api/runs/${done.runId}`);
  assert.deepEqual([run.name, run.branch, run.counts.failed, run.source], ['PR checks 20261231.5', 'feature/product-page', 6, 'blob']);
  assert.match(run.sourceUrl!, /buildId=504/);
  assert.ok(!ado.log.some(l => l.url.endsWith('/drop')), 'the 900 MB drop artifact should not be downloaded');

  const before = ado.log.length;
  assert.equal((await load(source.id, 504)).runId, done.runId);
  assert.equal(ado.log.length, before);
  assert.equal((await get<PipelineBuild[]>(`/api/pipelines/${source.id}/builds`)).find(b => b.id === 504)!.runId, done.runId);
});

test('says so when a build has no report', async t => {
  const { get, load } = await start(t);
  const [source] = await get<PipelineSource[]>('/api/pipelines');
  const last = await load(source.id, 600);
  assert.equal(last.state, 'failed');
  assert.match(last.error!, /drop \(858 MB\).*PROSCENIUM_MAX_UPLOAD_MB/);
});

test('never sends credentials to a host that only a pasted link names', async t => {
  const { call, ado } = await start(t, []);
  for (const links of ['https://evil.test/org/proj/_build', 'https://dev.azure.com.evil.test/org/proj', 'https://github.com/a/b']) {
    const res = await call('/api/pipelines', { method: 'POST', body: JSON.stringify({ links }) });
    assert.equal(res.status, 422, links);
  }
  assert.equal(ado.log.length, 0);
  assert.equal((await call('/api/pipelines', { method: 'POST', body: JSON.stringify({ links: 'https://dev.azure.com/a/b\nhttps://dev.azure.com/a/c/_build?definitionId=4' }) })).status, 200);
  assert.equal(((await (await call('/api/pipelines')).json()) as unknown[]).length, 2);
});

test('finds a failing test in the repo, and what changed since it last passed', async t => {
  const { dir } = await setup(t);
  const repo = join(dir, 'origin');
  await mkdir(join(repo, 'e2e', 'tests'), { recursive: true });
  const git = (args: string[], date?: string) => execFileSync('git', ['-c', 'user.name=Sam', '-c', 'user.email=sam@example.test', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } }).trim();
  const commit = async (file: string, body: string, message: string, date: string) => { await writeFile(join(repo, file), body); git(['add', '-A']); git(['commit', '-qm', message], date); return git(['rev-parse', 'HEAD']); };
  git(['init', '-q', '-b', 'main']);
  const spec = (label: string) => `import { test } from '@playwright/test';\n\ntest('pays by card', async ({ page }) => {\n  await page.click('${label}');\n});\n`;
  const first = await commit('e2e/tests/checkout.spec.ts', spec('Pay'), 'Add checkout test', '2026-01-01T00:00:00Z');
  await commit('README.md', 'hi', 'Add readme', '2026-01-02T00:00:00Z');
  const third = await commit('e2e/tests/checkout.spec.ts', spec('Pay now'), 'Rename the pay button', '2026-01-03T00:00:00Z');

  const target = { file: 'checkout.spec.ts', line: 3, title: 'pays by card' };
  const run = (id: string, day: number, sha: string | null) => ({ id, name: id, startedAt: Date.UTC(2026, 0, day, 12), branch: 'main', commit: sha });
  const auth = async () => 'unused';
  const local = new TestRepo({ kind: 'local', path: repo }, dir, auth);
  const copied = new TestRepo({ kind: 'remote', clone: repo, web: 'https://github.com/a/b', host: 'github' }, dir, auth);
  for (const r of [local, copied]) {
    const s = await r.source(target, run('new', 3, third), run('old', 1, first));
    assert.ok(s.status === 'ok');
    assert.deepEqual([s.path, s.basis, s.line, s.code.length, s.since!.total, s.since!.exact], ['e2e/tests/checkout.spec.ts', 'commit', 3, 3, 2, true]);
    assert.deepEqual(s.since!.file.map(c => c.subject), ['Rename the pay button']);
    assert.match(s.code[1], /Pay now/);
  }
  // The pipeline's commit can belong to the app's repo, so fall back to dates.
  const byDate = await copied.source(target, run('mid', 2, 'f'.repeat(40)), run('old', 1, null));
  assert.ok(byDate.status === 'ok');
  assert.deepEqual([byDate.basis, byDate.since!.file.length, byDate.since!.total, byDate.since!.exact], ['date', 0, 1, false]);
  assert.match(byDate.url!, /^https:\/\/github\.com\/a\/b\/blob\/[0-9a-f]{40}\/e2e\/tests\/checkout\.spec\.ts#L3$/);
  assert.equal((await copied.source({ ...target, file: 'nope.spec.ts' }, run('new', 3, third), null)).status, 'missing');
});

test('opens a database made by the first version', async t => {
  const { dir } = await setup(t);
  const data = join(dir, 'old');
  await mkdir(data);
  const old = new DatabaseSync(join(data, 'proscenium.db'));
  old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, name TEXT NOT NULL, imported_at INTEGER NOT NULL, started_at INTEGER NOT NULL, duration_ms REAL NOT NULL,
    source TEXT NOT NULL, files TEXT NOT NULL, branch TEXT, commit_sha TEXT, pw_version TEXT, is_sample INTEGER NOT NULL DEFAULT 0, warnings TEXT NOT NULL, global_errors TEXT NOT NULL);
    INSERT INTO runs VALUES ('r1', 'Old run', 1, 1, 1, 'blob', '[]', NULL, NULL, NULL, 0, '[]', '[]');`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(data);
    const { name, external_id } = db.prepare('SELECT name, external_id FROM runs').get()!;
    db.close();
    assert.deepEqual([name, external_id], ['Old run', null]);
  }
});

test('counts new builds without downloading them, until they’re seen or imported', async t => {
  const { get, load, call, ado } = await start(t, ['https://dev.azure.com/org/proj', 'https://dev.azure.com/org/proj/_build?definitionId=1']);
  const news = () => get<PipelineNews>('/api/pipelines/news');
  const first = await news();
  assert.deepEqual([first.count, first.problem], [6, null], 'both links list the same six builds');
  assert.ok(!ado.log.some(l => l.url.includes('/_download/')));
  const requests = ado.log.length;
  await news();
  assert.equal(ado.log.length, requests, 'a second look within minutes shouldn’t ask again');

  const sources = await get<PipelineSource[]>('/api/pipelines');
  await load(sources[0].id, 504);
  assert.equal((await news()).count, 5);
  const byTime = (await get<PipelineBuild[]>(`/api/pipelines/${sources[0].id}/builds`)).filter(b => b.hasReport).sort((a, b) => b.finishedAt! - a.finishedAt!);
  assert.ok(byTime.every(b => !b.isNew), 'nothing is marked on a first visit');
  const seen = (until: unknown) => Promise.all(sources.map(s => call(`/api/pipelines/${s.id}/seen`, { method: 'POST', body: JSON.stringify({ until }) })));
  await seen(byTime[1].finishedAt);
  assert.deepEqual(await news(), { count: 1, latest: byTime[0].finishedAt, problem: null });
  assert.deepEqual((await get<PipelineBuild[]>(`/api/pipelines/${sources[0].id}/builds`)).filter(b => b.isNew).map(b => b.id), [byTime[0].id]);
  await seen(byTime[0].finishedAt);
  assert.equal((await news()).count, 0);
  assert.equal((await seen('soon'))[0].status, 400);
});

test('says when it couldn’t check, rather than reporting nothing new', async t => {
  const s = await setup(t);
  const config: Config = { port: 1, dataDir: join(s.dir, 'data'), maxUploadBytes: 1, rulesFile: null, updates: false, testRepo: null, rerun: { folder: null, environments: [], base: {} }, apis: [], ado: { links: ['org/proj'], pat: null }, datadog: { site: null, apiKey: null, appKey: null, env: null, services: [] } };
  const app = createApp(s.store, config, { fetch: fakeAdo().fetch, az: async () => ({ ok: false, missing: false, out: '' }) });
  const news = await (await app.request('/api/pipelines/news', { headers: { host: 'localhost:1' } })).json() as PipelineNews;
  assert.equal(news.count, 0);
  assert.match(news.problem!, /az login/);
});

test('starts again when a download drops, and says so if it keeps dropping', async t => {
  let drops = 0;
  const broken = () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1000)); c.error(new TypeError('terminated')); } }));
  const { get, load } = await start(t, undefined, file => (file === dropped && drops++ < 1 ? broken() : undefined));
  const [source] = await get<PipelineSource[]>('/api/pipelines');
  const done = await load(source.id, 504);
  assert.equal(done.state, 'done', done.error ?? '');
  assert.equal(drops, 2);
  const always = await start(t, undefined, () => broken());
  const failed = await always.load(source.id, 504);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /didn’t download after 3 tries: terminated\. Check your connection/);
});

test('cancels a download and moves on to the next', async t => {
  let stopped = false;
  const { get, queue, until, call, dir } = await start(t, undefined, (file, signal) => {
    if (file !== dropped) return undefined;
    signal?.addEventListener('abort', () => { stopped = true; });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(5000)); signal?.addEventListener('abort', () => { try { c.error(signal.reason); } catch { /* closed */ } }); } }), { headers: { 'content-length': '20000' } });
  });
  const [source] = await get<PipelineSource[]>('/api/pipelines');
  assert.equal((await queue(source.id, -1)).status, 400);
  await queue(source.id, 504, 505);
  await queue(source.id, 504);
  const [first, second, ...more] = await until(d => d[0].files.some(f => f.received === 5000));
  assert.equal(more.length, 0, 'asking twice shouldn’t queue twice');
  assert.deepEqual([first.state, second.state], ['downloading', 'waiting']);
  assert.ok(first.files.some(f => f.total === 20000 && f.exact));
  await call(`/api/downloads/${first.id}`, { method: 'DELETE' });
  const [next] = await until(d => d.length === 1 && d[0].state === 'done');
  assert.equal(next.build, 505);
  assert.ok(stopped);
  let left = ['?'];
  for (let i = 0; i < 100 && left.length; i++) { left = await readdir(join(dir, 'data', 'staging')); await new Promise(r => setTimeout(r, 20)); }
  assert.deepEqual(left, [], 'part downloads should be cleaned up');
});
