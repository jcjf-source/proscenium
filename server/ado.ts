import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { rm } from 'node:fs/promises';
import { byteLimit, ImportError } from './archive.ts';
import type { BuildRun } from './environments.ts';
import type { StagedFile } from './ingest.ts';
import { isCloudAdo, LinkError, type AdoLink } from './links.ts';
import type { Counts, DownloadFile, PipelineArtifact, PipelineBuild } from '../shared/types.ts';

/** Azure DevOps' own application ID, which every organisation shares. */
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';

export type Fetcher = typeof fetch;
export type Az = (args: string[]) => Promise<{ ok: boolean; missing: boolean; out: string }>;

/** `az` is a .cmd on Windows, which needs a shell. Arguments here are always fixed strings. */
export const runAz: Az = args => new Promise(done => {
  const windows = process.platform === 'win32';
  execFile(windows ? `az ${args.join(' ')}` : 'az', windows ? [] : args, { shell: windows, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
    const missing = !!err && (/not recognized|not found/i.test(stderr) || (err as NodeJS.ErrnoException).code === 'ENOENT');
    done({ ok: !err, missing, out: err ? stderr.trim() : stdout.trim() });
  });
});

/** Something the reader can act on, with what to do about it. */
export class AdoError extends ImportError {
  readonly fix: string;
  constructor(message: string, fix = '') { super(message); this.fix = fix; }
}

/** A failure that may well not happen again. */
class PassingError extends AdoError {}

export function networkReason(e: unknown) {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code ?? (e as Error).name;
  if (/CERT|SELF_SIGNED|UNABLE_TO/.test(code)) return `the TLS certificate wasn’t trusted (${code})`;
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return 'the address couldn’t be found';
  if (code === 'TimeoutError') return 'it didn’t answer in time';
  return cause?.message ?? (e as Error).message;
}

/* Choosing artifacts ------------------------------------------------------ */

export interface RawArtifact { name: string; resource?: { type?: string; downloadUrl?: string; properties?: Record<string, string> } }

const NOT_TESTS = /coverage|sbom|lint|sonar|codeql/i;
const TIERS = [/blob/i, /playwright|e2e|end.?to.?end|\bui.?tests?/i, /test|report|result/i];

/** Re-running a failed job publishes a second artifact, because names can't be reused. Keep the newest of each. */
export function latestAttempts<T extends { name: string }>(artifacts: T[]): T[] {
  const best = new Map<string, { attempt: number; item: T }>();
  for (const item of artifacts) {
    const m = item.name.match(/^(.*?)[-_. ]*(?:attempt|retry|rerun)[-_. ]*(\d+)(.*)$/i);
    const key = m ? `${m[1]}|${m[3]}` : `${item.name}|`;
    const attempt = m ? Number(m[2]) : 0;
    const seen = best.get(key);
    if (!seen || attempt > seen.attempt) best.set(key, { attempt, item });
  }
  return [...best.values()].map(b => b.item);
}

/** Groups artifacts to try in order, so a big build only downloads what holds a report. */
export function rankArtifacts<T extends { name: string }>(artifacts: T[]): { likely: T[][]; rest: T[] } {
  const left = new Set(latestAttempts(artifacts));
  const likely: T[][] = [];
  for (const tier of TIERS) {
    const hits = [...left].filter(a => tier.test(a.name) && !NOT_TESTS.test(a.name));
    for (const h of hits) left.delete(h);
    if (hits.length) likely.push(hits);
  }
  return { likely, rest: [...left] };
}

