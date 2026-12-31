import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { commitUrl, fileUrl, parseRepo, type RepoTarget } from './links.ts';
import type { RepoCommit, TestSource } from '../shared/types.ts';

export class RepoError extends Error {}

interface Point { rev: string; basis: 'commit' | 'date' | 'latest' }
export interface RunRef { id: string; name: string; startedAt: number; branch: string | null; commit: string | null }

const REFRESH = 5 * 60_000;
const SHA = /^[0-9a-f]{7,64}$/i;

/** The test automation repository. It is only ever read: remote ones are kept as a bare copy in the data folder. */
export class TestRepo {
  readonly target: RepoTarget;
  private readonly dir: string;
  private readonly authorization: () => Promise<string>;
  private preparing: Promise<void> | null = null;
  private fetchedAt = 0;
  private web: { web: string; host: string } | null;
  private files = new Map<string, string[]>();

  constructor(target: RepoTarget, dataDir: string, authorization: () => Promise<string>) {
    this.target = target;
    this.authorization = authorization;
    this.web = target.kind === 'remote' ? target : null;
    this.dir = target.kind === 'local'
      ? resolve(target.path.replace(/^~(?=[\\/])/, homedir()))
      : join(dataDir, 'repos', `${createHash('sha1').update(target.clone).digest('hex').slice(0, 16)}.git`);
  }

