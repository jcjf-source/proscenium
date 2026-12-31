import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AdoClient, AdoError, aFewAtATime, type Az, type Fetcher, type RecentBuild } from './ado.ts';
import { ImportError, NoReportError } from './archive.ts';
import { Datadog, readDashboard, readTags } from './datadog.ts';
import { Hunter } from './hunt.ts';
import type { Config } from './env.ts';
import type { BuildRun } from './environments.ts';
import type { Store } from './ingest.ts';
import { LinkError, parseAdoLink, parseRepo, type AdoLink } from './links.ts';
import { TestRepo } from './repo.ts';
import type { CronDashboard, CronSource, CronView, Download, PipelineBuild, PipelineFound, PipelineNews, PipelineOverview, PipelineSource, TagChoice } from '../shared/types.ts';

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

/** How many pasted links to look at in one go. */
const MOST_LINKS = 50;
/** The same for any two links to one thing, however each was copied. */
const targetOf = ({ base, project, target }: AdoLink) => `${base}/${project}/${target.kind}/${'id' in target ? target.id : 'name' in target ? target.name : ''}`.toLowerCase();

/** Everything the app reads from outside this machine. */
const isMark = (n: unknown): n is number => typeof n === 'number' && n >= 1 && n <= 100;

export class Connections {
  readonly ado: AdoClient;
  readonly datadog: Datadog;
  readonly hunter: Hunter;
  readonly repo: { ok: TestRepo } | { problem: string } | null;
  private readonly config: Config;
  readonly store: Store;
  private found = new Map<string, RecentBuild[]>();
  private problems = new Map<string, string>();
  private checkedAt: number | null = null;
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
    this.hunter = new Hunter(this.datadog);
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
    const names = new Map(this.store.db.prepare('SELECT link, name FROM pipeline_names').all().map(r => [String(r.link), String(r.name)]));
    return this.links().map(l => {
      try { const link = parseAdoLink(l.url); return { ...l, kind: link.target.kind, label: label(link), name: names.get(l.id) ?? label(link), error: null }; } catch (e) { return { ...l, kind: null, label: l.url, name: names.get(l.id) ?? l.url, error: (e as Error).message }; }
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
    const links = urls.map(u => this.readable(u).url);
    const add = this.store.db.prepare('INSERT OR IGNORE INTO ado_links (url, added_at) VALUES (?, ?)');
    for (const url of links) if (!known.has(idOf(url))) add.run(url, Date.now());
    this.nextCheck = 0;
    return links.map(idOf);
  }

  private readable(url: string): AdoLink {
    const link = parseAdoLink(url);
    const { hostname } = new URL(link.url);
    if (!this.ado.allowed(hostname)) throw new AdoError(`${hostname} isn’t an Azure DevOps address. For your own server, add the link in Settings instead.`);
    return link;
  }

  /** Finds out what pasted links are, and which pipelines a project has, without adding anything. */
  async look(urls: string[]): Promise<PipelineFound[]> {
    if (!urls.length) throw new AdoError('Paste a link from Azure DevOps.');
    if (urls.length > MOST_LINKS) throw new AdoError(`Paste up to ${MOST_LINKS} links at a time.`);
    const known = new Set(this.links().flatMap(l => { try { return [targetOf(parseAdoLink(l.url))]; } catch { return []; } }));
    const out: PipelineFound[] = new Array(urls.length);
    await aFewAtATime(urls, async (url, i) => {
      try {
        const link = this.readable(url);
        const { kind } = link.target;
        // One spelling for each pipeline, so the same one pasted alone and found in its project is recognised.
        const pipelineUrl = (id: number) => `${link.base}/${encodeURIComponent(link.project)}/_build?definitionId=${id}`;
        const found = { url: link.target.kind === 'pipeline' ? pipelineUrl(link.target.id) : link.url, kind, error: null, known: known.has(targetOf(link)) };
        if (kind !== 'project' && kind !== 'repo') {
          const name = (await this.ado.describe(link)).replace(/^Pipeline /, '');
          out[i] = { ...found, name, pipelines: null };
          return;
        }
        const pipelines = (await this.ado.pipelines(link)).map(({ id, name, folder, lastRun }) => {
          const own: AdoLink = { ...link, url: pipelineUrl(id), target: { kind: 'pipeline', id } };
          return { url: own.url, name, folder, lastRun, known: known.has(targetOf(own)) };
        });
        out[i] = { ...found, name: kind === 'repo' ? link.target.name : link.project, pipelines };
      } catch (e) {
        if (!(e instanceof AdoError || e instanceof LinkError)) throw e;
        out[i] = { url, name: url, kind: null, error: `${e.message} ${e instanceof AdoError ? e.fix : ''}`.trim(), known: false, pipelines: null };
      }
    }, 3);
    return out;
  }

  /** Names a pipeline. An empty name goes back to the usual one. */
  rename(id: string, name: string) {
    if (!this.links().some(l => l.id === id)) throw new AdoError('This pipeline has been removed.');
    const clean = name.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (clean) this.store.db.prepare('INSERT INTO pipeline_names (link, name) VALUES (?, ?) ON CONFLICT(link) DO UPDATE SET name = excluded.name').run(id, clean);
    else this.store.db.prepare('DELETE FROM pipeline_names WHERE link = ?').run(id);
  }

  /** The percentage of tests that has to pass, usually and for pipelines with their own. */
  passMarks(): { usual: number; own: Record<string, number> } {
    const saved = this.store.db.prepare("SELECT value FROM settings WHERE key = 'pass_marks'").get();
    try { const { usual, own } = JSON.parse(String(saved!.value)); return { usual: isMark(usual) ? usual : 100, own: Object.fromEntries(Object.entries(own ?? {}).filter((e): e is [string, number] => isMark(e[1]))) }; } catch { return { usual: 100, own: {} }; }
  }
  /** Sets the usual mark, or one pipeline's. Null gives a pipeline the usual one again. */
  setPassMark(percent: unknown, id?: string) {
    if (!isMark(percent) && !(percent === null && id)) throw new AdoError('Use a percentage from 1 to 100.');
    const { usual, own } = this.passMarks();
    if (id && percent !== null && !this.links().some(l => l.id === id)) throw new AdoError('This pipeline has been removed.');
    const { [id ?? '']: _, ...rest } = own;
    const next = id ? { usual, own: percent === null ? rest : { ...rest, [id]: percent } } : { usual: percent, own };
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('pass_marks', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
  }

  removeLink(id: string) {
    const found = this.links().find(l => l.id === id);
    if (found?.origin === 'env') throw new AdoError('This link was added in Settings, so remove it there.');
    if (!found) return;
    this.store.db.prepare('DELETE FROM ado_links WHERE url = ?').run(found.url);
    for (const table of ['ado_seen', 'pipeline_names', 'run_links']) this.store.db.prepare(`DELETE FROM ${table} WHERE link = ?`).run(id);
    this.setPassMark(null, id);
    this.found.delete(id);
    this.problems.delete(id);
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

  /** What has turned up since each pipeline was last looked at. Asks Azure DevOps at most every few minutes, and downloads nothing. */
  async news(): Promise<PipelineNews> {
    if (Date.now() >= this.nextCheck) await this.refresh();
    const imported = this.store.db.prepare('SELECT 1 FROM runs WHERE external_id = ?');
    const fresh = new Map<string, number>();
    for (const { id } of this.links()) for (const b of this.found.get(id) ?? []) if (b.report && (b.finishedAt ?? 0) > (this.seen(id) ?? 0) && !imported.get(b.external)) fresh.set(b.external, b.finishedAt!);
    return { count: fresh.size, latest: fresh.size ? Math.max(...fresh.values()) : null, problem: [...this.problems.values()][0] ?? null };
  }

  private refresh() { return this.checking ??= this.check().finally(() => { this.checking = null; }); }

  /** Where every pipeline stands. Answers straight away with what's known, and asks Azure DevOps again in the background when that's old. */
  overview(now = false): PipelineOverview {
    if (now || Date.now() >= this.nextCheck) this.refresh().catch(console.error);
    const { db } = this.store;
    const count = `SELECT SUM(outcome='passed') passed, SUM(outcome='failed') failed, SUM(outcome='flaky') flaky, SUM(outcome='skipped') skipped FROM tests WHERE run_id = ?`;
    const countsOf = (run: string) => { const c = db.prepare(count).get(run)!; return { passed: Number(c.passed ?? 0), failed: Number(c.failed ?? 0), flaky: Number(c.flaky ?? 0), skipped: Number(c.skipped ?? 0) }; };
    const imported = db.prepare('SELECT id FROM runs WHERE external_id = ?');
    const last = db.prepare('SELECT r.id, r.name, r.started_at FROM runs r JOIN run_links l ON l.run_id = r.id WHERE l.link = ? ORDER BY r.started_at DESC, r.imported_at DESC LIMIT 1');
    const fresh = new Set<string>();
    const marks = this.passMarks();
    const pipelines = this.sources().map(s => {
      const seen = this.seen(s.id) ?? 0;
      // A pipeline's own link shows every build, as one that broke before its tests ran still matters. Wider links hold unrelated pipelines.
      const all = (this.found.get(s.id) ?? []).filter(b => s.kind === 'pipeline' || s.kind === 'build' || b.report || imported.get(b.external));
      const builds = all.map(b => {
        const id = imported.get(b.external)?.id as string | undefined;
        const isNew = !id && !!b.report && (b.finishedAt ?? 0) > seen;
        if (isNew) fresh.add(b.external);
        return { id: b.id, number: b.number, pipeline: b.pipeline, branch: b.branch, result: b.result, finishedAt: b.finishedAt, url: b.url, report: b.report, size: b.size, isNew, tests: b.tests, run: id ? { id, counts: countsOf(id) } : null };
      });
      const run = last.get(s.id);
      return {
        ...s, passMark: marks.own[s.id] ?? marks.usual, ownMark: s.id in marks.own, checked: this.found.has(s.id) || this.problems.has(s.id) || !!s.error, problem: this.problems.get(s.id) ?? null, newCount: builds.filter(b => b.isNew).length, builds: builds.slice(0, 12),
        lastRun: run ? { id: String(run.id), name: String(run.name), startedAt: Number(run.started_at), counts: countsOf(String(run.id)) } : null,
      };
    });
    return { checking: !!this.checking, checkedAt: this.checkedAt, newCount: fresh.size, passMark: marks.usual, pipelines };
  }

  /** Stops counting everything found so far as new. */
  markAllSeen() {
    for (const [id, builds] of this.found) if (builds.length) this.markSeen(id, Math.max(...builds.map(b => b.finishedAt ?? 0)));
  }

  /** Ties imported builds to every pipeline they belong to, including ones added since. */
  private tie(id: string) {
    const add = this.store.db.prepare('INSERT OR IGNORE INTO run_links (run_id, link) SELECT id, ? FROM runs WHERE external_id = ?');
    // Runs imported before 1.3.2 didn't record their pipeline.
    const name = this.store.db.prepare('UPDATE runs SET pipeline = ? WHERE external_id = ? AND pipeline IS NULL');
    for (const b of this.found.get(id) ?? []) { add.run(id, b.external); if (b.pipelineKey) name.run(b.pipelineKey, b.external); }
  }

  private async check() {
    // Set first, so a pipeline added while this runs is still picked up next time.
    this.nextCheck = Date.now() + CHECK_EVERY;
    await aFewAtATime(this.links(), async ({ id, url, origin }) => {
      let link: AdoLink;
      // The Pipelines page explains links that can't be read.
      try { link = parseAdoLink(url); } catch { return; }
      try {
        const builds = await this.ado.recent(link, this.seen(id) ?? 0);
        if (!this.links().some(l => l.id === id)) return;
        this.found.set(id, builds);
        this.problems.delete(id);
        this.tie(id);
        // Builds from before a pipeline was added aren't news.
        if (origin === 'app' && this.seen(id) === null && builds.length) this.markSeen(id, Math.max(...builds.map(b => b.finishedAt ?? 0)));
      } catch (e) {
        if (!(e instanceof AdoError)) console.error(e);
        this.problems.set(id, e instanceof AdoError ? `${e.message} ${e.fix}`.trim() : 'Something went wrong. The terminal running Proscenium has the details.');
      }
    }, 2);
    this.checkedAt = Date.now();
    if (this.problems.size) this.nextCheck = Math.min(this.nextCheck, Date.now() + RETRY_AFTER);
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
      this.jobs.set(id, { id, external, source, build, title: this.titleOf(source, external) ?? `Build ${build}`, state: 'waiting', files: [], error: null, runId: null, cancel: new AbortController(), moved: 0, samples: [] });
    }
    void this.work();
  }

  private titleOf(source: string, external: string): string | null {
    const b = this.found.get(source)?.find(x => x.external === external);
    return b ? `${this.givenName(source) ?? b.pipeline} ${b.number}` : this.titles.get(external) ?? null;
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
        name: `${this.givenName(job.source) ?? b.pipeline} ${b.number}`, branch: b.branch ?? undefined, commit: b.commit ?? undefined, externalId: job.external, sourceUrl: b.url, pipeline: b.pipelineKey ?? undefined, warnings, skipEmpty: true,
      }), e => e instanceof NoReportError);
      this.store.db.prepare('INSERT OR IGNORE INTO run_links (run_id, link) VALUES (?, ?)').run(run.id, job.source);
      for (const { id } of this.links()) this.tie(id);
      result = { state: 'done', runId: run.id, title: run.name };
    } catch (e) {
      const known = e instanceof ImportError || e instanceof LinkError;
      if (!known && !signal.aborted) console.error(e);
      result = { state: 'failed', error: known ? `${e.message} ${e instanceof AdoError ? e.fix : ''}`.trim() : 'Something went wrong. The terminal running Proscenium has the details.' };
    } finally { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => { /* cleared at the next start */ }); }
    // Only say so once the space is free again.
    Object.assign(job, result);
  }

  private ran = new Map<string, Promise<BuildRun | null>>();
  /** How the build behind a run ran its tests. Null when that can't be found out, which isn't an error: there are other ways to tell. */
  howItRan(sourceUrl: string | null): Promise<BuildRun | null> {
    if (!sourceUrl) return Promise.resolve(null);
    const kept = this.ran.get(sourceUrl);
    if (kept) return kept;
    let link: AdoLink;
    try { link = this.readable(sourceUrl); } catch { return Promise.resolve(null); }
    if (link.target.kind !== 'build') return Promise.resolve(null);
    const asked = this.ado.howItRan(link, link.target.id).catch(() => { setTimeout(() => this.ran.delete(sourceUrl), 60_000).unref(); return null; });
    this.ran.set(sourceUrl, asked);
    if (this.ran.size > 50) this.ran.delete(this.ran.keys().next().value!);
    return asked;
  }

  /** The user's name for a link to a single pipeline. Wider links hold several, so their builds keep their own names. */
  private givenName(id: string): string | null {
    const s = this.sources().find(x => x.id === id);
    return s?.kind === 'pipeline' && s.name !== s.label ? s.name : null;
  }

  /** Shows what one source would add to a dashboard, before it's saved. */
  preview(source: unknown): Promise<CronView> {
    const { env, services } = (source ?? {}) as Record<string, unknown>;
    return this.datadog.view({ id: 'preview', ...readDashboard({ name: 'Preview', sources: [source as CronSource], env, services }) }, '24h');
  }

  dashboards(): CronDashboard[] {
    return this.store.db.prepare('SELECT id, name, sources, tags FROM cron_dashboards ORDER BY created_at').all().map(r => ({ id: String(r.id), name: String(r.name), sources: JSON.parse(String(r.sources)), ...readTags(JSON.parse(String(r.tags ?? '{}'))) }));
  }
  /** The environment and services to look for failures in, or the usual ones until some are chosen. */
  hunted(): TagChoice {
    const row = this.store.db.prepare("SELECT value FROM settings WHERE key = 'hunt'").get() as { value: string } | undefined;
    if (row) try { return readTags(JSON.parse(row.value)); } catch { /* start again */ }
    return readTags(this.config.datadog);
  }
  saveHunted(input: unknown): TagChoice {
    const tags = readTags(input);
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('hunt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(tags));
    return tags;
  }

  saveDashboard(input: unknown, id?: string): CronDashboard {
    const d = readDashboard(input);
    if (id) {
      if (!this.store.db.prepare('UPDATE cron_dashboards SET name = ?, sources = ?, tags = ? WHERE id = ?').run(d.name, JSON.stringify(d.sources), JSON.stringify({ env: d.env, services: d.services }), id).changes) throw new AdoError('This dashboard doesn’t exist any more.');
      return { id, ...d };
    }
    const created = randomUUID().slice(0, 8);
    this.store.db.prepare('INSERT INTO cron_dashboards (id, name, sources, tags, created_at) VALUES (?,?,?,?,?)').run(created, d.name, JSON.stringify(d.sources), JSON.stringify({ env: d.env, services: d.services }), Date.now());
    return { id: created, ...d };
  }
  removeDashboard(id: string) { this.store.db.prepare('DELETE FROM cron_dashboards WHERE id = ?').run(id); }
}