/** How long to wait for a download to begin, as Azure DevOps zips it first, and then between pieces. */
const FIRST_BYTE = 5 * 60_000, SILENCE = 60_000;
const ATTEMPTS = 3;
export const readable = (n: number) => (n >= 1024 ** 3 ? `${+(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);

const sizeOf = (a: RawArtifact) => { const n = Number(a.resource?.properties?.artifactsize); return Number.isFinite(n) && n > 0 ? n : null; };

/** Runs a few at a time: Azure DevOps slows down clients that send bursts. */
export async function aFewAtATime<T>(items: T[], work: (item: T, i: number) => Promise<void>, atOnce = 6) {
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => { while (next < items.length) { const i = next++; await work(items[i], i); } }));
}

/* The client -------------------------------------------------------------- */

interface RawBuild {
  id: number; buildNumber: string; sourceBranch?: string; sourceVersion?: string; result?: string; finishTime?: string; reason?: string;
  definition?: { id?: number; name?: string }; triggerInfo?: Record<string, string>; _links?: { web?: { href?: string } };
}

export type RecentBuild = Pick<PipelineBuild, 'id' | 'number' | 'pipeline' | 'branch' | 'result' | 'finishedAt' | 'url'> & { external: string; pipelineKey: string | null; /** Null when it hasn't been looked into. */ report: boolean | null; size: number | null; tests: Counts | null };
/** How many of the newest builds to check for a report, whether or not they're new. */
const LOOK_INTO = 12;

export interface DownloadOptions {
  work: string; maxBytes: number; signal: AbortSignal;
  /** Called as each stage begins. The files keep updating as they download. */
  on: (state: 'downloading' | 'reading', files: DownloadFile[]) => void;
  moved: (bytes: number) => void;
}

export class AdoClient {
  private readonly pat: string | null;
  private readonly trusted: Set<string>;
  private readonly get: Fetcher;
  private readonly az: Az;
  private reports = new Map<string, { has: boolean; size: number | null }>();
  private totals = new Map<string, Counts | null>();
  private token: { value: Promise<string>; until: number } | null = null;

  /** `trusted` hosts are the ones named in .env. Credentials never go anywhere else, bar Microsoft's own. */
  constructor(pat: string | null, trusted: string[], deps: { fetch?: Fetcher; az?: Az } = {}) {
    this.pat = pat;
    this.trusted = new Set(trusted);
    this.get = deps.fetch ?? fetch;
    this.az = deps.az ?? runAz;
  }

  authorization(): Promise<string> {
    if (this.pat) return Promise.resolve(`Basic ${Buffer.from(`:${this.pat}`).toString('base64')}`);
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const value = this.az(['account', 'get-access-token', '--resource', ADO_RESOURCE, '--query', 'accessToken', '-o', 'tsv']).then(r => {
      if (r.ok && r.out) return `Bearer ${r.out}`;
      throw r.missing ? new AdoError('The Azure CLI isn’t installed.', 'Install it and run az login, or add an access token in Settings.') : new AdoError('The Azure CLI couldn’t get a token.', 'Run az login, then try again.');
    });
    // az tokens last about an hour. A failure isn't kept, so signing in takes effect straight away.
    this.token = { value, until: Date.now() + 30 * 60_000 };
    value.catch(() => { this.token = null; });
    return value;
  }

  allowed(host: string) { return isCloudAdo(host) || this.trusted.has(host); }

  private async request(url: string, accept: string, signal: AbortSignal, redirect: RequestRedirect) {
    const { protocol, hostname, host } = new URL(url);
    if (!this.allowed(hostname) || (protocol !== 'https:' && hostname !== 'localhost' && hostname !== '127.0.0.1')) throw new AdoError(`${host} isn’t an Azure DevOps address this app is set up to use.`, 'For your own server, add its link in Settings.');
    const authorization = await this.authorization();
    try {
      return await this.get(url, { headers: { authorization, accept }, redirect, signal });
    } catch (e) {
      throw new PassingError(`Couldn’t reach ${host}: ${networkReason(e)}.`, 'Check the link. Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 in your shell before starting the app.');
    }
  }

  private async json<T>(url: string): Promise<T> {
    const res = await this.request(url, 'application/json', AbortSignal.timeout(30_000), 'manual');
    // A rejected sign-in answers with a login page or a redirect to one, rather than a plain 401.
    if (res.status === 200 && res.headers.get('content-type')?.includes('json')) return await res.json() as T;
    if (res.status === 404) throw new AdoError('Not found, or you don’t have access to it.', 'Check the link, and that your account can open it.');
    if (res.status === 429 || res.status >= 500) throw new AdoError(`Azure DevOps is having trouble (HTTP ${res.status}).`, 'Try again in a minute.');
    throw new AdoError(`Azure DevOps refused the sign-in (HTTP ${res.status}).`, this.pat ? 'Check that ADO_PAT hasn’t expired and can read Build and Code.' : 'Run az login with an account that can open this project.');
  }

  private api(link: AdoLink, path: string, query: Record<string, string> = {}) {
    return `${link.base}/${encodeURIComponent(link.project)}/_apis/${path}?${new URLSearchParams({ ...query, 'api-version': '7.1' })}`;
  }

  /** Confirms the link can be opened, and says what it points at. */
  async describe(link: AdoLink): Promise<string> {
    const { target } = link;
    if (target.kind === 'pipeline') return `Pipeline ${(await this.json<{ name: string }>(this.api(link, `build/definitions/${target.id}`))).name}`;
    if (target.kind === 'build') { const b = await this.json<RawBuild>(this.api(link, `build/builds/${target.id}`)); return `Build ${b.definition?.name ?? ''} ${b.buildNumber}`; }
    if (target.kind === 'repo') return `Repository ${(await this.json<{ name: string }>(this.api(link, `git/repositories/${encodeURIComponent(target.name)}`))).name}`;
    await this.json(this.api(link, 'build/builds', { $top: '1' }));
    return target.kind === 'pull' ? `Pull request ${target.id}` : `Project ${link.project}`;
  }

  private async rawBuilds(link: AdoLink): Promise<RawBuild[]> {
    const { target } = link;
    if (target.kind === 'build') return [await this.json<RawBuild>(this.api(link, `build/builds/${target.id}`))];
    const query: Record<string, string> = { statusFilter: 'completed', queryOrder: 'finishTimeDescending', $top: target.kind === 'project' ? '40' : '20' };
    if (target.kind === 'pipeline') query.definitions = String(target.id);
    if (target.kind === 'pull') query.branchName = `refs/pull/${target.id}/merge`;
    if (target.kind === 'repo') {
      query.repositoryId = await this.repoId(link, target.name);
      query.repositoryType = 'TfsGit';
    }
    return (await this.json<{ value: RawBuild[] }>(this.api(link, 'build/builds', query))).value;
  }

  private async artifacts(link: AdoLink, build: number) {
    return (await this.json<{ value: RawArtifact[] }>(this.api(link, `build/builds/${build}/artifacts`))).value;
  }

  private async text(url: string): Promise<string> {
    const res = await this.request(url, 'text/plain', AbortSignal.timeout(20_000), 'manual');
    if (res.status !== 200 || res.headers.get('content-type')?.includes('html')) throw new AdoError('That log couldn’t be read.');
    const text = await res.text();
    // Servers can answer in JSON whatever was asked for.
    if (/^\s*\{/.test(text)) try { const { value } = JSON.parse(text) as { value?: unknown }; if (Array.isArray(value)) return value.join('\n'); } catch { /* it's just text */ }
    return text.slice(0, 2_000_000);
  }

  /** How a build ran its tests: its pipeline, what it was started with, and the start of the logs that might show the command. */
  async howItRan(link: AdoLink, build: number): Promise<BuildRun> {
    const b = await this.json<RawBuild & { definition?: { id?: number }; parameters?: string; templateParameters?: Record<string, unknown> }>(this.api(link, `build/builds/${build}`));
    const [definition, timeline] = await Promise.all([
      b.definition?.id ? this.json<{ process?: { yamlFilename?: string }; variables?: Record<string, { value?: string; isSecret?: boolean }> }>(this.api(link, `build/definitions/${b.definition.id}`)).catch(() => null) : null,
      this.json<{ records?: { type?: string; name?: string; log?: { id: number } | null }[] }>(this.api(link, `build/builds/${build}/timeline`)).catch(() => null),
    ]);
    const log = (id: number, lines: number) => this.text(this.api(link, `build/builds/${build}/logs/${id}`, { startLine: '1', endLine: String(lines) })).catch(() => '');
    const rank = (name = '') => (/playwright|e2e/i.test(name) ? 0 : /test/i.test(name) ? 1 : 2);
    const steps = (timeline?.records ?? []).filter(r => r.type === 'Task' && r.log && !/^(?:initiali[sz]e|checkout|post-job|finali[sz]e|publish|download)/i.test(r.name ?? '')).sort((x, y) => rank(x.name) - rank(y.name)).slice(0, 12);
    const logs: string[] = new Array(steps.length);
    // Azure DevOps often keeps the whole pipeline, with its templates filled in, as the first log.
    const [first] = await Promise.all([log(1, 20_000), aFewAtATime(steps, async (s, i) => { logs[i] = await log(s.log!.id, 200); }, 4)]);
    const started = (() => { try { const p: unknown = JSON.parse(b.parameters ?? '{}'); return p && typeof p === 'object' ? Object.entries(p).filter((e): e is [string, string] => typeof e[1] === 'string') : []; } catch { return []; } })();
    return {
      yamlPath: definition?.process?.yamlFilename ?? null, parameters: b.templateParameters ?? {}, logs,
      variables: { ...Object.fromEntries(Object.entries(definition?.variables ?? {}).filter(([, v]) => !v.isSecret && typeof v.value === 'string').map(([k, v]) => [k, v.value!])), ...Object.fromEntries(started) },
      expanded: /^(?:stages|jobs|steps):/m.test(first) && /^\s*- (?:script|bash|pwsh|powershell|task|stage|job):/m.test(first) ? first : null,
    };
  }

  externalId(link: AdoLink, build: number) { return `${link.base}/${link.project}/${build}`.toLowerCase(); }

  private toBuild(link: AdoLink, b: RawBuild): Omit<PipelineBuild, 'artifacts' | 'hasReport' | 'runId' | 'isNew'> & { /** Which pipeline it belongs to, whichever link it was found by. */ pipelineKey: string | null } {
    const pr = b.triggerInfo?.['pr.number'] ?? b.sourceBranch?.match(/^refs\/pull\/(\d+)\//)?.[1] ?? null;
    return {
      pipelineKey: b.definition?.id ? `${link.base}/${link.project}/pipeline ${b.definition.id}`.toLowerCase() : null,
      id: b.id, number: b.buildNumber, pipeline: b.definition?.name ?? 'Pipeline', result: b.result ?? 'unknown', commit: b.sourceVersion ?? null,
      branch: (pr && b.triggerInfo?.['pr.sourceBranch']?.replace(/^refs\/heads\//, '')) || (pr ? `PR ${pr}` : b.sourceBranch?.replace(/^refs\/(heads|tags)\//, '') ?? null),
      finishedAt: b.finishTime ? Date.parse(b.finishTime) : null,
      url: b._links?.web?.href?.startsWith('https://') ? b._links.web.href : `${link.base}/${encodeURIComponent(link.project)}/_build/results?buildId=${b.id}`,
    };
  }

  /** The pipelines a project or repository has, most recently run first. */
  async pipelines(link: AdoLink): Promise<{ id: number; name: string; folder: string | null; lastRun: number | null }[]> {
    const query: Record<string, string> = { $top: '1000', includeLatestBuilds: 'true' };
    if (link.target.kind === 'repo') Object.assign(query, { repositoryId: await this.repoId(link, link.target.name), repositoryType: 'TfsGit' });
    const { value } = await this.json<{ value: { id: number; name: string; path?: string; latestCompletedBuild?: RawBuild; latestBuild?: RawBuild }[] }>(this.api(link, 'build/definitions', query));
    return value.map(d => {
      const at = Date.parse(d.latestCompletedBuild?.finishTime ?? d.latestBuild?.finishTime ?? '');
      return { id: d.id, name: d.name, folder: d.path?.replace(/^\\+|\\+$/g, '').replaceAll('\\', '/') || null, lastRun: Number.isFinite(at) ? at : null };
    }).sort((a, b) => (b.lastRun ?? 0) - (a.lastRun ?? 0) || a.name.localeCompare(b.name));
  }

  private async repoId(link: AdoLink, name: string) { return (await this.json<{ id: string }>(this.api(link, `git/repositories/${encodeURIComponent(name)}`))).id; }

  /** Recent finished builds, and whether each looks like it holds a test report. */
  async builds(link: AdoLink, maxBytes: number): Promise<Omit<PipelineBuild, 'runId' | 'isNew'>[]> {
    const raw = await this.rawBuilds(link);
    const out: Omit<PipelineBuild, 'runId' | 'isNew'>[] = new Array(raw.length);
    await aFewAtATime(raw, async (b, i) => {
      const list = await this.artifacts(link, b.id).catch((e: unknown) => { if (raw.length === 1) throw e; return [] as RawArtifact[]; });
      const { likely } = rankArtifacts(list);
      const wanted = new Set(likely[0]?.map(a => a.name));
      out[i] = { ...this.toBuild(link, b), hasReport: likely.length > 0, artifacts: list.map((a): PipelineArtifact => ({ name: a.name, size: sizeOf(a), wanted: wanted.has(a.name), tooBig: (sizeOf(a) ?? 0) > maxBytes })) };
    });
    return out;
  }

  /**
   * Recent finished builds, newest first. The newest few, and any that finished after `since`, are checked for a report.
   * Each build is only looked into once, so this is cheap to repeat.
   */
  async recent(link: AdoLink, since: number): Promise<RecentBuild[]> {
    const raw = await this.rawBuilds(link);
    const out: RecentBuild[] = new Array(raw.length);
    await aFewAtATime(raw, async (b, i) => {
      const { id, number, pipeline, branch, result, finishedAt, url, pipelineKey } = this.toBuild(link, b);
      const external = this.externalId(link, id);
      let found = this.reports.get(external);
      if (!found && (i < LOOK_INTO || (finishedAt ?? 0) > since)) {
        const list = await this.artifacts(link, id).catch(() => null);
        if (list) {
          const { likely } = rankArtifacts(list);
          const sizes = (likely[0] ?? []).map(sizeOf);
          found = { has: likely.length > 0, size: sizes.length && sizes.every(n => n !== null) ? sizes.reduce((sum, n) => sum + n, 0) : null };
          this.reports.set(external, found);
        }
      }
      // Passing builds count too, or the overall pass rate would only be made up of the bad ones.
      const finished = i < LOOK_INTO && ['succeeded', 'failed', 'partiallySucceeded'].includes(result);
      if (finished && !this.totals.has(external)) await this.testTotals(link, id).then(t => this.totals.set(external, t), () => { /* asks again next time */ });
      out[i] = { external, pipelineKey, id, number, pipeline, branch, result, finishedAt, url, report: found?.has ?? null, size: found?.size ?? null, tests: this.totals.get(external) ?? null };
    });
    return out.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  }

  /** How many tests passed and failed, when the pipeline publishes its results to Azure DevOps. */
  private async testTotals(link: AdoLink, build: number): Promise<Counts | null> {
    type TestRun = { totalTests?: number; passedTests?: number; unanalyzedTests?: number; notApplicableTests?: number; runStatistics?: { outcome?: string; count?: number }[] };
    const { value } = await this.json<{ value: TestRun[] }>(this.api(link, 'test/runs', { buildUri: `vstfs:///Build/Build/${build}`, includeRunDetails: 'true' }));
    const sum = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
    for (const r of value) {
      const of = (...names: string[]) => (r.runStatistics ?? []).reduce((n, s) => n + (names.includes(s.outcome?.toLowerCase() ?? '') ? s.count ?? 0 : 0), 0);
      // Failures someone has looked into stop counting as unanalysed, so the full breakdown is better when it's there.
      const passed = r.runStatistics?.length ? of('passed') : r.passedTests ?? 0;
      const failed = r.runStatistics?.length ? of('failed', 'error', 'aborted', 'timeout') : r.unanalyzedTests ?? 0;
      sum.passed += passed;
      sum.failed += failed;
      sum.skipped += Math.max(0, (r.totalTests ?? 0) - passed - failed);
    }
    return sum.passed + sum.failed ? sum : null;
  }

  /** Downloads one artifact, starting again if the connection drops. There's no overall time limit, only one on silence. */
  private async fetchFile(a: RawArtifact, file: DownloadFile, path: string, { maxBytes, signal, moved }: DownloadOptions) {
    for (let attempt = 1; ; attempt++) {
      const stalled = new AbortController();
      let timer = setTimeout(() => stalled.abort(), FIRST_BYTE);
      const either = AbortSignal.any([signal, stalled.signal]);
      try {
        file.received = 0;
        file.state = 'active';
        const res = await this.request(a.resource!.downloadUrl!, 'application/zip', either, 'follow');
        if (res.status === 429 || res.status >= 500) { await res.body?.cancel(); throw new PassingError(`Azure DevOps answered with HTTP ${res.status}.`); }
        if (!res.ok || !res.body || res.headers.get('content-type')?.includes('text/html')) throw new AdoError(`The artifact ${a.name} couldn’t be downloaded (HTTP ${res.status}).`, 'Check that your account can download artifacts from this pipeline.');
        const length = Number(res.headers.get('content-length'));
        if (length && !res.headers.get('content-encoding')) { file.total = length; file.exact = true; }
        const limit = byteLimit(maxBytes, `The artifact ${a.name} is over the ${readable(maxBytes)} limit. Raise PROSCENIUM_MAX_UPLOAD_MB in .env to import it.`);
        limit.on('data', (chunk: Buffer) => {
          file.received += chunk.length;
          moved(chunk.length);
          clearTimeout(timer);
          timer = setTimeout(() => stalled.abort(), SILENCE);
        });
        await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), limit, createWriteStream(path), { signal: either });
        Object.assign(file, { total: file.received, exact: true, state: 'done' });
        return;
      } catch (e) {
        if (signal.aborted) throw signal.reason;
        if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw new AdoError('The disk is full, so the download couldn’t be saved.', 'Free up some space, then try again.');
        if (e instanceof ImportError && !(e instanceof PassingError)) throw e;
        if (attempt === ATTEMPTS) throw new AdoError(`${a.name} didn’t download after ${ATTEMPTS} tries: ${stalled.signal.aborted ? 'the connection went quiet' : e instanceof PassingError ? e.message.replace(/\.$/, '') : networkReason(e)}.`, 'Check your connection or VPN, then try again.');
        file.state = 'retrying';
      } finally { clearTimeout(timer); }
      await sleep(attempt * 1000, undefined, { signal }).catch(() => { throw signal.reason; });
    }
  }

  /**
   * Downloads the artifacts most likely to hold a report and hands them to `use`.
   * If they turn out not to, moves on to the next most likely group.
   */
  async download<T>(link: AdoLink, buildId: number, options: DownloadOptions,
    use: (files: StagedFile[], build: ReturnType<AdoClient['toBuild']>, warnings: string[]) => Promise<T>, isEmpty: (e: unknown) => boolean): Promise<T> {
    const { work, maxBytes, signal, on } = options;
    const [raw, all] = await Promise.all([this.json<RawBuild>(this.api(link, `build/builds/${buildId}`)), this.artifacts(link, buildId)]);
    const build = this.toBuild(link, raw);
    if (!all.length) throw new AdoError('This build has no artifacts. They may have been deleted by the retention policy.');
    const tooBig: string[] = [];
    const usable = all.filter(a => {
      if (!a.resource?.downloadUrl || a.resource.type === 'FilePath') return false;
      if ((sizeOf(a) ?? 0) > maxBytes) { tooBig.push(`${a.name} (${readable(sizeOf(a)!)})`); return false; }
      return true;
    });
    const skipped = tooBig.length ? `Skipped ${tooBig.join(', ')}: over the ${readable(maxBytes)} limit set by PROSCENIUM_MAX_UPLOAD_MB.` : null;
    const { likely, rest } = rankArtifacts(usable);
    // With nothing promising by name, look in the rest rather than giving up.
    for (const group of [...likely, ...(rest.length ? [rest] : [])]) {
      signal.throwIfAborted();
      const files = group.map((a): DownloadFile => ({ name: a.name, received: 0, total: sizeOf(a), exact: false, state: 'waiting' }));
      const staged = group.map((a): StagedFile => ({ path: join(work, randomUUID()), name: `${a.name}.zip` }));
      on('downloading', files);
      // If one fails for good, stop the others too, and wait for them to let go of their files.
      const failed = new AbortController();
      let reason: unknown = null;
      await aFewAtATime(group, async (a, i) => {
        if (failed.signal.aborted) return;
        try { await this.fetchFile(a, files[i], staged[i].path, { ...options, signal: AbortSignal.any([signal, failed.signal]) }); } catch (e) { reason ??= e; failed.abort(); }
      }, 3);
      signal.throwIfAborted();
      if (reason) throw reason;
      on('reading', files);
      try { return await use(staged, build, skipped ? [skipped] : []); } catch (e) { if (!isEmpty(e)) throw e; }
      for (const f of staged) await rm(f.path, { force: true });
    }
    if (skipped) throw new AdoError(`No Playwright report was found. ${skipped}`, 'Raise the limit in Settings, then import it again.');
    throw new AdoError(`None of this build’s ${all.length} artifacts contain a Playwright report.`, 'Publish the blob, HTML or JSON report as a pipeline artifact.');
  }
}

export { LinkError };
