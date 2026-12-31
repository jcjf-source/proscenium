import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AdoClient, AdoError, type Az, type Fetcher } from './ado.ts';
import { NoReportError } from './archive.ts';
import { Datadog, readDashboard } from './datadog.ts';
import type { Config } from './env.ts';
import type { Store } from './ingest.ts';
import { parseAdoLink, parseRepo, type AdoLink } from './links.ts';
import { TestRepo } from './repo.ts';
import type { CronDashboard, PipelineBuild, PipelineSource } from '../shared/types.ts';

export interface Deps { fetch?: Fetcher; az?: Az }
type Progress = (text: string, fraction: number | null) => void;
const idOf = (url: string) => createHash('sha1').update(url).digest('hex').slice(0, 10);

const names = { project: 'All pipelines', pipeline: 'Pipeline', build: 'Build', repo: 'Repository', pull: 'Pull request' };
function label(link: AdoLink) {
  const { target } = link;
  if (target.kind === 'project') return link.project;
  return `${link.project}: ${names[target.kind].toLowerCase()} ${target.kind === 'repo' ? target.name : target.id}`;
}

/** Everything the app reads from outside this machine. */
export class Connections {
  readonly ado: AdoClient;
  readonly datadog: Datadog;
  readonly repo: { ok: TestRepo } | { problem: string } | null;
  private readonly config: Config;
  private readonly store: Store;
  private running = new Map<string, { promise: Promise<{ id: string; name: string }>; listeners: Set<Progress> }>();

  constructor(config: Config, store: Store, deps: Deps = {}) {
    this.config = config;
    this.store = store;
    // Only links in .env can name a server of your own. Links pasted into the page can't redirect your credentials.
    const hosts = config.ado.links.flatMap(l => { try { return [new URL(parseAdoLink(l).base).hostname]; } catch { return []; } }).filter(h => h !== 'github.com');
    this.ado = new AdoClient(config.ado.pat, hosts, deps);
    this.datadog = new Datadog(config.datadog, deps.fetch);
    this.repo = null;
    if (config.testRepo) {
      try { this.repo = { ok: new TestRepo(parseRepo(config.testRepo), config.dataDir, () => this.ado.authorization()) }; } catch (e) { this.repo = { problem: (e as Error).message }; }
    }
  }

  private links(): { id: string; url: string; origin: 'env' | 'app' }[] {
    const saved = this.store.db.prepare('SELECT url FROM ado_links ORDER BY added_at').all().map(r => String(r.url));
    const seen = new Set<string>();
    return [...this.config.ado.links.map(url => ({ url, origin: 'env' as const })), ...saved.map(url => ({ url, origin: 'app' as const }))]
      .map(l => ({ ...l, id: idOf(l.url) })).filter(l => !seen.has(l.id) && seen.add(l.id));
  }

  sources(): PipelineSource[] {
    return this.links().map(l => {
      try { return { ...l, label: label(parseAdoLink(l.url)), error: null }; } catch (e) { return { ...l, label: l.url, error: (e as Error).message }; }
    });
  }

  link(id: string): AdoLink {
    const found = this.links().find(l => l.id === id);
    if (!found) throw new AdoError('This link has been removed.');
    return parseAdoLink(found.url);
  }

  /** Adds any links found in pasted text. */
  addLinks(urls: string[]): string[] {
    if (!urls.length) throw new AdoError('Paste a link from Azure DevOps.');
    const known = new Set(this.links().map(l => l.id));
    const links = urls.map(u => {
      const link = parseAdoLink(u);
      const { hostname } = new URL(link.url);
      if (!this.ado.allowed(hostname)) throw new AdoError(`${hostname} isn’t an Azure DevOps address. For your own server, add the link to ADO_LINKS in .env instead.`);
      return link.url;
    });
    const add = this.store.db.prepare('INSERT OR IGNORE INTO ado_links (url, added_at) VALUES (?, ?)');
    for (const url of links) if (!known.has(idOf(url))) add.run(url, Date.now());
    return links.map(idOf);
  }

  removeLink(id: string) {
    const found = this.links().find(l => l.id === id);
    if (found?.origin === 'env') throw new AdoError('This link comes from .env, so remove it there.');
    if (found) this.store.db.prepare('DELETE FROM ado_links WHERE url = ?').run(found.url);
  }

  async builds(id: string): Promise<PipelineBuild[]> {
    const link = this.link(id);
    const builds = await this.ado.builds(link);
    const run = this.store.db.prepare('SELECT id FROM runs WHERE external_id = ?');
    return builds.map(b => { const ext = this.ado.externalId(link, b.id); return { ...b, runId: (run.get(ext)?.id as string | undefined) ?? null, busy: this.running.has(ext) }; });
  }

  /** Downloads and imports a build. Asking twice joins the import already under way. */
  importBuild(id: string, build: number, onProgress: Progress): Promise<{ id: string; name: string }> {
    const link = this.link(id);
    const external = this.ado.externalId(link, build);
    const existing = this.store.db.prepare('SELECT id, name FROM runs WHERE external_id = ?').get(external);
    if (existing) return Promise.resolve({ id: String(existing.id), name: String(existing.name) });
    let job = this.running.get(external);
    if (!job) {
      const listeners = new Set<Progress>();
      const promise = this.fetchBuild(link, build, external, (t, f) => { for (const l of listeners) l(t, f); }).finally(() => this.running.delete(external));
      job = { promise, listeners };
      this.running.set(external, job);
    }
    const { listeners, promise } = job;
    listeners.add(onProgress);
    return promise.finally(() => listeners.delete(onProgress));
  }

  private async fetchBuild(link: AdoLink, build: number, externalId: string, progress: Progress) {
    const work = join(this.config.dataDir, 'staging', randomUUID());
    await mkdir(work, { recursive: true });
    try {
      return await this.ado.download(link, build, work, this.config.maxUploadBytes, progress, (files, b, warnings) => this.store.import(files, work, {
        name: `${b.pipeline} ${b.number}`, branch: b.branch ?? undefined, commit: b.commit ?? undefined, externalId, sourceUrl: b.url, warnings, skipEmpty: true,
      }), e => e instanceof NoReportError);
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  dashboards(): CronDashboard[] {
    return this.store.db.prepare('SELECT id, name, sources FROM cron_dashboards ORDER BY created_at').all().map(r => ({ id: String(r.id), name: String(r.name), sources: JSON.parse(String(r.sources)) }));
  }
  saveDashboard(input: unknown, id?: string): CronDashboard {
    const d = readDashboard(input);
    if (id) {
      if (!this.store.db.prepare('UPDATE cron_dashboards SET name = ?, sources = ? WHERE id = ?').run(d.name, JSON.stringify(d.sources), id).changes) throw new AdoError('This dashboard doesn’t exist any more.');
      return { id, ...d };
    }
    const created = randomUUID().slice(0, 8);
    this.store.db.prepare('INSERT INTO cron_dashboards (id, name, sources, created_at) VALUES (?,?,?,?)').run(created, d.name, JSON.stringify(d.sources), Date.now());
    return { id: created, ...d };
  }
  removeDashboard(id: string) { this.store.db.prepare('DELETE FROM cron_dashboards WHERE id = ?').run(id); }
}
