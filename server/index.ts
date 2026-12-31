import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openDatabase } from './db.ts';
import { config, home, root } from './env.ts';
import { Reruns } from './reruns.ts';
import { Store } from './ingest.ts';
import { Updater } from './updates.ts';
import type { PipelineNews } from '../shared/types.ts';

await rm(join(config.dataDir, 'staging'), { recursive: true, force: true });
const store = new Store(openDatabase(config.dataDir), config.dataDir);
// The launcher keeps a channel open to this process, and swaps versions when asked.
const launched = !!process.send && process.env.PROSCENIUM_LAUNCHED === '1';
if (launched) process.on('disconnect', () => process.exit());
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
const updater = new Updater({
  current: version, home: launched ? home : null, enabled: config.updates, failed: process.env.PROSCENIUM_FAILED_UPDATE,
  restart: next => process.send!({ type: 'switch', version: next }, () => { store.db.close(); process.exit(0); }),
});
const reruns = new Reruns(store, config.rerun);
process.on('exit', () => reruns.close());
const app = createApp(store, config, { updater, reruns });
const server = serve({ fetch: app.fetch, port: config.port, hostname: '127.0.0.1' }, () => {
  console.log(`Proscenium is running at http://localhost:${config.port}`);
  if (launched) process.send!({ type: 'ready' });
  // Look for new builds straight away, so the answer is ready when the page opens.
  void (async () => {
    const news = await (await app.request('/api/pipelines/news', { headers: { host: 'localhost' } })).json() as PipelineNews;
    if (news.count) console.log(`${news.count} new ${news.count === 1 ? 'build' : 'builds'} with test reports. See the Pipelines page.`);
    if (news.problem) console.log(`Couldn’t check every pipeline link for new builds. ${news.problem}`);
  })().catch(console.error);
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is in use. Set a different PORT in .env.` : e);
  process.exit(1);
});
