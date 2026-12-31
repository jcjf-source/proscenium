import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Hono, type Context } from 'hono';
import { byteLimit, ImportError } from './archive.ts';
import { Connections, type Deps } from './connections.ts';
import { checkLogin, describeLogin } from './apis.ts';
import { ApiDocError } from './apidocs.ts';
import { readTags } from './datadog.ts';
import type { HuntTime } from './hunt.ts';
import { areas, failing, findTests, flaky, loadTiles, resetTiles, saveTiles } from './dashboard.ts';
import { Docs } from './docs.ts';
import { runDoctor } from './doctor.ts';
import { Addresses } from './addresses.ts';
import { root, type Config } from './env.ts';
import type { StagedFile, Store } from './ingest.ts';
import { splitList, LinkError } from './links.ts';
import { getRun, getTest, getTestOrigin, listRuns } from './queries.ts';
import { RepoError } from './repo.ts';
import { RerunError, Reruns } from './reruns.ts';
import { Rules, RulesError } from './rules.ts';
import { SettingsError, TrustError, type Settings } from './settings.ts';
import { Suite } from './suite.ts';
import { Updater, UpdateError } from './updates.ts';
import type { CronRange, TestSource } from '../shared/types.ts';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.wasm': 'application/wasm',
};
const traceViewer = join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'lib/vite/traceViewer');
const samplesDir = join(root, 'samples');
const MAX_PDF = 50 * 1024 ** 2;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function createApp(store: Store, config: Config, deps: Deps & { updater?: Updater; reruns?: Reruns; connections?: Connections; settings?: Settings } = {}) {
  const updater = deps.updater ?? new Updater({ current: '0.0.0', home: null, enabled: false });
  const connections = deps.connections ?? new Connections(config, store, deps);
  const rules = new Rules(config.rulesFile);
  const docs = new Docs(store);
  const reruns = deps.reruns ?? new Reruns(store, config.rerun);
  reruns.builds = url => connections.howItRan(url);
  const addresses = new Addresses(reruns);
  const suite = new Suite(reruns, store, docs);
  const app = new Hono();
  const staging = join(config.dataDir, 'staging');
  const uploads = new Map<string, StagedFile[]>();

  // The app has no login, so only pages it served itself, on this machine, may use it.
  app.use('*', async (c, next) => {
    if (!LOCAL.test(c.req.header('host') ?? '')) return c.json({ error: 'Open Proscenium at localhost.' }, 403);
    const origin = c.req.header('origin');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && origin && !LOCAL.test(origin.replace(/^https?:\/\//, ''))) return c.json({ error: 'Request refused.' }, 403);
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
  });
  app.onError((e, c) => {
    if (e instanceof TrustError) return c.json({ error: e.message, hosts: e.hosts }, 409);
    if (e instanceof ImportError || e instanceof LinkError || e instanceof RulesError || e instanceof ApiDocError || e instanceof RerunError || e instanceof SettingsError) return c.json({ error: e.message }, 422);
    console.error(e);
    return c.json({ error: 'Something went wrong. The terminal running Proscenium has the details.' }, 500);
  });

  const file = async (c: Context, base: string, path: string, cache = false) => {
    const full = resolve(base, `.${sep}${path}`);
    if (!full.startsWith(resolve(base) + sep) || !existsSync(full) || !(await stat(full)).isFile()) return null;
    return c.body(Readable.toWeb(createReadStream(full)) as ReadableStream, 200, {
      'content-type': types[extname(full)] ?? 'application/octet-stream', 'cache-control': cache ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
  };

  app.get('/api/runs', c => c.json(listRuns(store.db)));
  app.get('/api/runs/:id', c => { const run = getRun(store.db, c.req.param('id'), rules.book()); return run ? c.json(run) : c.json({ error: 'This run doesn’t exist any more.' }, 404); });
  app.delete('/api/runs/:id', async c => { await store.remove([c.req.param('id')]); return c.json({ ok: true }); });
  app.get('/api/tests/:id', c => { const test = getTest(store.db, Number(c.req.param('id')), rules.book()); return test ? c.json(test) : c.json({ error: 'This test doesn’t exist any more.' }, 404); });
  app.get('/api/doctor', async c => c.json(await runDoctor(config, connections, rules, deps)));

  // Settings hold logins and say where they're sent, so other pages on this computer are kept out as well.
  app.use('/api/settings/*', async (c, next) => {
    const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && URL.parse(origin)?.host !== c.req.header('host'))) return c.json({ error: 'Request refused.' }, 403);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  const settings = () => { if (!deps.settings) throw new SettingsError('Settings can’t be changed here.'); return deps.settings; };
  app.get('/api/settings', async c => c.json(await settings().view()));
  app.put('/api/settings', async c => c.json(await settings().save(await c.req.json())));
  app.post('/api/settings/use', async c => c.json(await settings().use()));

  app.get('/api/rules', c => c.json(rules.book().view));
  app.post('/api/rules/starter', async c => { await rules.createStarter(); return c.json(rules.book().view); });

  app.get('/api/tests/:id/source', async c => {
    const { repo } = connections;
    const origin = getTestOrigin(store.db, Number(c.req.param('id')));
    if (!origin) return c.json({ error: 'This test doesn’t exist any more.' }, 404);
    if (!repo) return c.json({ status: 'off' } satisfies TestSource);
    if ('problem' in repo) return c.json({ status: 'error', message: repo.problem } satisfies TestSource);
    try {
      const source = await repo.ok.source(origin.test, origin.run, origin.lastPass);
      // The samples come from a made-up project, so not finding them isn't worth mentioning.
      return c.json(source.status === 'missing' && origin.isSample ? { status: 'off' } satisfies TestSource : source);
    } catch (e) {
      if (e instanceof RepoError || e instanceof ImportError) return c.json({ status: 'error', message: e.message } satisfies TestSource);
      throw e;
    }
  });

  app.get('/api/tests/:id/calls', async c => {
    const calls = await docs.calls(Number(c.req.param('id')), Number(c.req.query('retry') ?? 0));
    return calls ? c.json(calls) : c.json({ error: 'This test doesn’t exist any more.' }, 404);
  });
  app.get('/api/tests/:id/rerun', async c => {
    const view = await reruns.view(Number(c.req.param('id')));
    return view ? c.json(view) : c.json({ error: 'This test doesn’t exist any more.' }, 404);
  });
  app.get('/api/tests/:id/addresses', async c => {
    const found = await addresses.forTest(Number(c.req.param('id')), c.req.query('environment') || null, c.req.query('fresh') === '1');
    return found ? c.json(found) : c.json({ error: 'This test doesn’t exist any more.' }, 404);
  });
  app.get('/api/suite', async c => c.json(await suite.view(c.req.query('fresh') === '1')));
  app.put('/api/suite', async c => { const { config, environment } = await c.req.json<{ config?: unknown; environment?: unknown }>(); suite.choose({ config: typeof config === 'string' ? config : null, environment: typeof environment === 'string' ? environment : null }); return c.json({ ok: true }); });
  app.get('/api/addresses', async c => c.json(await addresses.book(c.req.query('fresh') === '1')));
  app.put('/api/reruns/choice', async c => { reruns.tell(await c.req.json<{ variable?: unknown; names?: unknown } | null>()); return c.json({ ok: true }); });
  app.put('/api/reruns/environments', async c => { const { names, seen } = await c.req.json<{ names?: unknown; seen?: unknown }>(); reruns.allow(names, seen); return c.json({ ok: true }); });
  app.post('/api/tests/:id/rerun', async c => {
    const { environment, headed } = await c.req.json<{ environment?: unknown; headed?: unknown }>();
    await reruns.start(Number(c.req.param('id')), String(environment ?? ''), headed === true);
    return c.json({ ok: true });
  });
  app.delete('/api/tests/:id/rerun', c => { reruns.stop(Number(c.req.param('id'))); return c.json({ ok: true }); });

  app.get('/api/logins', c => c.json(config.apis.map(describeLogin)));
  app.post('/api/logins/:id/check', async c => {
    const system = config.apis.find(s => s.id === c.req.param('id'));
    return system ? c.json(await checkLogin(system)) : c.json({ error: 'This login isn’t in .env any more.' }, 404);
  });
  app.get('/api/docs', c => c.json(docs.list()));
  app.put('/api/docs', async c => {
    const name = (c.req.query('name') ?? 'document.pdf').split(/[\\/]/).pop()!.slice(0, 200);
    const body = c.req.raw.body;
    if (!body) return c.json({ error: 'There’s no file to read.' }, 422);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of Readable.fromWeb(body as import('node:stream/web').ReadableStream)) {
      size += chunk.length;
      if (size > MAX_PDF) return c.json({ error: `${name} is over ${MAX_PDF / 1024 ** 2} MB, which is too big to read as documentation.` }, 422);
      chunks.push(chunk);
    }
    return c.json(await docs.add(name, new Uint8Array(Buffer.concat(chunks))));
  });
  app.put('/api/docs/:id', async c => {
    const { hosts } = await c.req.json<{ hosts?: unknown }>();
    if (typeof hosts !== 'string') return c.json({ error: 'Not a list of addresses.' }, 400);
    docs.setHosts(c.req.param('id'), hosts);
    return c.json(docs.list());
  });
  app.delete('/api/docs/:id', c => { docs.remove(c.req.param('id')); return c.json({ ok: true }); });

  app.get('/api/pipelines', c => c.json(connections.sources()));
  app.post('/api/pipelines', async c => {
    const { links, items } = await c.req.json<{ links?: string; items?: { url?: unknown; name?: unknown }[] }>();
    if (!Array.isArray(items)) return c.json({ ids: connections.addLinks(splitList(links)) });
    if (!items.every(i => typeof i?.url === 'string' && typeof i.name === 'string')) return c.json({ error: 'Not a list of pipelines.' }, 400);
    const ids = connections.addLinks(items.map(i => i.url as string));
    ids.forEach((id, i) => connections.rename(id, items[i].name as string));
    return c.json({ ids });
  });
  app.post('/api/pipelines/look', async c => {
    const { links } = await c.req.json<{ links?: unknown }>();
    // One answer per link and in the same order, as the page matches names to them.
    if (!Array.isArray(links) || !links.every(l => typeof l === 'string')) return c.json({ error: 'Not a list of links.' }, 400);
    return c.json(await connections.look(links));
  });
  app.get('/api/pipelines/overview', c => c.json(connections.overview()));
  app.post('/api/pipelines/overview', c => c.json(connections.overview(true)));
  app.post('/api/pipelines/seen', c => { connections.markAllSeen(); return c.json(connections.overview()); });
  app.get('/api/pipelines/news', async c => c.json(await connections.news()));
  app.post('/api/pipelines/:id/seen', async c => {
    const { until } = await c.req.json<{ until?: unknown }>();
    if (!Number.isSafeInteger(until)) return c.json({ error: 'Not a time.' }, 400);
    connections.markSeen(c.req.param('id'), until as number);
    return c.json({ ok: true });
  });
  app.put('/api/pipelines/pass-mark', async c => {
    const { percent, pipeline } = await c.req.json<{ percent?: unknown; pipeline?: unknown }>();
    connections.setPassMark(percent, typeof pipeline === 'string' ? pipeline : undefined);
    return c.json(connections.overview());
  });
  app.put('/api/pipelines/:id', async c => {
    const { name } = await c.req.json<{ name?: unknown }>();
    if (typeof name !== 'string') return c.json({ error: 'Not a name.' }, 400);
    connections.rename(c.req.param('id'), name);
    return c.json({ ok: true });
  });
  app.delete('/api/pipelines/:id', c => { connections.removeLink(c.req.param('id')); return c.json({ ok: true }); });
  app.get('/api/pipelines/:id/builds', async c => c.json(await connections.builds(c.req.param('id'))));

  app.get('/api/dashboard', c => c.json(loadTiles(store.db)));
  app.put('/api/dashboard', async c => { saveTiles(store.db, (await c.req.json<{ tiles?: unknown }>()).tiles); return c.json(loadTiles(store.db)); });
  app.delete('/api/dashboard', c => { resetTiles(store.db); return c.json(loadTiles(store.db)); });
  app.get('/api/search', c => c.json(findTests(store.db, c.req.query('q') ?? '')));
  /** The pipelines a tile asked for, or all of them. */
  const scope = (c: Context) => {
    const wanted = splitList(c.req.query('pipelines'));
    const sources = connections.sources();
    return { sources: wanted.length ? sources.filter(s => wanted.includes(s.id)) : sources, everything: !wanted.length };
  };
  app.get('/api/dashboard/failing', c => { const { sources, everything } = scope(c); return c.json(failing(store.db, sources, everything)); });
  app.get('/api/dashboard/flaky', c => { const { sources, everything } = scope(c); return c.json(flaky(store.db, sources, everything, Math.min(90, Number(c.req.query('days')) || 14))); });
  app.get('/api/dashboard/areas', c => { const { sources, everything } = scope(c); return c.json(areas(store.db, sources, everything, rules.book())); });

  app.get('/api/downloads', c => c.json(connections.downloads()));
  app.post('/api/downloads', async c => {
    const { source, builds } = await c.req.json<{ source?: unknown; builds?: unknown }>();
    if (typeof source !== 'string' || !Array.isArray(builds) || !builds.every(b => Number.isSafeInteger(b) && b > 0)) return c.json({ error: 'Not a list of builds.' }, 400);
    connections.enqueue(source, builds);
    return c.json(connections.downloads());
  });
  app.delete('/api/downloads/:id', c => { connections.removeDownload(c.req.param('id')); return c.json(connections.downloads()); });

  app.get('/api/updates', async c => c.json(await updater.check()));
  app.post('/api/updates/check', async c => c.json(await updater.check(true)));
  app.post('/api/updates/install', c => {
    if (connections.busy || store.importing) throw new UpdateError('Something is still being imported. Update once it’s finished.');
    updater.install();
    return c.json(updater.status());
  });

  app.get('/api/cron', c => c.json({ ready: connections.datadog.ready, dashboards: connections.dashboards(), usual: { env: config.datadog.env, services: config.datadog.services } }));
  app.get('/api/datadog/tags', async c => {
    if (!connections.datadog.ready) return c.json({ error: 'Datadog isn’t set up yet.' }, 422);
    return c.json(await connections.datadog.tags());
  });
  app.post('/api/cron', async c => c.json(connections.saveDashboard(await c.req.json())));
  app.post('/api/cron/preview', async c => {
    if (!connections.datadog.ready) return c.json({ error: 'Datadog isn’t set up yet.' }, 422);
    return c.json(await connections.preview(await c.req.json()));
  });
  app.put('/api/cron/:id', async c => c.json(connections.saveDashboard(await c.req.json(), c.req.param('id'))));
  app.delete('/api/cron/:id', c => { connections.removeDashboard(c.req.param('id')); return c.json({ ok: true }); });
  app.get('/api/cron/:id/view', async c => {
    const dashboard = connections.dashboards().find(d => d.id === c.req.param('id'));
    if (!dashboard) return c.json({ error: 'This dashboard doesn’t exist any more.' }, 404);
    if (!connections.datadog.ready) return c.json({ error: 'Datadog isn’t set up. Add your site and keys in Settings.' }, 422);
    const range: CronRange = c.req.query('range') === '7d' ? '7d' : '24h';
    return c.json(await connections.datadog.view(c.req.query('env') === undefined ? dashboard : { ...dashboard, ...readTags({ env: c.req.query('env'), services: c.req.queries('service') }) }, range, c.req.query('fresh') === '1'));
  });

  app.get('/api/hunt', c => c.json({ ready: connections.datadog.ready, choice: connections.hunted() }));
  app.put('/api/hunt', async c => c.json({ ready: connections.datadog.ready, choice: connections.saveHunted(await c.req.json()) }));
  /** The time to look at: around a run, or up to now. */
  const huntTime = (c: Context): HuntTime | null => {
    const run = c.req.query('run');
    if (!run) return { range: (['1h', '7d'] as const).find(r => r === c.req.query('range')) ?? '24h' };
    const row = store.db.prepare('SELECT started_at, duration_ms FROM runs WHERE id = ?').get(run) as { started_at: number; duration_ms: number } | undefined;
    return row ? { from: row.started_at - 120_000, to: row.started_at + row.duration_ms + 120_000 } : null;
  };
  const hunt = async (c: Context, look: (time: HuntTime) => Promise<object>) => {
    if (!connections.datadog.ready) return c.json({ error: 'Datadog isn’t set up. Add your site and keys in Settings.' }, 422);
    const time = huntTime(c);
    return time ? c.json(await look(time)) : c.json({ error: 'This run doesn’t exist any more.' }, 404);
  };
  app.get('/api/hunt/look', c => hunt(c, time => connections.hunter.look(connections.hunted(), time, c.req.query('fresh') === '1')));
  app.get('/api/hunt/service', c => hunt(c, time => connections.hunter.detail(c.req.query('name') ?? '', connections.hunted().env, time)));

  app.post('/api/imports', async c => {
    const id = randomUUID();
    await mkdir(join(staging, id), { recursive: true });
    uploads.set(id, []);
    return c.json({ id });
  });
  app.put('/api/imports/:id/files', async c => {
    const id = c.req.param('id');
    const files = uploads.get(id);
    const body = c.req.raw.body;
    if (!files || !body) return c.json({ error: 'This import has expired. Start again.' }, 404);
    const name = (c.req.query('name') ?? 'report').split(/[\\/]/).pop()!.slice(0, 200);
    const path = join(staging, id, randomUUID());
    const limit = byteLimit(config.maxUploadBytes, `${name} is over the ${Math.round(config.maxUploadBytes / 1024 ** 2)} MB limit. Raise the limit in Settings to import it.`);
    await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), limit, createWriteStream(path));
    files.push({ path, name });
    return c.json({ ok: true });
  });
  app.post('/api/imports/:id/commit', async c => {
    const id = c.req.param('id');
    const files = uploads.get(id);
    if (!files?.length) return c.json({ error: 'There are no files to import.' }, 422);
    const { separate, name } = await c.req.json<{ separate?: boolean; name?: string }>();
    const work = join(staging, id);
    uploads.delete(id);
    try {
      // Upload order depends on timing, and the first name becomes the run's name.
      files.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
      const runs = [];
      if (separate) for (const f of files) runs.push(await store.import([f], work));
      else runs.push(await store.import(files, work, { name }));
      return c.json({ runs });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
  app.delete('/api/imports/:id', async c => {
    if (uploads.delete(c.req.param('id'))) await rm(join(staging, c.req.param('id')), { recursive: true, force: true });
    return c.json({ ok: true });
  });

  app.post('/api/samples', async c => {
    if (!existsSync(join(samplesDir, 'manifest.json'))) return c.json({ error: 'The sample reports are missing. Run "npm run samples" to make them.' }, 404);
    await store.remove(listRuns(store.db).filter(r => r.isSample).map(r => r.id));
    const manifest = JSON.parse(await readFile(join(samplesDir, 'manifest.json'), 'utf8')) as { name: string; branch: string; files: string[]; startedAt: string }[];
    const work = join(staging, randomUUID());
    await mkdir(work, { recursive: true });
    try {
      for (const s of manifest) await store.import(s.files.map(f => ({ path: join(samplesDir, f), name: f })), work, { name: s.name, branch: s.branch, isSample: true, startedAt: Date.parse(s.startedAt) });
    } finally { await rm(work, { recursive: true, force: true }); }
    return c.json({ ok: true });
  });
  app.delete('/api/samples', async c => { await store.remove(listRuns(store.db).filter(r => r.isSample).map(r => r.id)); return c.json({ ok: true }); });

  // Attachments come from reports, so never let one run as a page on this origin.
  app.get('/attachments/:id/:name', async c => {
    const row = store.db.prepare('SELECT sha, content_type FROM attachments WHERE id = ?').get(Number(c.req.param('id')));
    if (!row?.sha) return c.json({ error: 'This attachment wasn’t included in the report.' }, 404);
    const type = String(row.content_type);
    const inline = /^(image\/(png|jpeg|webp|gif)|video\/(webm|mp4)|text\/(plain|markdown)|application\/json)$/.test(type);
    return c.body(Readable.toWeb(createReadStream(store.attachmentPath(String(row.sha)))) as ReadableStream, 200, {
      'content-type': type.startsWith('text/') ? 'text/plain; charset=utf-8' : inline || type === 'application/zip' ? type : 'application/octet-stream',
      'content-disposition': inline ? 'inline' : 'attachment', 'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'private, max-age=3600',
    });
  });

  app.get('/trace-viewer/*', async c => (await file(c, traceViewer, decodeURIComponent(c.req.path.slice('/trace-viewer/'.length)) || 'index.html')) ?? c.notFound());
  app.get('/api/*', c => c.json({ error: 'Not found.' }, 404));
  app.get('/*', async c => {
    const path = decodeURIComponent(c.req.path.slice(1));
    return (await file(c, join(root, 'dist'), path || 'index.html', path.startsWith('assets/'))) ?? (await file(c, join(root, 'dist'), 'index.html')) ?? c.text('The interface hasn’t been built yet. Run "npm run build", then reload.', 503);
  });
  return app;
}
