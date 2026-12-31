import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openDatabase } from './db.ts';
import { Connections } from './connections.ts';
import { envFile, home, isOutside, loadConfig, readConfig, root, type Config } from './env.ts';
import { Reruns } from './reruns.ts';
import { Store } from './ingest.ts';
import { Settings } from './settings.ts';
import { Updater } from './updates.ts';
import type { PipelineNews } from '../shared/types.ts';

const config = loadConfig();
await rm(join(config.dataDir, 'staging'), { recursive: true, force: true });
const store = new Store(openDatabase(config.dataDir), config.dataDir);
// The launcher keeps a channel open to this process, and swaps versions when asked.
const launched = !!process.send && process.env.PROSCENIUM_LAUNCHED === '1';
if (launched) process.on('disconnect', () => process.exit());
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
/** Everything that depends on the settings, so that it can be replaced when they change. */
function build(config: Config) {
  const updater = new Updater({
    current: version, home: launched ? home : null, enabled: config.updates, failed: process.env.PROSCENIUM_FAILED_UPDATE,
    restart: next => process.send!({ type: 'switch', version: next }, () => { store.db.close(); process.exit(0); }),
  });
  const reruns = new Reruns(store, config.rerun), connections = new Connections(config, store);
  return { updater, reruns, connections, app: createApp(store, config, { updater, reruns, connections, settings }) };
}
const settings = new Settings({
  path: envFile, example: join(root, '.env.example'), outside: isOutside, check: readConfig,
  busy: () => (current.updater.status().state !== 'idle' ? 'the update' : current.connections.busy ? 'the download' : current.reruns.busy ? 'the rerun' : null),
  apply: () => {
    const next = loadConfig();
    // The address and the database are in use, so those two wait.
    const moved = next.port !== config.port || next.dataDir !== config.dataDir;
    const old = current;
    current = build({ ...next, port: config.port, dataDir: config.dataDir });
    old.reruns.close();
    return moved;
  },
});
let current = build(config);
await settings.started();
process.on('exit', () => current.reruns.close());
const server = serve({ fetch: (request, env) => current.app.fetch(request, env), port: config.port, hostname: '127.0.0.1' }, () => {
  console.log(`Proscenium is running at http://localhost:${config.port}`);
  if (launched) process.send!({ type: 'ready' });
  // Look for new builds straight away, so the answer is ready when the page opens.
  void (async () => {
    const news = await (await current.app.request('/api/pipelines/news', { headers: { host: 'localhost' } })).json() as PipelineNews;
    if (news.count) console.log(`${news.count} new ${news.count === 1 ? 'build' : 'builds'} with test reports. See the Pipelines page.`);
    if (news.problem) console.log(`Couldn’t check every pipeline link for new builds. ${news.problem}`);
  })().catch(console.error);
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is in use. Set a different PORT in .env.` : e);
  process.exit(1);
});
