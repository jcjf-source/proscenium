import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/app.ts';
import { isNewer, Updater } from '../server/updates.ts';
import type { UpdateStatus } from '../shared/types.ts';
import { makeZip, setup } from './helpers.ts';

const releases = 'https://github.com/jcjf-source/proscenium/releases';

/** Answers like GitHub, offering one release. */
function fakeGitHub(zip: Buffer, change: { tag?: string; digest?: string | null; url?: string; size?: number } = {}) {
  const tag = change.tag ?? 'v1.10.0';
  const log: string[] = [];
  const get = async (input: string | URL | Request) => {
    log.push(String(input));
    if (String(input).startsWith('https://api.github.com/')) return Response.json({ tag_name: tag, body: '- Something better', html_url: `${releases}/tag/${tag}`, assets: [
      { name: `proscenium-${tag.slice(1)}.zip`, size: change.size ?? zip.length, browser_download_url: change.url ?? `${releases}/download/${tag}/proscenium-${tag.slice(1)}.zip`, digest: change.digest === undefined ? `sha256:${createHash('sha256').update(zip).digest('hex')}` : change.digest },
    ] });
    return new Response(new Uint8Array(zip));
  };
  return { fetch: get as typeof fetch, log };
}
const release = async (dir: string, version = '1.10.0', inside = version) => readFile(await makeZip(join(dir, 'release.zip'), {
  'Proscenium/start.cmd': 'no', [`Proscenium/versions/${version}/package.json`]: JSON.stringify({ version: inside }), [`Proscenium/versions/${version}/server/index.ts`]: '// new', [`Proscenium/versions/${version}/node_modules/a/b.js`]: 'x',
}));
const settled = async (u: Updater) => { for (let i = 0; i < 500; i++) { const s = u.status(); if (s.state === 'idle' || s.state === 'restarting') return s; await new Promise(r => setTimeout(r, 10)); } throw new Error('Timed out'); };

test('compares versions by number', () => {
  assert.ok(isNewer('1.10.0', '1.9.3') && isNewer('2.0.0', '1.99.99') && isNewer('1.0.1', '1.0.0'));
  assert.ok(!isNewer('1.0.0', '1.0.0') && !isNewer('1.0.0', '1.0.1') && !isNewer('latest', '1.0.0'));
});

test('downloads, checks and unpacks a release, leaving settings alone', async t => {
  const { dir } = await setup(t);
  await mkdir(join(dir, 'versions', '1.9.0'), { recursive: true });
  await writeFile(join(dir, '.env'), 'PORT=1');
  const github = fakeGitHub(await release(dir));
  const started: string[] = [];
  const u = new Updater({ current: '1.9.0', home: dir, enabled: true, fetch: github.fetch, restart: v => started.push(v) });
  const found = await u.check();
  assert.deepEqual([found.latest?.version, found.latest?.notes, found.state], ['1.10.0', '- Something better', 'idle']);
  assert.equal(github.log.length, 1, 'finding an update shouldn’t download it');
  await u.check();
  assert.equal(github.log.length, 1, 'it shouldn’t ask again for hours');
  u.install();
  assert.throws(() => u.install(), /already under way/);
  assert.equal((await settled(u)).state, 'restarting');
  assert.deepEqual((await readdir(join(dir, 'versions'))).sort(), ['1.10.0', '1.9.0']);
  assert.equal(await readFile(join(dir, 'versions', '1.10.0', 'node_modules', 'a', 'b.js'), 'utf8'), 'x');
  assert.equal(await readFile(join(dir, '.env'), 'utf8'), 'PORT=1');
  await new Promise(r => setTimeout(r, 1600));
  assert.deepEqual(started, ['1.10.0']);
});

test('refuses downloads that aren’t what the release says', async t => {
  const { dir } = await setup(t);
  await mkdir(join(dir, 'versions'));
  const good = await release(dir);
  const attempt = async (zip: Buffer, change?: Parameters<typeof fakeGitHub>[1]) => {
    const u = new Updater({ current: '1.9.0', home: dir, enabled: true, fetch: fakeGitHub(zip, change).fetch, restart: () => assert.fail('shouldn’t restart') });
    await u.check();
    u.install();
    const s = await settled(u);
    assert.deepEqual([s.state, await readdir(join(dir, 'versions'))], ['idle', []]);
    return s.error!;
  };
  assert.match(await attempt(good, { digest: `sha256:${'0'.repeat(64)}` }), /doesn’t match the release/);
  assert.match(await attempt(good, { size: 10 }), /doesn’t match the release/);
  assert.match(await attempt(await release(dir, '1.10.0', '1.4.0')), /isn’t packaged properly/);
  await assert.rejects(attempt(good, { digest: null }), /no download that can be checked/);
  await assert.rejects(attempt(good, { url: 'https://evil.test/proscenium-1.10.0.zip' }), /no download that can be checked/);
  await assert.rejects(attempt(good, { tag: 'v1.9.0' }), /no newer version/);
});

