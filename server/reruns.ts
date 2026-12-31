import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ImportError } from './archive.ts';
import type { Store } from './ingest.ts';
import { parseRepo, splitList } from './links.ts';
import { redact, stripAnsi } from './text.ts';
import { traceHosts } from './traffic.ts';
import type { Check, Outcome, RerunResult, RerunView } from '../shared/types.ts';

export class RerunError extends Error {}

/** An environment tests may be rerun against. Comes only from .env, so one that isn't listed there can't be reached. */
export interface RerunEnvironment { id: string; name: string; hosts: string[]; set: Record<string, string> }
export interface RerunConfig { folder: string | null; environments: RerunEnvironment[]; /** The variables tests start with: this computer's own, without Proscenium's settings. */ base: Record<string, string | undefined> }

const MOST = 20, LIMIT = 30 * 60_000, KEEP = 5;

const hostOf = (address: string) => URL.parse(/^https?:\/\//i.test(address) ? address : `https://${address}`)?.host ?? null;

/** Reads RERUN_1_NAME, RERUN_1_URL and RERUN_1_SET_ANYTHING. */
export function readEnvironments(env: Record<string, string | undefined>): RerunEnvironment[] {
  return Array.from({ length: MOST }, (_, i) => String(i + 1)).flatMap(id => {
    const prefix = `RERUN_${id}_SET_`;
    const set = Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith(prefix) && k.length > prefix.length && v).map(([k, v]) => [k.slice(prefix.length), v!]));
    const hosts = splitList(env[`RERUN_${id}_URL`]?.trim() || null).map(hostOf).filter(h => h !== null);
    const name = env[`RERUN_${id}_NAME`]?.trim();
    return name || hosts.length || Object.keys(set).length ? [{ id, name: name || hosts[0] || `Environment ${id}`, hosts, set }] : [];
  });
}

/** Where the tests are checked out: its own setting, or TEST_REPO when that's a folder. */
export function rerunFolder(own: string | null, repo: string | null, home: string): string | null {
  const local = (path: string) => resolve(home, path.replace(/^~(?=[\\/])/, homedir()));
  if (own) return local(own);
  try { const target = repo ? parseRepo(repo) : null; return target?.kind === 'local' ? local(target.path) : null; } catch { return null; }
}

interface Project { folder: string; config: string; cli: string; version: string }

