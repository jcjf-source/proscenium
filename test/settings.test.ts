import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { readConfig } from '../server/env.ts';
import { editEnv, readEnv } from '../server/envfile.ts';
import { isPrivate, Settings } from '../server/settings.ts';
import type { SettingsView } from '../shared/types.ts';
import { setup } from './helpers.ts';

const example = resolve(import.meta.dirname, '../.env.example');

test('changes settings without disturbing the rest of the file', () => {
  const text = '# Mine\r\nPORT=4600 # the usual\r\nADO_LINKS="https://a.test/x/y\r\nhttps://a.test/x/z"\r\n\r\nexport OTHER=\'keep # this\'\r\nAPI_1_NAME=One\r\n# last\r\nDD_SITE=\r\n';
  const out = editEnv(text, { PORT: '4700', DD_SITE: 'datadoghq.eu', API_1_PASSWORD: 'a #b "c"', API_2_NAME: 'Two', TEST_REPO: 'C:\\new\\tests' });
  assert.equal(out, '# Mine\r\nPORT=4700 # the usual\r\nADO_LINKS="https://a.test/x/y\r\nhttps://a.test/x/z"\r\n\r\nexport OTHER=\'keep # this\'\r\nAPI_1_NAME=One\r\nAPI_1_PASSWORD=\'a #b "c"\'\r\nAPI_2_NAME=Two\r\n# last\r\nDD_SITE=datadoghq.eu\r\nTEST_REPO=C:\\new\\tests\r\n');
  assert.equal(editEnv(out, { ADO_LINKS: null, API_2_NAME: null }).includes('a.test'), false);
  assert.equal(readEnv(editEnv('A=1\nA=2\n', { A: '3' })).A, '3');
  assert.equal(editEnv('A=1\nB=2\nA=3', { A: null }), 'B=2\n');
  assert.equal(editEnv('A=1', { B: '2' }), 'A=1\nB=2\n');
});

test('writes any value so that it reads back the same', () => {
  const file = readEnvText();
  for (const value of ['', 'plain', 'with space', 'has#hash', "it's", '"quoted"', 'C:\\new\\table', '$HOME ${X} %Y%', 'a\nB=injected', '#start', 'p@ss=w"rd\'s', 'trailing\\', '£20,000 – “ok”', "\\n'x"]) {
    const back = readEnv(editEnv(file, { DD_API_KEY: value }));
    assert.equal(back.DD_API_KEY, value);
    assert.equal(back.B, undefined);
    assert.deepEqual({ ...back, DD_API_KEY: '' }, { ...readEnv(file) });
  }
  assert.throws(() => editEnv(file, { DD_API_KEY: '#"\'`' }), /every kind of quote/);
  function readEnvText() { return '# x\nPORT=4600\nDD_API_KEY=\nDD_ENV="a\nb"\n'; }
});