test('copies that can’t update say so, and can be told not to look', async t => {
  const { dir, store } = await setup(t);
  const github = fakeGitHub(await release(dir));
  const source = new Updater({ current: '1.9.0', home: null, enabled: true, fetch: github.fetch });
  const app = createApp(store, { port: 1, dataDir: dir, maxUploadBytes: 1, rulesFile: null, updates: true, testRepo: null, rerun: { folder: null, environments: [], base: {} }, apis: [], ado: { links: [], pat: null }, datadog: { site: null, apiKey: null, appKey: null, env: null, services: [] } }, { updater: source });
  const call = (path: string, method = 'GET') => app.request(path, { method, headers: { host: 'localhost:1' } });
  const s = await (await call('/api/updates')).json() as UpdateStatus;
  assert.deepEqual([s.canInstall, s.latest?.version], [false, '1.10.0']);
  const refused = await call('/api/updates/install', 'POST');
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /source code/);
  store.importing++;
  assert.match(await (await call('/api/updates/install', 'POST')).text(), /still being imported/);
  const before = github.log.length;
  assert.equal((await new Updater({ current: '1.9.0', home: null, enabled: false, fetch: github.fetch }).check(true)).latest, null);
  assert.equal(github.log.length, before);
  const offline = new Updater({ current: '1.9.0', home: dir, enabled: true, fetch: (async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); }) as typeof fetch });
  assert.match((await offline.check()).problem!, /Couldn’t reach GitHub/);
});

test('the launcher switches versions, tidies up, and goes back if the new one won’t start', async t => {
  const { dir } = await setup(t);
  const home = join(dir, 'home');
  // Each stand-in version logs that it ran, then does what its line says.
  const make = async (version: string, then: string) => {
    const at = join(home, 'versions', version);
    await mkdir(join(at, 'server'), { recursive: true });
    await cp(join(import.meta.dirname, '..', 'scripts', 'launcher.mjs'), join(at, 'launcher.mjs'));
    await writeFile(join(at, '.env.example'), version);
    await writeFile(join(at, 'server', 'index.ts'), `console.log('ran ${version}', process.env.PROSCENIUM_FAILED_UPDATE ?? '', process.env.PROSCENIUM_HOME === process.cwd());
      const ready = () => process.send!({ type: 'ready' });
      const to = (version: string) => process.send!({ type: 'switch', version }, () => process.exit(0));
      ${then}`);
  };
  const launch = () => new Promise<{ code: number | null; ran: string[] }>(done => {
    const child = spawn(process.execPath, [join(home, 'launcher.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', code => done({ code, ran: out.trim().split('\n').map(l => l.trim()) }));
  });
  await cp(join(import.meta.dirname, '..', 'scripts', 'launcher.mjs'), join(home, 'launcher.mjs'), { recursive: true });
  await make('0.9.0', 'ready();');
  await make('1.0.0', "ready(); setTimeout(() => to('1.1.0'), 50);");
  await make('1.1.0', "ready(); setTimeout(() => process.exit(3), 300);");
  // 1.1.0 has only been downloaded, so 1.0.0 has to be what starts.
  await writeFile(join(home, 'versions', 'failed.json'), '["1.1.0"]');
  assert.deepEqual(await launch(), { code: 3, ran: ['ran 1.0.0  true', 'ran 1.1.0  true'] });
  assert.deepEqual((await readdir(join(home, 'versions'))).sort(), ['1.0.0', '1.1.0', 'failed.json'], 'only the version before should be kept');
  assert.equal(await readFile(join(home, '.env.example'), 'utf8'), '1.1.0');

  // Now an update that can't start.
  await make('1.1.0', "ready(); if (process.env.PROSCENIUM_FAILED_UPDATE) setTimeout(() => process.exit(4), 50); else setTimeout(() => to('1.2.0'), 50);");
  await make('1.2.0', "throw new Error('broken');");
  await writeFile(join(home, 'versions', 'failed.json'), '["1.2.0"]');
  assert.deepEqual(await launch(), { code: 4, ran: ['ran 1.1.0  true', 'ran 1.2.0  true', 'ran 1.1.0 1.2.0 true'] });
  assert.equal(await readFile(join(home, 'versions', 'failed.json'), 'utf8'), '["1.2.0"]', 'the next start should skip it');
});