/** Finds the Playwright config, which may be in a subfolder, and the Playwright installed beside it. */
async function findProject(root: string): Promise<Project> {
  if (!existsSync(root)) throw new RerunError(`The folder ${root} doesn’t exist.`);
  const isConfig = (name: string) => /^playwright\.config\.[cm]?[jt]s$/.test(name);
  const look = async (dir: string, depth: number): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const here = entries.find(e => e.isFile() && isConfig(e.name));
    if (here) return [join(dir, here.name)];
    if (depth === 0) return [];
    return (await Promise.all(entries.filter(e => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')).map(e => look(join(dir, e.name), depth - 1)))).flat();
  };
  const configs = await look(root, 2);
  if (!configs.length) throw new RerunError(`There’s no Playwright config file in ${root}. Set RERUN_FOLDER in .env to the folder that has it.`);
  if (configs.length > 1) throw new RerunError(`${root} has ${configs.length} Playwright config files. Set RERUN_FOLDER in .env to the folder of the one to use.`);
  const folder = dirname(configs[0]);
  const require = createRequire(join(folder, 'package.json'));
  for (const name of ['@playwright/test', 'playwright']) {
    try {
      const manifest = require.resolve(`${name}/package.json`);
      return { folder, config: configs[0], cli: join(dirname(manifest), 'cli.js'), version: JSON.parse(await readFile(manifest, 'utf8')).version };
    } catch { /* try the other */ }
  }
  throw new RerunError(`Playwright isn’t installed in ${folder}. Run “npm install” there first.`);
}

const git = (cwd: string, ...args: string[]) => new Promise<string | null>(done => {
  execFile('git', args, { cwd, timeout: 10_000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (e, out) => done(e ? null : out.trim()));
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/\s+/g, '\\s+');

/** Picks out one test. Matches by name, as line numbers move between versions. The values come from reports, so they're always escaped. */
export function selectTest(test: { file: string; path: string[]; title: string; project: string }): string[] {
  const file = test.file.replace(/\\/g, '/').replace(/^(?:\.{0,2}\/)+/, '');
  const names = [basename(file), ...test.path, test.title].map(s => s.trim()).filter(Boolean).map(escape).join('\\s+');
  return [`[\\\\/]${file.split('/').map(escape).join('[\\\\/]')}$`, `--grep=${names}(?:\\s+@|\\s*$)`, ...(test.project ? [`--project=${test.project}`] : [])];
}

interface Job { testId: number; environment: string; startedAt: number; child: ChildProcess | null; lines: string[]; stopped: boolean }
type Row = Record<string, any>;

function stop({ child }: Job) {
  if (!child?.pid || child.exitCode !== null) return;
  // Playwright starts browsers and workers of its own, which have to go too.
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
}

/** Runs one failing test again, from the user's own checkout, against an environment they've listed. */
export class Reruns {
  private readonly store: Store;
  private readonly config: RerunConfig;
  private job: Job | null = null;
  /** Reruns that ended without a result, until the next try. */
  private problems = new Map<number, { message: string; output: string }>();
  private hosts = new Map<string, Promise<string[]>>();
  constructor(store: Store, config: RerunConfig) { this.store = store; this.config = config; }

  private find(id: number) {
    return this.store.db.prepare('SELECT t.*, r.is_sample, r.commit_sha, r.rerun_of FROM tests t JOIN runs r ON r.id = t.run_id WHERE t.id = ?').get(id) as Row | undefined;
  }

  /** Addresses this test used when it failed. Without a trace of its own, other failures in the same run and project can tell. */
  private async failedAt(test: Row): Promise<string[]> {
    const traces = this.store.db.prepare(`SELECT DISTINCT a.sha, t.id = ? own FROM attachments a JOIN attempts p ON p.id = a.attempt_id JOIN tests t ON t.id = p.test_id
      WHERE t.run_id = ? AND t.project = ? AND a.name = 'trace' AND a.sha IS NOT NULL ORDER BY own DESC, a.id LIMIT 4`).all(test.id, test.run_id, test.project) as Row[];
    for (const { sha } of traces) {
      const path = this.store.attachmentPath(sha);
      if (!existsSync(path)) continue;
      let found = this.hosts.get(sha);
      if (!found) { found = traceHosts(path).catch(() => []); this.hosts.set(sha, found); if (this.hosts.size > 50) this.hosts.delete(this.hosts.keys().next().value!); }
      const hosts = await found;
      if (hosts.length) return hosts;
    }
    return [...new Set([...String(test.message ?? '').matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].map(m => hostOf(m[0])).filter(h => h !== null))];
  }

  /** The one environment an address belongs to. Null when none or several fit, as guessing could hit the wrong one. */
  private match(hosts: string[]): RerunEnvironment | null {
    for (const host of hosts) {
      const fits = this.config.environments.filter(e => e.hosts.includes(host));
      if (fits.length === 1) return fits[0];
      if (fits.length) return null;
    }
    return null;
  }

  async view(id: number): Promise<RerunView | null> {
    const test = this.find(id);
    if (!test) return null;
    const { folder: root, environments } = this.config;
    // A rerun is started from the test it came from. The samples' own code isn't included.
    if (test.rerun_of !== null || (test.is_sample && !root)) return { status: 'off' };
    const failedAt = await this.failedAt(test);
    const running = this.job && { testId: this.job.testId, environment: this.job.environment, startedAt: this.job.startedAt, lines: this.job.lines.slice(-12) };
    const base = {
      status: 'ok' as const, folder: root, failedAt, chosen: this.match(failedAt)?.id ?? null, environments: environments.map(({ id, name, hosts }) => ({ id, name, hosts })),
      reads: [] as string[], code: null, running, problem: this.problems.get(id) ?? null, results: this.results(test), setup: null,
    };
    if (!root) return { ...base, setup: 'Set RERUN_FOLDER in .env to the folder with your Playwright tests.' };
    try {
      const project = await findProject(root);
      const reads = [...new Set([...(await readFile(project.config, 'utf8')).matchAll(/process\.env(?:\.(\w+)|\[['"](\w+)['"]\])/g)].map(m => m[1] ?? m[2]))].filter(n => n !== 'CI').slice(0, 12);
      const head = await git(project.folder, 'rev-parse', 'HEAD');
      const branch = head && await git(project.folder, 'rev-parse', '--abbrev-ref', 'HEAD');
      const changed = head ? !!(await git(project.folder, 'status', '--porcelain', '--untracked-files=no', '.')) : false;
      // The run's commit may belong to the app's repo instead, in which case there's nothing to compare.
      const then = head && /^[0-9a-f]{7,64}$/i.test(test.commit_sha ?? '') ? await git(project.folder, 'rev-parse', '--verify', '--quiet', `${test.commit_sha}^{commit}`) : null;
      return { ...base, folder: project.folder, reads, code: head ? { branch: branch === 'HEAD' ? null : branch, revision: head.slice(0, 8), changed, failedOn: then && then !== head ? then.slice(0, 8) : null } : null, setup: environments.length ? null : 'List the environments you want to rerun tests against in .env.' };
    } catch (e) {
      if (!(e instanceof RerunError)) throw e;
      return { ...base, setup: e.message };
    }
  }

  private results(test: Row): RerunResult[] {
    const runs = this.store.db.prepare('SELECT * FROM runs WHERE rerun_of = ? ORDER BY imported_at DESC, rowid DESC').all(test.id) as Row[];
    return runs.map(r => {
      const all = this.store.db.prepare('SELECT * FROM tests WHERE run_id = ?').all(r.id) as Row[];
      const own = all.find(t => t.key === test.key) ?? all.find(t => t.title === test.title && t.path === test.path && t.project === test.project);
      const blocker = own && own.outcome !== 'skipped' ? undefined : all.find(t => t !== own && t.outcome === 'failed');
      return {
        runId: r.id, testId: (own ?? blocker)?.id ?? null, environment: r.name, at: r.imported_at, outcome: (own?.outcome ?? 'skipped') as Outcome, headline: own?.headline ?? blocker?.headline ?? null,
        same: own?.outcome === 'failed' ? own.fingerprint === test.fingerprint : null, blockedBy: blocker?.title ?? null, warnings: JSON.parse(r.warnings) as string[],
      };
    });
  }

  async start(id: number, environmentId: string, headed: boolean): Promise<void> {
    const test = this.find(id);
    const environment = this.config.environments.find(e => e.id === environmentId);
    if (!test || test.rerun_of !== null) throw new RerunError('This test can’t be rerun.');
    if (!environment) throw new RerunError('Choose an environment to rerun it against.');
    if (!this.config.folder) throw new RerunError('Set RERUN_FOLDER in .env first.');
    if (this.job) throw new RerunError('Another test is being rerun. Wait for it to finish, or stop it.');
    const job: Job = { testId: id, environment: environment.name, startedAt: Date.now(), child: null, lines: [], stopped: false };
    this.job = job;
    this.problems.delete(id);
    try {
      const project = await findProject(this.config.folder);
      void this.run(job, test, environment, project, headed)
        .catch(e => { if (!(e instanceof ImportError)) console.error(e); this.problems.set(id, { message: e instanceof ImportError ? e.message : 'The rerun couldn’t be read. The terminal running Proscenium has the details.', output: job.lines.join('\n') }); })
        .finally(() => { this.job = null; });
    } catch (e) { this.job = null; throw e; }
  }

  stop(id: number) {
    if (this.job?.testId !== id) return;
    this.job.stopped = true;
    stop(this.job);
  }

  /** For when Proscenium closes. */
  close() { if (this.job) { this.job.stopped = true; stop(this.job); } }

  private async run(job: Job, test: Row, environment: RerunEnvironment, project: Project, headed: boolean) {
    const work = join(this.store.dataDir, 'staging', `rerun-${randomUUID().slice(0, 8)}`);
    const output = join(work, 'results'), report = join(work, 'report.json');
    await mkdir(output, { recursive: true });
    try {
      const [major, minor] = project.version.split('.').map(Number);
      const args = [
        project.cli, 'test', ...selectTest({ file: test.file, path: JSON.parse(test.path), title: test.title, project: test.project }), `--config=${project.config}`,
        '--reporter=list,json', '--trace=on', '--retries=0', '--repeat-each=1', '--workers=1', `--output=${output}`,
        // Otherwise a missing snapshot is written into the user's repo, and the test passes next time.
        ...(major > 1 || minor >= 50 ? ['--update-snapshots=none'] : []), ...(headed ? ['--headed'] : []),
      ];
      const env = { ...this.config.base, ...environment.set, PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report, PLAYWRIGHT_FORCE_TTY: '0', FORCE_COLOR: '0' };
      const secrets = Object.entries(environment.set).filter(([name, v]) => v.length >= 4 && /pass|pwd|secret|token|key|cred|auth/i.test(name)).map(([, v]) => v);
      const code = await new Promise<number | null>((done, fail) => {
        if (job.stopped) return done(null);
        const child = spawn(process.execPath, args, { cwd: project.folder, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
        job.child = child;
        const timer = setTimeout(() => { job.lines.push('Stopped after 30 minutes.'); stop(job); }, LIMIT);
        for (const stream of [child.stdout, child.stderr]) {
          let rest = '';
          stream.setEncoding('utf8').on('data', (text: string) => {
            const lines = (rest + text).split(/\r?\n/);
            rest = lines.pop()!.slice(-2000);
            job.lines.push(...lines.map(l => clean(l, secrets)).filter(l => l.trim()));
            job.lines.splice(0, job.lines.length - 200);
          }).on('end', () => { if (rest.trim()) job.lines.push(clean(rest, secrets)); });
        }
        child.on('error', e => { clearTimeout(timer); fail(e); });
        child.on('close', exit => { clearTimeout(timer); done(exit); });
      });
      if (job.stopped) return;
      const log = job.lines.join('\n');
      if (/No tests found/i.test(log)) return void this.problems.set(job.testId, { message: `This test isn’t in ${project.folder}. It may have been renamed or removed, or your copy may be out of date.`, output: log });
      if (!existsSync(report)) return void this.problems.set(job.testId, { message: `Playwright stopped before running the test${code === null ? '' : ` (exit code ${code})`}.`, output: log });

      // A test may print a password it was given. Traces are kept as Playwright made them.
      if (secrets.length) await writeFile(report, secrets.reduce((text, s) => text.replaceAll(JSON.stringify(s).slice(1, -1), '[hidden]'), await readFile(report, 'utf8')));
      const warnings: string[] = [];
      if (environment.hosts.length) {
        const used = await hostsUsed(output);
        if (used.length && !used.some(h => environment.hosts.includes(h))) warnings.push(`This ran against ${used[0]}, not ${environment.name} (${environment.hosts.join(', ')}). Check that your Playwright config uses the RERUN_${environment.id}_SET_ values in .env.`);
      }
      const { id } = await this.store.import([{ path: report, name: 'Rerun' }], work, { name: environment.name, warnings, rerunOf: job.testId, folder: output });
      const old = (this.store.db.prepare('SELECT id FROM runs WHERE rerun_of = ? AND id <> ? ORDER BY imported_at DESC, rowid DESC').all(job.testId, id) as Row[]).slice(KEEP - 1);
      if (old.length) await this.store.remove(old.map(r => r.id));
    } finally { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
  }
}

const clean = (line: string, secrets: string[]) => secrets.reduce((text, s) => text.replaceAll(s, '[hidden]'), redact(stripAnsi(line))).slice(0, 500);

async function hostsUsed(output: string): Promise<string[]> {
  const files = (await readdir(output, { recursive: true })).filter(f => /(^|[\\/])trace\.zip$/.test(f)).slice(0, 5);
  return [...new Set((await Promise.all(files.map(f => traceHosts(join(output, f)).catch(() => [])))).flat())];
}

export async function checkReruns({ folder, environments }: RerunConfig): Promise<Check[]> {
  const base = { id: 'reruns', group: 'Test repository', label: 'Reruns on this PC' };
  if (!folder && !environments.length) return [{ ...base, status: 'off', detail: 'Not set up.', fix: 'Set RERUN_FOLDER and RERUN_1_URL in .env.' }];
  if (!folder) return [{ ...base, status: 'fail', detail: 'There’s no folder to run tests from.', fix: 'Set RERUN_FOLDER in .env.' }];
  if (!environments.length) return [{ ...base, status: 'warn', detail: 'No environments are listed.', fix: 'Set RERUN_1_NAME, RERUN_1_URL and the variables your tests need in .env.' }];
  try {
    const { folder: found, version } = await findProject(folder);
    const bare = environments.filter(e => !Object.keys(e.set).length);
    if (bare.length) return [{ ...base, status: 'warn', detail: `Nothing tells your tests to use ${bare.map(e => e.name).join(' or ')}, so they’ll go wherever your Playwright config points.`, fix: `Set RERUN_${bare[0].id}_SET_ followed by the variable your config reads, such as RERUN_${bare[0].id}_SET_BASE_URL.` }];
    return [{ ...base, status: 'ok', detail: `Playwright ${version} in ${found}, for ${environments.map(e => e.name).join(', ')}.` }];
  } catch (e) {
    if (!(e instanceof RerunError)) throw e;
    return [{ ...base, status: 'fail', detail: e.message }];
  }
}