async function start(t: TestContext, text: string | null) {
  const { dir, store } = await setup(t);
  const path = join(dir, '.env');
  if (text !== null) await writeFile(path, text);
  const state = { applied: 0, busy: null as string | null };
  const settings = new Settings({ path, example, outside: n => n === 'DD_ENV', check: readConfig, busy: () => state.busy, apply: () => { state.applied++; return false; } });
  await settings.started();
  const app = createApp(store, readConfig({}), { settings });
  const call = (method = 'GET', body?: unknown, headers = {}, end = '') => app.request(`/api/settings${end}`, { method, headers: { host: 'localhost:4600', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const view = async () => await (await call()).json() as SettingsView;
  const save = async (changes: unknown, more = {}) => call('PUT', { version: (await view()).version, changes, ...more });
  return { dir, path, state, settings, call, view, save, read: () => readFile(path, 'utf8') };
}

test('never sends saved logins to the page', async t => {
  const s = await start(t, 'ADO_PAT=pat-value\nDD_API_KEY=dd-value\nAPI_1_NAME=Partner\nAPI_1_USERNAME=user-value\nRERUN_SET_DB_PASSWORD=db-value\nRERUN_SET_REGION=uk\nTEST_REPO=https://me:repo-value@example.test/r.git\nMY_TOKEN=other-value\nDD_SITE=\n');
  const res = await s.call();
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.text();
  assert.doesNotMatch(body, /(?:pat|dd|user|db|repo|other)-value/);
  const v = JSON.parse(body) as SettingsView;
  assert.deepEqual(v.values, { ADO_PAT: null, DD_API_KEY: null, API_1_NAME: 'Partner', API_1_USERNAME: null, RERUN_SET_DB_PASSWORD: null, RERUN_SET_REGION: 'uk', TEST_REPO: null });
  assert.deepEqual([v.others, v.outside], [['MY_TOKEN'], ['DD_ENV']]);
  assert.equal(isPrivate('RERUN_1_SET_USER_TYPE', 'adviser'), false);
  assert.equal(isPrivate('RERUN_1_SET_DB', 'Server=db;User Id=x;Password=y'), true);
});

test('saves, uses the settings straight away, and refuses what it shouldn’t do', async t => {
  const s = await start(t, 'DD_SITE=datadoghq.com\nKEEP=1\n');
  const saved = await (await s.save({ DD_SITE: 'datadoghq.eu', DD_API_KEY: 'secret-key' })).json() as SettingsView;
  assert.deepEqual([saved.values.DD_SITE, saved.values.DD_API_KEY, saved.changed, s.state.applied], ['datadoghq.eu', null, false, 1]);
  assert.equal(await s.read(), 'DD_SITE=datadoghq.eu\nDD_API_KEY=secret-key\nKEEP=1\n');
  assert.deepEqual((await readdir(s.dir)).filter(f => f.endsWith('.tmp')), []);

  const refused = async (res: Response | Promise<Response>, status: number, message: RegExp) => { const r = await res; assert.equal(r.status, status); assert.match((await r.json() as { error: string }).error, message); };
  const before = await s.read();
  await refused(s.save({ NODE_OPTIONS: '--require x' }), 422, /can’t be changed here/);
  await refused(s.save({ PORT: 'abc' }), 422, /PORT in \.env must be a positive number/);
  await refused(s.save({ PORT: '70000' }), 422, /up to 65535/);
  await refused(s.save({ DD_ENV: 4 }), 422, /isn’t something/);
  await refused(s.call('PUT', { version: 'old', changes: { DD_ENV: 'x' } }), 422, /changed somewhere else/);
  for (const headers of [{ origin: 'http://localhost:3000' }, { origin: 'https://evil.test' }, { 'sec-fetch-site': 'same-site' }]) await refused(s.call('GET', undefined, headers), 403, /refused/);
  assert.equal(await s.read(), before);

  await writeFile(s.path, 'DD_SITE=datadoghq.com\n');
  assert.equal((await s.view()).changed, true, 'notices a change made elsewhere');
  await s.call('POST', undefined, { origin: 'http://localhost:4600' }, '/use');
  assert.deepEqual([(await s.view()).changed, s.state.applied], [false, 2]);
});

test('asks before a saved login would go somewhere new', async t => {
  const s = await start(t, 'ADO_LINKS=https://dev.azure.com/o/p\nAPI_1_URL=https://api.one.test/v1\nAPI_1_PASSWORD=x\nAPI_1_USERNAME=y\nDD_SITE=datadoghq.eu\nDD_API_KEY=z\n');
  const hosts = async (changes: unknown, more = {}) => { const r = await s.save(changes, more); return r.status === 409 ? (await r.json() as { hosts: string[] }).hosts : r.status; };
  assert.deepEqual(await hosts({ ADO_LINKS: 'https://dev.azure.com/o/p\nhttps://tfs.corp.test/tfs/c/p' }), ['tfs.corp.test']);
  assert.deepEqual(await hosts({ API_1_URL: 'https://api.two.test/' }), ['api.two.test']);
  assert.deepEqual(await hosts({ DD_SITE: 'datadoghq.eu.evil.test' }), ['datadoghq.eu.evil.test']);
  assert.equal(await hosts({ API_1_URL: 'https://api.one.test/v2' }), 200, 'the same system');
  assert.equal(await hosts({ API_1_URL: 'https://api.two.test/', API_1_PASSWORD: 'new', API_1_USERNAME: 'new' }), 200, 'a new login for a new address');
  assert.equal(await hosts({ ADO_LINKS: 'https://tfs.corp.test/tfs/c/p' }, { trust: ['tfs.corp.test'] }), 200);
});

test('makes the file when there isn’t one, and waits for downloads', async t => {
  const s = await start(t, null);
  assert.deepEqual([(await s.view()).exists, (await s.view()).values], [false, {}]);
  s.state.busy = 'the download';
  const v = await (await s.save({ TEST_REPO: 'C:/work/ui tests' })).json() as SettingsView;
  assert.deepEqual([v.waiting, v.changed, s.state.applied, v.values.TEST_REPO], ['the download', false, 0, 'C:/work/ui tests']);
  assert.match(await s.read(), /# --- Datadog ---/, 'starts from the example, with its notes');
  s.state.busy = null;
  for (let i = 0; i < 40 && !s.state.applied; i++) await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([(await s.view()).waiting, s.state.applied], [null, 1]);
});
