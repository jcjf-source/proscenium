import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { Connections, type Deps } from '../server/connections.ts';
import { runDoctor } from '../server/doctor.ts';
import type { Config } from '../server/env.ts';
import { Rules } from '../server/rules.ts';
import { jsonReport, samples, setup } from './helpers.ts';

const base = (dataDir: string): Config => ({ port: 1, dataDir, maxUploadBytes: 5_000_000, rulesFile: null, updates: false, testRepo: null, rerun: { folder: null, environments: [], base: {} }, apis: [], ado: { links: [], pat: null }, datadog: { site: null, apiKey: null, appKey: null, env: null, services: [] } });
async function start(t: TestContext, change: Partial<Config> = {}) {
  const s = await setup(t);
  const app = createApp(s.store, { ...base(join(s.dir, 'data')), ...change });
  return { ...s, call: (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { host: 'localhost:1', ...init.headers } }) };
}

test('imports an uploaded report through the API', async t => {
  const { call } = await start(t);
  const { id } = await (await call('/api/imports', { method: 'POST' })).json() as { id: string };
  const files = (JSON.parse(await readFile(join(samples, 'manifest.json'), 'utf8')) as { files: string[] }[])[4].files;
  for (const f of files) assert.equal((await call(`/api/imports/${id}/files?name=${f}`, { method: 'PUT', body: await readFile(join(samples, f)) })).status, 200);
  const res = await call(`/api/imports/${id}/commit`, { method: 'POST', body: JSON.stringify({ name: 'Mine' }) });
  const { runs } = await res.json() as { runs: { id: string; name: string }[] };
  assert.equal(runs[0].name, 'Mine');
  const detail = await (await call(`/api/runs/${runs[0].id}`)).json() as { causes: { testIds: number[] }[] };
  const one = await (await call(`/api/tests/${detail.causes[0].testIds[0]}`)).json() as { attempts: { attachments: { id: number; name: string }[] }[] };
  const trace = one.attempts[0].attachments.find(a => a.name === 'trace')!;
  const got = await call(`/attachments/${trace.id}/trace.zip`);
  assert.equal(got.headers.get('content-type'), 'application/zip');
  assert.match(got.headers.get('content-security-policy')!, /sandbox/);
  assert.equal(Buffer.from(await got.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});

test('sample runs load in date order', async t => {
  const { call } = await start(t);
  assert.equal((await call('/api/samples', { method: 'POST' })).status, 200);
  const runs = await (await call('/api/runs')).json() as { name: string }[];
  assert.deepEqual(runs.map(r => r.name).reverse(), ['Nightly 1041', 'Nightly 1042', 'Nightly 1043', 'Nightly 1044', 'PR 318: product page', 'Nightly 1045']);
});

test('refuses other hosts, other origins, path traversal and oversized files', async t => {
  const { call } = await start(t, { maxUploadBytes: 10 });
  assert.equal((await call('/api/runs', { headers: { host: 'evil.test' } })).status, 403);
  assert.equal((await call('/api/imports', { method: 'POST', headers: { origin: 'https://evil.test' } })).status, 403);
  const outside = await call('/trace-viewer/..%2f..%2f..%2fpackage.json');
  assert.equal(outside.status, 404);
  const { id } = await (await call('/api/imports', { method: 'POST' })).json() as { id: string };
  const big = await call(`/api/imports/${id}/files?name=big.json`, { method: 'PUT', body: JSON.stringify(jsonReport()) });
  assert.equal(big.status, 422);
  assert.match((await big.json() as { error: string }).error, /over the 0 MB limit/);
});

test('doctor explains each setup problem without leaking keys', async t => {
  const { store } = await setup(t);
  const cfg = { ...base(process.cwd()), ado: { links: ['https://dev.azure.com/x/P', 'nonsense'], pat: null }, datadog: { site: 'datadoghq.eu', apiKey: 'KEY1', appKey: 'KEY2', env: 'staging', services: ['a', 'b'] } };
  const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const sent: string[] = [];
  const run = (deps: Deps) => runDoctor(cfg, new Connections(cfg, store, deps), new Rules(null), deps);
  const good = await run({
    az: async () => ({ ok: true, missing: false, out: 'TOKEN' }),
    fetch: (async (url: string, init?: RequestInit) => { sent.push(String(init?.body ?? '')); return String(url).includes('spans') ? reply(200, { data: [{}] }) : reply(200, { series: [{}] }); }) as typeof fetch,
  });
  assert.deepEqual(good.filter(c => c.status === 'fail').map(c => c.label), ['Link']);
  assert.ok(good.some(c => c.label === 'P' && c.status === 'ok') && good.some(c => c.id === 'dd-cron' && c.status === 'ok'), JSON.stringify(good));
  assert.ok(sent.some(b => b.includes('service:(\\"a\\" OR \\"b\\") env:staging')));
  const bad = await run({ az: async () => ({ ok: false, missing: true, out: '' }), fetch: (async (url: string) => (/spans|v1.query/.test(String(url)) ? reply(403) : reply(200))) as typeof fetch });
  assert.match(bad.find(c => c.id === 'ado-auth')!.detail, /isn’t installed/);
  assert.match(bad.find(c => c.id === 'dd-traces')!.fix!, /apm_read/);
  assert.match(bad.find(c => c.id === 'dd-cron')!.fix!, /timeseries_query/);
  assert.doesNotMatch(JSON.stringify([...good, ...bad]), /KEY1|KEY2|TOKEN/);
});
