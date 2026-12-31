import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AdoClient, AdoError, type Az, type Fetcher } from './ado.ts';
import { ImportError, NoReportError } from './archive.ts';
import { Datadog, readDashboard } from './datadog.ts';
import type { Config } from './env.ts';
import type { Store } from './ingest.ts';
import { LinkError, parseAdoLink, parseRepo, type AdoLink } from './links.ts';
import { TestRepo } from './repo.ts';
import type { CronDashboard, CronSource, CronView, Download, PipelineBuild, PipelineNews, PipelineSource } from '../shared/types.ts';

export interface Deps { fetch?: Fetcher; az?: Az }
interface Job extends Omit<Download, 'bytesPerSecond' | 'secondsLeft'> { external: string; cancel: AbortController; moved: number; samples: [at: number, moved: number][] }
/** Speed is averaged over this long, so the time left doesn't jump about. */
const SPEED_WINDOW = 10_000;
const CHECK_EVERY = 5 * 60_000, RETRY_AFTER = 60_000;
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
  private found = new Map<string, { external: string; finishedAt: number }[]>();
  private problem: string | null = null;
  private nextCheck = 0;
  private checking: Promise<void> | null = null;
  private jobs = new Map<string, Job>();
  private titles = new Map<string, string>();
  private working = false;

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
    if (!found) return;
    this.store.db.prepare('DELETE FROM ado_links WHERE url = ?').run(found.url);
    this.store.db.prepare('DELETE FROM ado_seen WHERE link = ?').run(id);
  }

  async builds(id: string): Promise<PipelineBuild[]> {
    const link = this.link(id);
    const builds = await this.ado.builds(link, this.config.maxUploadBytes);
    const run = this.store.db.prepare('SELECT id FROM runs WHERE external_id = ?');
    const seen = this.seen(id);
    return builds.map(b => { const ext = this.ado.externalId(link, b.id); this.titles.set(ext, `${b.pipeline} ${b.number}`); return { ...b, runId: (run.get(ext)?.id as string | undefined) ?? null, isNew: seen !== null && (b.finishedAt ?? 0) > seen }; });
  }

  private seen(id: string) { return (this.store.db.prepare('SELECT until FROM ado_seen WHERE link = ?').get(id)?.until as number | undefined) ?? null; }

  /** Notes that builds up to this finish time have been shown. Uses Azure DevOps' clock, not this machine's. */
  markSeen(id: string, until: number) {
    if (!this.links().some(l => l.id === id)) return;
    this.store.db.prepare('INSERT INTO ado_seen (link, until) VALUES (?, ?) ON CONFLICT(link) DO UPDATE SET until = max(until, excluded.until)').run(id, until);
  }

  /** What has turned up since the Pipelines page was last open. Asks Azure DevOps at most every few minutes, and downloads nothing. */
  async news(): Promise<PipelineNews> {
    if (Date.now() >= this.nextCheck) await (this.checking ??= this.check().finally(() => { this.checking = null; }));
    const imported = this.store.db.prepare('SELECT 1 FROM runs WHERE external_id = ?');
    const fresh = new Map<string, number>();
    for (const { id } of this.links()) for (const b of this.found.get(id) ?? []) if (b.finishedAt > (this.seen(id) ?? 0) && !imported.get(b.external)) fresh.set(b.external, b.finishedAt);
    return { count: fresh.size, latest: fresh.size ? Math.max(...fresh.values()) : null, problem: this.problem };
  }

  private async check() {
    const problems: string[] = [];
    for (const { id, url } of this.links()) {
      let link: AdoLink;
      // The Pipelines page explains links that can't be read.
      try { link = parseAdoLink(url); } catch { continue; }
      try { this.found.set(id, await this.ado.finishedSince(link, this.seen(id) ?? 0)); } catch (e) {
        if (!(e instanceof AdoError)) console.error(e);
        problems.push(e instanceof AdoError ? `${e.message} ${e.fix}`.trim() : 'Something went wrong. The terminal running Proscenium has the details.');
      }
    }
    this.problem = problems[0] ?? null;
    this.nextCheck = Date.now() + (problems.length ? RETRY_AFTER : CHECK_EVERY);
  }

  /** Adds builds to the queue, skipping any already in it or imported. They carry on whichever page is open. */
  enqueue(source: string, builds: number[]) {
    const link = this.link(source);
    const imported = this.store.db.prepare('SELECT 1 FROM runs WHERE external_id = ?');
    for (const build of builds) {
      const external = this.ado.externalId(link, build);
      const id = idOf(external);
      const now = this.jobs.get(id);
      if ((now && now.state !== 'failed') || imported.get(external)) continue;
      this.jobs.delete(id);
      this.jobs.set(id, { id, external, source, build, title: this.titles.get(external) ?? `Build ${build}`, state: 'waiting', files: [], error: null, runId: null, cancel: new AbortController(), moved: 0, samples: [] });
    }
    void this.work();
  }

  get busy() { return [...this.jobs.values()].some(j => j.state !== 'done' && j.state !== 'failed'); }

  downloads(): Download[] {
    const now = Date.now();
    return [...this.jobs.values()].map(({ external: _, cancel: __, moved, samples, ...job }) => {
      const recent = samples.find(([at]) => at > now - SPEED_WINDOW);
      const seconds = recent ? (now - recent[0]) / 1000 : 0;
      const speed = job.state === 'downloading' && seconds >= 1 ? (moved - recent![1]) / seconds : null;
      const left = job.files.every(f => f.total !== null) ? job.files.reduce((sum, f) => sum + Math.max(0, f.total! - f.received), 0) : null;
      return { ...job, bytesPerSecond: speed, secondsLeft: speed && left !== null ? left / speed : null };
    });
  }

  /** Cancels a download, or clears one that has finished. */
  removeDownload(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state === 'reading') throw new AdoError('This one has downloaded and is being read, so it’s too late to cancel. You can delete the run afterwards.');
    job.cancel.abort(new Error('Cancelled'));
    this.jobs.delete(id);
  }

  /** One build at a time: its artifacts already download side by side. */
  private async work() {
    if (this.working) return;
    this.working = true;
    try {
      for (let job; (job = [...this.jobs.values()].find(j => j.state === 'waiting'));) await this.fetchBuild(job);
    } finally { this.working = false; }
  }

  private async fetchBuild(job: Job) {
    const work = join(this.config.dataDir, 'staging', randomUUID());
    const { signal } = job.cancel;
    job.state = 'finding';
    let result: Partial<Job> | null = null;
    try {
      await mkdir(work, { recursive: true });
      const run = await this.ado.download(this.link(job.source), job.build, {
        work, maxBytes: this.config.maxUploadBytes, signal,
        on: (state, files) => { job.state = state; job.files = files; job.samples = [[Date.now(), job.moved]]; },
        moved: bytes => {
          job.moved += bytes;
          const now = Date.now();
          if (now - job.samples[job.samples.length - 1][0] < 500) return;
          job.samples.push([now, job.moved]);
          while (job.samples[0][0] < now - SPEED_WINDOW * 2) job.samples.shift();
        },
      }, (files, b, warnings) => this.store.import(files, work, {
        name: `${b.pipeline} ${b.number}`, branch: b.branch ?? undefined, commit: b.commit ?? undefined, externalId: job.external, sourceUrl: b.url, warnings, skipEmpty: true,
      }), e => e instanceof NoReportError);
      result = { state: 'done', runId: run.id, title: run.name };
    } catch (e) {
      const known = e instanceof ImportError || e instanceof LinkError;
      if (!known && !signal.aborted) console.error(e);
      result = { state: 'failed', error: known ? `${e.message} ${e instanceof AdoError ? e.fix : ''}`.trim() : 'Something went wrong. The terminal running Proscenium has the details.' };
    } finally { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => { /* cleared at the next start */ }); }
    // Only say so once the space is free again.
    Object.assign(job, result);
  }

  /** Shows what one source would add to a dashboard, before it's saved. */
  preview(source: unknown): Promise<CronView> {
    const { name, sources } = readDashboard({ name: 'Preview', sources: [source as CronSource] });
    return this.datadog.view({ id: 'preview', name, sources }, '24h');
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