  private async git(args: string[], options: { cwd?: string; timeout?: number; auth?: boolean } = {}): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
    if (options.auth && this.target.kind === 'remote' && this.target.host === 'ado') {
      // Through the environment, so the credential never shows in the process list or on disk.
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${new URL(this.target.clone).origin}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: ${await this.authorization()}` });
    }
    return new Promise((done, fail) => {
      execFile('git', args, { cwd: options.cwd ?? this.dir, env, timeout: options.timeout ?? 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (!err) return done(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && existsSync(options.cwd ?? this.dir)) return fail(new RepoError('Git isn’t installed, or isn’t on the PATH.'));
        if (/Authentication failed|could not read Username|403|401|TF401019/i.test(stderr)) return fail(new RepoError('Git wasn’t allowed to read the repository. Check that your account has access to it.'));
        if (/not found|does not exist/i.test(stderr) && options.auth) return fail(new RepoError('The repository wasn’t found, or you don’t have access to it.'));
        fail(new RepoError(stderr.trim().split('\n').pop()?.replace(/^(fatal|error): /, '') || err.message));
      });
    });
  }

  /** Makes sure there's a copy no more than a few minutes old. */
  ready(): Promise<void> {
    if (this.fetchedAt > Date.now() - REFRESH) return Promise.resolve();
    this.preparing ??= this.prepare().finally(() => { this.preparing = null; });
    return this.preparing;
  }

  private async prepare() {
    const { target } = this;
    if (target.kind === 'local') {
      if (!existsSync(this.dir)) throw new RepoError(`The folder ${this.dir} doesn’t exist.`);
      await this.git(['rev-parse', '--git-dir']).catch(e => { throw e instanceof RepoError && /not a git/i.test(e.message) ? new RepoError(`${this.dir} isn’t a git repository.`) : e; });
      const origin = await this.git(['config', '--get', 'remote.origin.url']).catch(() => '');
      if (origin.trim()) try { const t = parseRepo(origin.trim()); if (t.kind === 'remote') this.web = t; } catch { /* links are a bonus */ }
    } else if (existsSync(this.dir)) {
      await this.git(['fetch', '--prune', '--quiet', 'origin', '+refs/heads/*:refs/heads/*'], { timeout: 180_000, auth: true });
    } else {
      const parent = join(this.dir, '..');
      await mkdir(parent, { recursive: true });
      const temp = `${this.dir}.${randomUUID().slice(0, 8)}`;
      try {
        await this.git(['clone', '--bare', '--quiet', '--', target.clone, temp], { cwd: parent, timeout: 600_000, auth: true });
        await rename(temp, this.dir);
      } catch (e) { await rm(temp, { recursive: true, force: true }); throw e; }
    }
    this.files.clear();
    this.fetchedAt = Date.now();
  }

  /** Confirms the repository can be read, without copying it. */
  async check(): Promise<string> {
    if (this.target.kind === 'local') { await this.ready(); return `Reading ${this.dir}`; }
    await this.git(['ls-remote', '--quiet', '--', this.target.clone, 'HEAD'], { cwd: homedir(), timeout: 30_000, auth: true });
    return `${this.target.web} can be read.`;
  }

  private async has(rev: string) { return this.git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).then(s => s.trim(), () => null); }

  /** The state of the repo when a run happened. Prefers the recorded commit, which may belong to a different repo. */
  private async at(run: RunRef): Promise<Point> {
    if (run.commit && SHA.test(run.commit)) { const rev = await this.has(run.commit); if (rev) return { rev, basis: 'commit' }; }
    const branch = run.branch && await this.has(`refs/heads/${run.branch}`);
    const tip = branch || await this.has('HEAD');
    if (!tip) throw new RepoError('The repository has no commits.');
    const before = (await this.git(['rev-list', '-1', `--before=${new Date(run.startedAt).toISOString()}`, tip])).trim();
    return before ? { rev: before, basis: 'date' } : { rev: tip, basis: 'latest' };
  }

  private async list(rev: string) {
    let files = this.files.get(rev);
    if (!files) {
      files = (await this.git(['ls-tree', '-r', '--name-only', '-z', rev])).split('\0').filter(Boolean);
      if (this.files.size > 20) this.files.clear();
      this.files.set(rev, files);
    }
    return files;
  }

  private async log(range: string, path: string, limit: number): Promise<RepoCommit[]> {
    const out = await this.git(['log', `-${limit}`, '--format=%H%x1f%an%x1f%cI%x1f%s%x1e', range, '--', path]);
    return out.split('\x1e').map(r => r.trim()).filter(Boolean).map(r => {
      const [sha, author, date, subject] = r.split('\x1f');
      return { sha: sha.slice(0, 8), author, date: Date.parse(date), subject, url: this.web && commitUrl(this.web, sha) };
    });
  }

  async source(test: { file: string; line: number; title: string }, run: RunRef, lastPass: RunRef | null): Promise<TestSource> {
    await this.ready();
    const now = await this.at(run);
    // Reports record paths relative to the test folder, so match on the end of the path.
    const matches = (await this.list(now.rev)).filter(p => p === test.file || p.endsWith(`/${test.file}`));
    const read = await Promise.all(matches.slice(0, 20).map(async path => ({ path, lines: (await this.git(['show', `${now.rev}:${path}`])).replace(/\r/g, '').split('\n') })));
    const titled = read.filter(f => f.lines.some(l => l.includes(test.title)));
    const placed = (titled.length ? titled : read).filter(f => /\b(test|it|describe|setup)\b|\(/.test(f.lines[test.line - 1] ?? ''));
    const best = placed.length ? placed : titled.length ? titled : read;
    if (!best.length) return { status: 'missing', message: `${test.file} isn’t in the test repository.` };
    if (best.length > 1) return { status: 'missing', message: `The test repository has ${best.length} files that could be ${test.file}, so it isn’t clear which one this is.` };

    const { path, lines } = best[0];
    const start = Math.min(Math.max(test.line, 1), lines.length);
    const indent = lines[start - 1].match(/^\s*/)![0];
    let end = lines.findIndex((l, i) => i >= start && l.startsWith(`${indent}}`));
    if (end === -1 || end - start > 60) end = Math.min(lines.length - 1, start + 20);

    let since: Extract<TestSource, { status: 'ok' }>['since'] = null;
    if (lastPass && now.basis !== 'latest') {
      const then = await this.at(lastPass);
      if (then.basis !== 'latest') {
        const range = `${then.rev}..${now.rev}`;
        const [file, total] = await Promise.all([this.log(range, path, 10), this.git(['rev-list', '--count', range])]);
        since = { runId: lastPass.id, runName: lastPass.name, file, total: Number(total.trim()), exact: then.basis === 'commit' && now.basis === 'commit' };
      }
    }
    return {
      status: 'ok', path, url: this.web && fileUrl(this.web, now.rev, path, start), revision: now.rev.slice(0, 8), basis: now.basis,
      line: start, code: lines.slice(start - 1, end + 1), commits: await this.log(now.rev, path, 5), since,
    };
  }
}
