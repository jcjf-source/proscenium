import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { networkReason, type Fetcher } from './ado.ts';
import { Archive, ImportError } from './archive.ts';
import type { UpdateStatus } from '../shared/types.ts';

const REPO = 'jcjf-source/proscenium';
const CHECK_EVERY = 3 * 3_600_000, RETRY_AFTER = 10 * 60_000, SILENCE = 60_000;
const MAX_BYTES = 500 * 1024 ** 2;

export class UpdateError extends ImportError {}

interface Release { version: string; notes: string; page: string; file: { url: string; size: number; sha256: string } | null }
interface Options {
  current: string;
  /** The folder holding versions/, or null when running from the source code. */
  home: string | null;
  enabled: boolean;
  /** A version that was tried and didn't start. */
  failed?: string | null;
  fetch?: Fetcher;
  /** Closes the app so the launcher can start this version. */
  restart?: (version: string) => void;
}

const parts = (v: string) => v.match(/^(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number) ?? null;
export function isNewer(a: string, b: string) {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i !== -1 && x[i] > y[i];
}

/** Finds and installs new releases from GitHub. It never installs anything by itself. */
export class Updater {
  private readonly o: Options;
  private readonly get: Fetcher;
  private latest: Release | null = null;
  private checkedAt: number | null = null;
  private nextCheck = 0;
  private checking: Promise<void> | null = null;
  private problem: string | null = null;
  private state: UpdateStatus['state'] = 'idle';
  private received = 0;
  private error: string | null;

  constructor(options: Options) {
    this.o = options;
    this.get = options.fetch ?? fetch;
    this.error = options.failed ? `Version ${options.failed} didn’t start, so you’re back on ${options.current}. Nothing was lost.` : null;
  }

  status(): UpdateStatus {
    const { latest } = this;
    const offer = latest && isNewer(latest.version, this.o.current) ? latest : null;
    return {
      current: this.o.current, enabled: this.o.enabled, canInstall: !!this.o.home, checkedAt: this.checkedAt, problem: this.problem,
      latest: offer && { version: offer.version, notes: offer.notes, page: offer.page, size: offer.file?.size ?? null },
      state: this.state, received: this.received, error: this.error,
    };
  }

  async check(now = false): Promise<UpdateStatus> {
    if (this.o.enabled && this.state === 'idle' && (now || Date.now() >= this.nextCheck)) await (this.checking ??= this.look().finally(() => { this.checking = null; }));
    return this.status();
  }

  private async look() {
    try {
      const res = await this.get(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'proscenium' }, signal: AbortSignal.timeout(15_000) });
      if (res.status === 403 || res.status === 429) throw new UpdateError('GitHub is limiting requests from this network. Try again in an hour.');
      if (!res.ok) throw new UpdateError(`GitHub answered with HTTP ${res.status}.`);
      const r = await res.json() as { tag_name: string; body?: string; html_url: string; assets: { name: string; size: number; browser_download_url: string; digest?: string | null }[] };
      const version = r.tag_name.replace(/^v/, '');
      const asset = r.assets.find(a => a.name === `proscenium-${version}.zip`);
      const sha256 = asset?.digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1];
      const ours = `https://github.com/${REPO}/releases/`;
      this.latest = {
        version, notes: r.body ?? '', page: r.html_url.startsWith(ours) ? r.html_url : ours,
        file: asset && sha256 && asset.browser_download_url.startsWith(`${ours}download/`) ? { url: asset.browser_download_url, size: asset.size, sha256 } : null,
      };
      this.checkedAt = Date.now();
      this.problem = null;
      this.nextCheck = Date.now() + CHECK_EVERY;
    } catch (e) {
      this.problem = e instanceof UpdateError ? e.message : `Couldn’t reach GitHub: ${networkReason(e)}.`;
      this.nextCheck = Date.now() + RETRY_AFTER;
    }
  }

  /** Starts installing the latest release. Progress and failures show up in status(). */
  install() {
    const { home, current } = this.o;
    const release = this.latest;
    if (!home) throw new UpdateError('This copy runs from the source code, so it can’t replace itself.');
    if (this.state !== 'idle') throw new UpdateError('An update is already under way.');
    if (!release || !isNewer(release.version, current)) throw new UpdateError('There’s no newer version to install.');
    if (!release.file) throw new UpdateError('This release has no download that can be checked. Get it from its page instead.');
    this.state = 'downloading';
    this.received = 0;
    this.error = null;
    void this.fetchAndUnpack(home, release.version, release.file).then(() => {
      this.state = 'restarting';
      // Leave time for the page to hear about it.
      setTimeout(() => this.o.restart?.(release.version), 1500);
    }, (e: unknown) => {
      if (!(e instanceof ImportError)) console.error(e);
      this.state = 'idle';
      this.error = e instanceof ImportError ? e.message : (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'The disk is full. Free up some space, then try again.' : `The update didn’t finish: ${networkReason(e)}. You’re still on ${current}.`;
    });
  }

  private async fetchAndUnpack(home: string, version: string, file: NonNullable<Release['file']>) {
    const versions = join(home, 'versions');
    const temp = join(versions, `.new-${version}`);
    const path = join(temp, 'download.zip');
    const clear = () => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (file.size > MAX_BYTES) throw new UpdateError('This release is far bigger than it should be, so it wasn’t downloaded.');
    await clear();
    await mkdir(temp, { recursive: true });
    try {
      const silent = new AbortController();
      let timer = setTimeout(() => silent.abort(), SILENCE);
      const hash = createHash('sha256');
      try {
        const res = await this.get(file.url, { headers: { 'user-agent': 'proscenium' }, signal: silent.signal });
        if (!res.ok || !res.body) throw new UpdateError(`GitHub wouldn’t send the update (HTTP ${res.status}).`);
        const count = new Transform({
          transform: (chunk: Buffer, _enc, done) => {
            clearTimeout(timer);
            timer = setTimeout(() => silent.abort(), SILENCE);
            this.received += chunk.length;
            hash.update(chunk);
            done(this.received > file.size ? new UpdateError('The download doesn’t match the release, so it wasn’t installed.') : null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), count, createWriteStream(path));
      } finally { clearTimeout(timer); }
      if (hash.digest('hex') !== file.sha256) throw new UpdateError('The download doesn’t match the release, so it wasn’t installed. Try again.');

      this.state = 'unpacking';
      const prefix = `Proscenium/versions/${version}/`;
      const files = join(temp, 'files');
      const zip = await Archive.open(path, 'The update');
      try {
        const made = new Set<string>();
        for (const entry of zip.entries) {
          if (!entry.fileName.startsWith(prefix)) continue;
          const to = join(files, entry.fileName.slice(prefix.length));
          if (!made.has(dirname(to))) { await mkdir(dirname(to), { recursive: true }); made.add(dirname(to)); }
          await zip.extract(entry, to);
        }
      } finally { zip.close(); }
      const inside = await readFile(join(files, 'package.json'), 'utf8').then(t => (JSON.parse(t) as { version?: string }).version, () => null);
      if (inside !== version || !existsSync(join(files, 'server', 'index.ts'))) throw new UpdateError('This release isn’t packaged properly, so it wasn’t installed.');

      const final = join(versions, version);
      await rm(final, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      // Virus scanners can hold new files open for a moment.
      for (let attempt = 1; ; attempt++) {
        try { await rename(files, final); break; } catch (e) { if (attempt === 10) throw e; await sleep(attempt * 200); }
      }
    } finally { await clear().catch(() => { /* cleared next time */ }); }
  }
}
