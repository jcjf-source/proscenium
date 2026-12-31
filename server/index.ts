import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openDatabase } from './db.ts';
import { config } from './env.ts';
import { Store } from './ingest.ts';

await rm(join(config.dataDir, 'staging'), { recursive: true, force: true });
const store = new Store(openDatabase(config.dataDir), config.dataDir);
const server = serve({ fetch: createApp(store, config).fetch, port: config.port, hostname: '127.0.0.1' }, () => {
  console.log(`Proscenium is running at http://localhost:${config.port}`);
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is in use. Set a different PORT in .env.` : e);
  process.exit(1);
});
