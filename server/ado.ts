import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { byteLimit, ImportError } from './archive.ts';
import type { StagedFile } from './ingest.ts';
import { isCloudAdo, LinkError, type AdoLink } from './links.ts';
import type { PipelineArtifact, PipelineBuild } from '../shared/types.ts';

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

const sizeOf = (a: RawArtifact) => { const n = Number(a.resource?.properties?.artifactsize); return Number.isFinite(n) && n > 0 ? n : null; };

/* The client -------------------------------------------------------------- */

interface RawBuild {
  id: number; buildNumber: string; sourceBranch?: string; sourceVersion?: string; result?: string; finishTime?: string; reason?: string;
  definition?: { name?: string }; triggerInfo?: Record<string, string>; _links?: { web?: { href?: string } };
}

export class AdoClient {
  private readonly pat: string | null;
  private readonly trusted: Set<string>;
  private readonly get: Fetcher;
  private readonly az: Az;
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
      throw r.missing ? new AdoError('The Azure CLI isn’t installed.', 'Install it and run az login, or set ADO_PAT in .env.') : new AdoError('The Azure CLI couldn’t get a token.', 'Run az login, then try again.');
    });
    // az tokens last about an hour. A failure isn't kept, so signing in takes effect straight away.
    this.token = { value, until: Date.now() + 30 * 60_000 };
    value.catch(() => { this.token = null; });
    return value;
  }

  allowed(host: string) { return isCloudAdo(host) || this.trusted.has(host); }

  private async request(url: string, accept: string, timeout: number, redirect: RequestRedirect) {
    const { protocol, hostname, host } = new URL(url);
    if (!this.allowed(hostname) || (protocol !== 'https:' && hostname !== 'localhost' && hostname !== '127.0.0.1')) throw new AdoError(`${host} isn’t an Azure DevOps address this app is set up to use.`, 'For your own server, add its link to ADO_LINKS in .env.');
    const authorization = await this.authorization();
    try {
      return await this.get(url, { headers: { authorization, accept }, redirect, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      throw new AdoError(`Couldn’t reach ${host}: ${networkReason(e)}.`, 'Check the link. Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 in your shell before starting the app.');
    }
  }

  private async json<T>(url: string): Promise<T> {
    const res = await this.request(url, 'application/json', 30_000, 'manual');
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
      query.repositoryId = (await this.json<{ id: string }>(this.api(link, `git/repositories/${encodeURIComponent(target.name)}`))).id;
      query.repositoryType = 'TfsGit';
    }
    return (await this.json<{ value: RawBuild[] }>(this.api(link, 'build/builds', query))).value;
  }

  private async artifacts(link: AdoLink, build: number) {
    return (await this.json<{ value: RawArtifact[] }>(this.api(link, `build/builds/${build}/artifacts`))).value;
  }

  externalId(link: AdoLink, build: number) { return `${link.base}/${link.project}/${build}`.toLowerCase(); }

  private toBuild(link: AdoLink, b: RawBuild): Omit<PipelineBuild, 'artifacts' | 'hasReport' | 'runId' | 'busy'> {
    const pr = b.triggerInfo?.['pr.number'] ?? b.sourceBranch?.match(/^refs\/pull\/(\d+)\//)?.[1] ?? null;
    return {
      id: b.id, number: b.buildNumber, pipeline: b.definition?.name ?? 'Pipeline', result: b.result ?? 'unknown', commit: b.sourceVersion ?? null,
      branch: (pr && b.triggerInfo?.['pr.sourceBranch']?.replace(/^refs\/heads\//, '')) || (pr ? `PR ${pr}` : b.sourceBranch?.replace(/^refs\/(heads|tags)\//, '') ?? null),
      finishedAt: b.finishTime ? Date.parse(b.finishTime) : null,
      url: b._links?.web?.href?.startsWith('https://') ? b._links.web.href : `${link.base}/${encodeURIComponent(link.project)}/_build/results?buildId=${b.id}`,
    };
  }

  /** Recent finished builds, and whether each looks like it holds a test report. */
  async builds(link: AdoLink): Promise<Omit<PipelineBuild, 'runId' | 'busy'>[]> {
    const raw = await this.rawBuilds(link);
    const out: Omit<PipelineBuild, 'runId' | 'busy'>[] = new Array(raw.length);
    let next = 0;
    // A few at a time: Azure DevOps slows down clients that send bursts.
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (next < raw.length) {
        const i = next++;
        const list = await this.artifacts(link, raw[i].id).catch((e: unknown) => { if (raw.length === 1) throw e; return [] as RawArtifact[]; });
        const { likely } = rankArtifacts(list);
        const wanted = new Set(likely[0]?.map(a => a.name));
        out[i] = { ...this.toBuild(link, raw[i]), hasReport: likely.length > 0, artifacts: list.map((a): PipelineArtifact => ({ name: a.name, size: sizeOf(a), wanted: wanted.has(a.name) })) };
      }
    }));
    return out;
  }

  /**
   * Downloads the artifacts most likely to hold a report and hands them to `use`.
   * If they turn out not to, moves on to the next most likely group.
   */
  async download<T>(link: AdoLink, buildId: number, work: string, maxBytes: number, progress: (text: string, fraction: number | null) => void,
    use: (files: StagedFile[], build: ReturnType<AdoClient['toBuild']>, warnings: string[]) => Promise<T>, isEmpty: (e: unknown) => boolean): Promise<T> {
    progress('Looking for reports', null);
    const [raw, all] = await Promise.all([this.json<RawBuild>(this.api(link, `build/builds/${buildId}`)), this.artifacts(link, buildId)]);
    const build = this.toBuild(link, raw);
    if (!all.length) throw new AdoError('This build has no artifacts. They may have been deleted by the retention policy.');
    const warnings: string[] = [];
    const usable = all.filter(a => {
      const size = sizeOf(a);
      if (!a.resource?.downloadUrl || a.resource.type === 'FilePath') return false;
      if (size && size > maxBytes) { warnings.push(`Skipped the artifact ${a.name}: it’s over the ${Math.round(maxBytes / 1024 ** 2)} MB limit set by PROSCENIUM_MAX_UPLOAD_MB.`); return false; }
      return true;
    });
    const { likely, rest } = rankArtifacts(usable);
    // With nothing promising by name, look in the rest rather than giving up.
    for (const group of [...likely, ...(rest.length ? [rest] : [])]) {
      const files: StagedFile[] = [];
      for (const [i, a] of group.entries()) {
        const label = `Downloading ${a.name}${group.length > 1 ? ` (${i + 1} of ${group.length})` : ''}`;
        progress(label, null);
        const res = await this.request(a.resource!.downloadUrl!, 'application/zip', 30 * 60_000, 'follow');
        if (!res.ok || !res.body || res.headers.get('content-type')?.includes('text/html')) throw new AdoError(`The artifact ${a.name} couldn’t be downloaded (HTTP ${res.status}).`, 'Check that your account can download artifacts from this pipeline.');
        const total = Number(res.headers.get('content-length')) || sizeOf(a);
        const path = join(work, randomUUID());
        const limit = byteLimit(maxBytes, `The artifact ${a.name} is over the ${Math.round(maxBytes / 1024 ** 2)} MB limit. Raise PROSCENIUM_MAX_UPLOAD_MB in .env to import it.`);
        let done = 0, told = 0;
        limit.on('data', (chunk: Buffer) => { done += chunk.length; if (Date.now() - told > 250) { told = Date.now(); progress(label, total ? Math.min(1, done / total) : null); } });
        await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), limit, createWriteStream(path));
        files.push({ path, name: `${a.name}.zip` });
      }
      progress('Reading the report', null);
      try { return await use(files, build, warnings); } catch (e) { if (!isEmpty(e)) throw e; }
    }
    throw new AdoError(`None of this build’s ${all.length} artifacts contain a Playwright report.`, 'Publish the blob, HTML or JSON report as a pipeline artifact.');
  }
}

export { LinkError };
