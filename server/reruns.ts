import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { ImportError } from './archive.ts';
import { editorEnv } from './ask.ts';
import { canChoose, filesIn, findWays, hides, named, renamed, repoTop, type BuildRun, type Told, type Way, type Ways } from './environments.ts';
import { closest, findListed, type Wanted } from './find.ts';
import type { Store } from './ingest.ts';
import { learn, learning } from './learn.ts';
import { parseRepo, splitList } from './links.ts';
import { listTests } from './listing.ts';
import { redact, stripAnsi } from './text.ts';
import { traceHosts } from './traffic.ts';
import type { Check, Outcome, RerunOption, RerunResult, RerunView } from '../shared/types.ts';

export class RerunError extends Error {}

/** An environment listed in .env. Others can be found from the pipeline, but have to be allowed first. */
export interface RerunEnvironment { id: string; name: string; hosts: string[]; set: Record<string, string> }
export interface RerunConfig { folder: string | null; environments: RerunEnvironment[]; /** Variables for every environment. */ always?: Record<string, string>; /** The variables tests start with: this computer's own, without Proscenium's settings. */ base: Record<string, string | undefined> }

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

/** Reads RERUN_SET_ANYTHING, for what every environment needs. */
export const readAlways = (env: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(Object.entries(env).filter(([k, v]) => /^RERUN_SET_\w+$/.test(k) && v).map(([k, v]) => [k.slice('RERUN_SET_'.length), v!]));

/** Where the tests are checked out: its own setting, or TEST_REPO when that's a folder. */
export function rerunFolder(own: string | null, repo: string | null, home: string): string | null {
  const local = (path: string) => resolve(home, path.replace(/^~(?=[\\/])/, homedir()));
  if (own) return local(own);
  try { const target = repo ? parseRepo(repo) : null; return target?.kind === 'local' ? local(target.path) : null; } catch { return null; }
}

export interface Project { folder: string; config: string; cli: string; version: string }

/** Finds the Playwright configs, which may be in a subfolder. */
async function findConfigs(root: string): Promise<string[]> {
  if (!existsSync(root)) throw new RerunError(`The folder ${root} doesn’t exist.`);
  const look = async (dir: string, depth: number, isConfig: RegExp): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const here = entries.filter(e => e.isFile() && isConfig.test(e.name)).map(e => join(dir, e.name));
    if (here.length || depth === 0) return here;
    return (await Promise.all(entries.filter(e => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')).map(e => look(join(dir, e.name), depth - 1, isConfig)))).flat();
  };
  const usual = await look(root, 2, /^playwright\.config\.[cm]?[jt]s$/);
  const configs = usual.length ? usual : await look(root, 2, /^playwright.*\.config\.[cm]?[jt]s$|^playwright\.config\..+\.[cm]?[jt]s$/);
  if (configs.length) return configs;
  const others = await everyConfig(root);
  if (!others.length) throw new RerunError(`There’s no Playwright config file in ${root}. Choose the folder that has it in Settings.`);
  return others;
}
/** Every Playwright config at any depth, most likely first, going by the same names and order as the VS Code extension. */
async function everyConfig(root: string): Promise<string[]> {
  const found = await filesIn(root, 12, f => /playwright.*\.config\.[cm]?[jt]s$|^playwright\.config\..+\.[cm]?[jt]s$/.test(f));
  return found.sort((a, b) => a.split(sep).length - b.split(sep).length || basename(a).length - basename(b).length || a.localeCompare(b));
}

/** The config a pipeline named, wherever its path starts from, or the only one there is. */
function pickConfig(root: string, configs: string[], wanted: string | null): string {
  if (wanted) {
    const places = [...new Set([root, ...configs.flatMap(c => [dirname(c), dirname(dirname(c))])])].filter(p => p === root || p.startsWith(root + sep));
    const hit = places.map(p => resolve(p, wanted)).find(p => p.startsWith(root + sep) && /\.[cm]?[jt]s$/.test(p) && existsSync(p))
      ?? configs.find(c => basename(c) === basename(wanted.replaceAll('\\', '/')));
    if (hit) return hit;
  }
  if (configs.length > 1) throw new RerunError(`${root} has ${configs.length} Playwright config files. In Settings, choose the folder of the one to use.`);
  return configs[0];
}

/** Finds the Playwright installed beside a config. */
export async function locate(config: string): Promise<Project> {
  const folder = dirname(config);
  const require = createRequire(join(folder, 'package.json'));
  for (const name of ['@playwright/test', 'playwright']) {
    try {
      const manifest = require.resolve(`${name}/package.json`);
      return { folder, config, cli: join(dirname(manifest), 'cli.js'), version: JSON.parse(await readFile(manifest, 'utf8')).version };
    } catch { /* try the other */ }
  }
  throw new RerunError(`Playwright isn’t installed in ${folder}. Run “npm install” there first.`);
}

/** Private values in the environment's own files, so they can be hidden if a test prints them. They're never stored or shown. */
export async function privateValues(root: string, environment: string): Promise<string[]> {
  const own = [`.env.${environment}`, `${environment}.env`].flatMap(n => [n, `${n}.local`]).concat('.env', '.env.local').map(n => n.toLowerCase());
  const files = await filesIn(root, 3, f => own.includes(f.toLowerCase()));
  const values = await Promise.all(files.map(async f => { try { return Object.entries(parseEnv(await readFile(f, 'utf8'))).filter(([k, v]) => hides(k) && v && v.length >= 6).map(([, v]) => v!); } catch { return []; } }));
  return [...new Set(values.flat())];
}

/** Somewhere tests can go: an environment, and how to choose it. */
export interface Place { environment: string; variant: string | null; set: Record<string, string>; project: Project; testProject: string; /** Only these projects belong to it, when it's chosen by project. */ projects?: string[] }

/** `run` is what the config may be loaded with. `set` is for reading the code, which runs nothing, so it can be a guess. */
export interface Layout { root: string; config: string; configs: string[]; configName: string; environment: { id: string; name: string } | null; environments: { id: string; name: string }[]; run: Record<string, string>; set: Record<string, string>; names: string[] }

/** Everything one rerun needs to know about where it's going. */
interface Target { name: string; set: Record<string, string>; project: Project; testProject: string; hosts: string[]; /** Says what's wrong when the test didn't go where it was meant to. */ check: (used: string[]) => string | null }

const git = (cwd: string, ...args: string[]) => new Promise<string | null>(done => {
  execFile('git', args, { cwd, timeout: 10_000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (e, out) => done(e ? null : out.trim()));
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/\s+/g, '\\s+');

/** Picks out one test. Matches by name, as line numbers move between versions. The values come from reports, so they're always escaped. */
export function selectTest(test: { file: string; path: string[]; title: string; project: string }): string[] {
  const file = test.file.replace(/\\/g, '/').replace(/^[a-z]:/i, '').replace(/^(?:\.{0,2}\/)+/, '');
  const names = [basename(file), ...test.path, test.title].map(s => s.trim()).filter(Boolean).map(escape).join('\\s+');
  return [`[\\\\/]${file.split('/').map(escape).join('[\\\\/]')}$`, `--grep=${names}(?:\\s+@|\\s*$)`, ...(test.project ? [`--project=${test.project}`] : [])];
}

interface Job { testId: number; environment: string; startedAt: number; child: ChildProcess | null; /** Playwright, while it's being asked for the test. */ asking: Set<ChildProcess>; lines: string[]; stopped: boolean }
type Row = Record<string, any>;

const stop = ({ child, asking }: Job) => { for (const c of [child, ...asking]) if (c) stopTree(c); };
export function stopTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  // Playwright starts browsers and workers of its own, which have to go too.
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
}

export function allowedEnvironments(db: Store['db']): string[] {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'rerun_environments'").get() as Row | undefined;
  try { const names: unknown = JSON.parse(row?.value ?? '[]'); return Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : []; } catch { return []; }
}

/** How the user said environments are chosen, if they were asked. */
export function toldEnvironments(db: Store['db']): Told | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'rerun_choice'").get() as Row | undefined;
  try { return row ? JSON.parse(row.value) as Told : null; } catch { return null; }
}

/** Runs one failing test again, from the user's own checkout, against an environment they've listed. */
export class Reruns {
  private readonly store: Store;
  readonly config: RerunConfig;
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

  /** Asks Azure DevOps how the build behind a run was started. Set by the app. */
  builds: (sourceUrl: string | null) => Promise<BuildRun | null> = () => Promise.resolve(null);
  private known = new Map<string, { at: number; ways: Promise<Ways> }>();

  /** The ways this test could be run, from its pipeline and the tests' folder. */
  private ways(test: Row, root: string, configs: string[], hosts: string[]): Promise<Ways> {
    const key = `${test.run_id} ${test.project} ${hosts.join()}`;
    const kept = this.known.get(key);
    // The page asks every second while a test runs.
    if (kept && Date.now() - kept.at < 30_000) return kept.ways;
    const url = (this.store.db.prepare('SELECT source_url FROM runs WHERE id = ?').get(test.run_id) as Row | undefined)?.source_url ?? null;
    const ways = this.builds(url).then(build => this.look({ root, configs, build, hosts, project: test.project }));
    this.known.set(key, { at: Date.now(), ways });
    ways.catch(() => this.known.delete(key));
    if (this.known.size > 50) this.known.delete(this.known.keys().next().value!);
    return ways;
  }

  /** Environments found in the pipeline that the user has said tests may be rerun against. */
  allowed(): string[] { return allowedEnvironments(this.store.db); }
  /** `seen` is every environment the choice was made from, so ones that weren't on the page are left alone. */
  allow(names: unknown, seen: unknown = []) {
    const isList = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 200 && x.every(n => typeof n === 'string' && /^[\w-]{1,40}$/.test(n));
    if (!isList(names) || !isList(seen)) throw new RerunError('That isn’t a list of environments.');
    const others = this.allowed().filter(a => !seen.some(n => n.toLowerCase() === a));
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('rerun_environments', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify([...new Set([...others, ...names.map(n => n.toLowerCase())])]));
  }
  /** Remembers which variable chooses the environment, and what the environments are. Null forgets it. */
  tell(told: { variable?: unknown; names?: unknown } | null) {
    this.known.clear();
    if (!told) { this.store.db.prepare("DELETE FROM settings WHERE key = 'rerun_choice'").run(); return; }
    const { variable, names } = told;
    if (variable !== null && (typeof variable !== 'string' || !/^[A-Za-z_]\w{0,80}$/.test(variable) || !canChoose(variable))) throw new RerunError('Choose the variable your tests read.');
    if (!Array.isArray(names) || !names.length || names.length > 50 || !names.every(n => typeof n === 'string' && /^[\w-]{1,40}$/.test(n))) throw new RerunError('List your environments’ names, with commas between them. Names can have letters, numbers, dashes and underscores.');
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('rerun_choice', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ variable, names: [...new Map(names.map(n => [n.toLowerCase(), n])).values()] } satisfies Told));
  }
  private look(input: Pick<Parameters<typeof findWays>[0], 'root' | 'configs' | 'build' | 'hosts' | 'project'>) { return findWays({ ...input, told: toldEnvironments(this.store.db), learn: config => learn(config, this.config) }); }
  private listed(name: string) { return this.config.environments.some(e => e.name.toLowerCase() === name.toLowerCase()); }

  async view(id: number): Promise<RerunView | null> {
    const test = this.find(id);
    if (!test) return null;
    const { folder: root, environments, always = {} } = this.config;
    // A rerun is started from the test it came from. The samples' own code isn't included.
    if (test.rerun_of !== null || (test.is_sample && !root)) return { status: 'off' };
    const failedAt = await this.failedAt(test);
    const running = this.job && { testId: this.job.testId, environment: this.job.environment, startedAt: this.job.startedAt, lines: this.job.lines.slice(-12) };
    const base = {
      status: 'ok' as const, folder: root, failedAt, chosen: this.match(failedAt)?.id ?? null, environments: environments.map(({ id, name, hosts }): RerunOption => ({ id, name, variant: null, hosts, uses: [], missing: [], project: null })),
      found: null, looking: false, hints: { names: [] as string[], variables: [] as string[], problem: null as string | null }, reads: [] as string[], code: null, running, problem: this.problems.get(id) ?? null, results: this.results(test), setup: null,
    };
    if (!root) return { ...base, setup: 'Proscenium needs to know where your copy of the tests is.' };
    try {
      const configs = await findConfigs(root);
      // The config may have to be loaded, which can take a while, so the page asks again.
      const ways = await Promise.race([this.ways(test, root, configs, failedAt), sleep(2500, null)]);
      if (!ways) return { ...base, looking: true };
      const allowed = this.allowed();
      const names = ways.names.filter(n => !this.listed(n));
      const usable = ways.chooses ? ways.ways.filter(w => names.includes(w.environment)) : [];
      const options = usable.filter(w => allowed.includes(w.environment.toLowerCase())).map((w): RerunOption => ({
        id: wayId(w), name: w.environment, variant: w.variant, hosts: [], missing: w.missing.filter(m => !always[m]), uses: Object.entries(w.set).map(([name, value]) => ({ name, value: hides(name) ? null : value })), project: w.project || null,
      }));
      const known = ways.failedIn ? { name: ways.failedIn, looking: false } : this.recognise(failedAt, await this.placesOf(usable, root, configs).catch(() => []));
      const failedIn = known.name && options.filter(o => o.name === known.name);
      const found: Extract<RerunView, { status: 'ok' }>['found'] = usable.length ? { environments: names.map(name => ({ name, allowed: allowed.includes(name.toLowerCase()), live: /^(?:prod|production|live|prd)$|(?:^|[-_])(?:prod|live|prd)(?:$|[-_])/i.test(name) })), failedIn: known.name, source: ways.source } : null;
      const setup = environments.length || found ? null : 'Proscenium couldn’t tell how your tests choose an environment. Answer this once and it can do the rest.';
      const project = await locate(configs.length === 1 || usable.length ? pickConfig(root, configs, usable.find(w => w.config)?.config ?? null) : pickConfig(root, configs, null));
      const head = await git(project.folder, 'rev-parse', 'HEAD');
      const branch = head && await git(project.folder, 'rev-parse', '--abbrev-ref', 'HEAD');
      const changed = head ? !!(await git(project.folder, 'status', '--porcelain', '--untracked-files=no', '.')) : false;
      // The run's commit may belong to the app's repo instead, in which case there's nothing to compare.
      const then = head && /^[0-9a-f]{7,64}$/i.test(test.commit_sha ?? '') ? await git(project.folder, 'rev-parse', '--verify', '--quiet', `${test.commit_sha}^{commit}`) : null;
      return {
        ...base, folder: project.folder, reads: ways.reads.slice(0, 12), hints: { names: ways.names, variables: ways.reads.filter(canChoose).slice(0, 60), problem: ways.problem ?? null }, setup, found, looking: known.looking, environments: [...base.environments, ...options], chosen: base.chosen ?? (failedIn && failedIn.length === 1 ? failedIn[0].id : null),
        code: head ? { branch: branch === 'HEAD' ? null : branch, revision: head.slice(0, 8), changed, failedOn: then && then !== head ? then.slice(0, 8) : null } : null,
      };
    } catch (e) {
      if (!(e instanceof RerunError)) throw e;
      return { ...base, setup: e.message };
    }
  }

  /** Works out where a rerun would go, checking that it's allowed. */
  private async target(test: Row, environmentId: string): Promise<Target> {
    const root = this.config.folder!;
    const configs = await findConfigs(root);
    const listed = this.config.environments.find(e => e.id === environmentId);
    if (listed) {
      const { id, name, hosts, set } = listed;
      const check = (used: string[]) => (hosts.length && !used.some(h => hosts.includes(h)) ? `This ran against ${used[0]}, not ${name} (${hosts.join(', ')}). Check that your Playwright config uses the variables set for it in Settings.` : null);
      return { name, set, project: await locate(pickConfig(root, configs, null)), testProject: test.project, hosts, check };
    }
    const failedAt = await this.failedAt(test);
    const ways = await this.ways(test, root, configs, failedAt);
    const way = ways.ways.find(w => wayId(w) === environmentId);
    if (!way || !ways.chooses || this.listed(way.environment) || !this.allowed().includes(way.environment.toLowerCase())) throw new RerunError('Choose an environment to rerun it against.');
    const { environment: name, set, variant } = way, was = ways.failedIn;
    const testProject = way.project ?? projectFor(test.project, ways, name);
    const check = (used: string[]) => {
      const others = [...new Set(used.flatMap(h => named(h, ways.names)))];
      const wrong = others.length ? !others.includes(name) : was !== null && was !== name && used.some(h => failedAt.includes(h));
      return wrong ? `This ran against ${used[0]}, which doesn’t look like ${name}. Check how your Playwright config chooses its address.` : null;
    };
    return { name: variant ? `${name} (${variant})` : name, set, project: await locate(pickConfig(root, configs, way.config)), testProject, hosts: [], check };
  }

  private results(test: Row): RerunResult[] {
    const runs = this.store.db.prepare('SELECT * FROM runs WHERE rerun_of = ? ORDER BY imported_at DESC, rowid DESC').all(test.id) as Row[];
    return runs.map(r => {
      const all = this.store.db.prepare('SELECT * FROM tests WHERE run_id = ?').all(r.id) as Row[];
      // The project can be named after its environment, so it may have changed.
      const alike = all.filter(t => t.title === test.title && t.path === test.path);
      const own = all.find(t => t.key === test.key) ?? alike.find(t => t.project === test.project) ?? (alike.length === 1 ? alike[0] : undefined);
      const blocker = own && own.outcome !== 'skipped' ? undefined : all.find(t => t !== own && t.outcome === 'failed');
      return {
        runId: r.id, testId: (own ?? blocker)?.id ?? null, environment: r.name, at: r.imported_at, outcome: (own?.outcome ?? 'skipped') as Outcome, headline: own?.headline ?? blocker?.headline ?? null,
        same: own?.outcome === 'failed' ? own.fingerprint === test.fingerprint : null, blockedBy: blocker?.title ?? null, warnings: JSON.parse(r.warnings) as string[],
      };
    });
  }

  async start(id: number, environmentId: string, headed: boolean): Promise<void> {
    const test = this.find(id);
    if (!test || test.rerun_of !== null) throw new RerunError('This test can’t be rerun.');
    if (!this.config.folder) throw new RerunError('Choose the folder to rerun tests from in Settings first.');
    if (this.job) throw new RerunError('Another test is being rerun. Wait for it to finish, or stop it.');
    const job: Job = { testId: id, environment: '', startedAt: Date.now(), child: null, asking: new Set(), lines: [], stopped: false };
    this.job = job;
    this.problems.delete(id);
    try {
      const target = await this.target(test, environmentId);
      job.environment = target.name;
      void this.run(job, test, target, headed)
        .catch(e => { if (!(e instanceof ImportError)) console.error(e); this.problems.set(id, { message: e instanceof ImportError ? e.message : 'The rerun couldn’t be read. The terminal running Proscenium has the details.', output: job.lines.join('\n') }); })
        .finally(() => { this.job = null; });
    } catch (e) { this.job = null; throw e; }
  }

  stop(id: number) {
    if (this.job?.testId !== id) return;
    this.job.stopped = true;
    stop(this.job);
  }

  /** Recognises an environment by its addresses. Set by the app. */
  recognise: (hosts: string[], places: Place[]) => { name: string | null; looking: boolean } = () => ({ name: null, looking: false });
  /** Other things to stop when Proscenium closes. */
  closing: (() => void)[] = [];

  /** Where a test would go, for working out its addresses. With no environment given, it's the one the test failed in, or just what the code shows. */
  async place(id: number, environmentId: string | null) {
    const test = this.find(id), root = this.config.folder;
    if (!test) return null;
    if (!root) throw new RerunError('Proscenium needs to know where your copy of the tests is.');
    const failedAt = await this.failedAt(test), configs = await findConfigs(root), match = this.match(failedAt);
    const plain = { file: String(test.file), line: Number(test.line), title: String(test.title), path: JSON.parse(test.path) as string[] };
    const listed = this.config.environments.find(e => e.id === (environmentId ?? match?.id));
    if (listed) return { test: plain, failedAt, allowed: true, failedHere: listed === match, place: { environment: listed.name, variant: null, set: listed.set, project: await locate(pickConfig(root, configs, null)), testProject: String(test.project) } satisfies Place };
    const ways = await this.ways(test, root, configs, failedAt), usable = ways.chooses ? ways.ways.filter(w => !this.listed(w.environment)) : [];
    const way = environmentId ? usable.find(w => wayId(w) === environmentId) : usable.find(w => w.environment === ways.failedIn);
    if (environmentId && !way) throw new RerunError('That environment isn’t there any more. Reload the page.');
    const failedIn = ways.failedIn ?? this.recognise(failedAt, await this.placesOf(usable, root, configs)).name;
    return {
      test: plain, failedAt, allowed: !!way && this.allowed().includes(way.environment.toLowerCase()), failedHere: !!way && way.environment === failedIn,
      place: { environment: way?.environment ?? '', variant: way?.variant ?? null, set: way?.set ?? {}, project: await locate(pickConfig(root, configs, way?.config ?? null)), testProject: way ? way.project ?? projectFor(test.project, ways, way.environment) : String(test.project), projects: way?.projects } satisfies Place,
    };
  }
  private async placesOf(ways: Way[], root: string, configs: string[]): Promise<Place[]> {
    const allowed = this.allowed();
    return Promise.all(ways.filter(w => allowed.includes(w.environment.toLowerCase())).map(async w => ({ environment: w.environment, variant: w.variant, set: w.set, project: await locate(pickConfig(root, configs, w.config)), testProject: '', projects: w.projects })));
  }
  /** How the tests are set up, for listing them and reading their code. `choice` is what the user picked, if anything. */
  async layout(choice: { config: string | null; environment: string | null }): Promise<Layout> {
    const root = this.config.folder;
    if (!root) throw new RerunError('Proscenium needs to know where your copy of the tests is.');
    if (!existsSync(root)) throw new RerunError(`The folder ${root} doesn’t exist.`);
    const configs = await everyConfig(root);
    if (!configs.length) throw new RerunError(`There’s no Playwright config file in ${root}. Choose the folder that has it in Settings.`);
    const name = (path: string) => relative(root, path).split(sep).join('/');
    const ways = await this.look({ root, configs, build: null, hosts: [], project: '' }), allowed = this.allowed();
    // When projects choose the environment, every one of them is listed at once, so there's nothing to pick.
    const usable = ways.chooses ? ways.ways.filter(w => !w.projects && !this.listed(w.environment)) : [];
    const options = [
      ...this.config.environments.map(e => ({ id: e.id, name: e.name, set: e.set, config: null as string | null, allowed: true })),
      ...usable.map(w => ({ id: wayId(w), name: `${w.environment}${w.variant ? ` (${w.variant})` : ''}`, set: w.set, config: w.config, allowed: allowed.includes(w.environment.toLowerCase()) })),
    ];
    // Loading a config runs its code, so an environment is only used if it's allowed or someone picked it.
    const chosen = choice.environment === 'none' ? null : options.find(o => o.id === choice.environment) ?? options.find(o => o.allowed) ?? null;
    const wanted = (chosen ?? options[0])?.config?.replaceAll('\\', '/').replace(/^\.\//, '');
    const config = configs.find(c => name(c) === choice.config) ?? (wanted ? configs.find(c => name(c) === wanted || name(c).endsWith(`/${wanted}`)) : undefined) ?? configs[0];
    const always = this.config.always ?? {};
    return {
      root, config, configs: configs.map(name), configName: name(config), environment: chosen && { id: chosen.id, name: chosen.name }, environments: options.map(({ id, name }) => ({ id, name })),
      run: { ...always, ...chosen?.set }, set: { ...always, ...(chosen ?? options[0])?.set }, names: [...ways.names, ...this.config.environments.map(e => e.name)],
    };
  }
  /** Every environment tests may be run against, and the names of those that haven't been allowed. */
  async places(): Promise<{ places: Place[]; waiting: string[] }> {
    const root = this.config.folder;
    if (!root) throw new RerunError('Proscenium needs to know where your copy of the tests is.');
    const configs = await findConfigs(root);
    const listed = await Promise.all(this.config.environments.map(async e => ({ environment: e.name, variant: null, set: e.set, project: await locate(pickConfig(root, configs, null)), testProject: '' })));
    const url = (this.store.db.prepare('SELECT source_url FROM runs WHERE source_url IS NOT NULL AND is_sample = 0 ORDER BY started_at DESC LIMIT 1').get() as Row | undefined)?.source_url ?? null;
    const ways = await this.look({ root, configs, build: await this.builds(url), hosts: [], project: '' });
    const names = ways.names.filter(n => !this.listed(n)), allowed = this.allowed();
    return { places: [...listed, ...await this.placesOf(ways.chooses ? ways.ways.filter(w => names.includes(w.environment)) : [], root, configs)], waiting: ways.chooses ? names.filter(n => !allowed.includes(n.toLowerCase())) : [] };
  }

  get busy() { return this.job !== null; }

  /** For when Proscenium closes. */
  close() { for (const c of this.closing) c(); for (const child of learning) stopTree(child); if (this.job) { this.job.stopped = true; stop(this.job); } }

  /**
   * Asks the project's own Playwright where the test is, the way the Test suite page does. That runs no tests.
   * Null when it gives no list, and then the test is picked out by its name alone.
   */
  private async seek(job: Job, wanted: Wanted, project: Project, env: Record<string, string | undefined>, secrets: string[]): Promise<{ wanted: Wanted; folder: string; notes: string[] } | { problem: string } | null> {
    const root = this.config.folder!, [file] = selectTest(wanted);
    const ask = (only?: string) => listTests({ cli: project.cli, config: project.config, folders: [project.folder, root], env, running: job.asking, only, stopped: () => job.stopped, importers: () => [], clean: line => clean(line, secrets) });
    let list = await ask(file), match = list.tests && findListed(list.tests, wanted);
    // Its file may have been moved or renamed, so look through the rest.
    if (list.tests && !match && !list.left.length && !job.stopped) { list = await ask(); match = list.tests && findListed(list.tests, wanted); }
    if (!list.tests) return null;
    if (match && 'problem' in match) return match;
    if (match) return { wanted: { ...wanted, file: match.test.file, project: match.project }, folder: list.folder ?? project.folder, notes: match.notes };
    const broken = list.broken.find(b => new RegExp(file, 'i').test(b.file));
    if (broken) {
      const extra = Object.keys(editorEnv([root, project.folder, await repoTop(root)])).filter(k => !(k in env));
      return { problem: `Playwright couldn’t load ${broken.file}: ${broken.message}${extra.length ? ` VS Code also gives your tests ${extra.join(', ')}. If they need ${extra.length === 1 ? 'it' : 'them'}, add ${extra.length === 1 ? 'it' : 'them'} as extra variables for reruns in Settings.` : ''}` };
    }
    const near = closest(list.tests, wanted);
    return { problem: `This test isn’t in ${project.folder}. It may have been renamed or removed, or your copy may be out of date.${near ? ` The closest name is “${near.title}”, in ${near.file}.` : ''}` };
  }

  private async run(job: Job, test: Row, target: Target, headed: boolean) {
    const { project, name } = target;
    const work = join(this.store.dataDir, 'staging', `rerun-${randomUUID().slice(0, 8)}`);
    const output = join(work, 'results'), report = join(work, 'report.json');
    await mkdir(output, { recursive: true });
    try {
      const settings = { ...this.config.base, ...this.config.always, ...target.set, PLAYWRIGHT_FORCE_TTY: '0', FORCE_COLOR: '0' };
      const secrets = [...Object.entries({ ...this.config.always, ...target.set }).filter(([k, v]) => v.length >= 4 && hides(k)).map(([, v]) => v), ...await privateValues(this.config.folder!, name.split(' ')[0])];
      const wanted: Wanted = { file: test.file, path: JSON.parse(test.path), title: test.title, project: target.testProject };
      job.lines.push('Finding this test in your copy…');
      const found = await this.seek(job, wanted, project, settings, secrets);
      job.lines.length = 0;
      if (job.stopped) return;
      if (found && 'problem' in found) return void this.problems.set(job.testId, { message: found.problem, output: '' });
      const [major, minor] = project.version.split('.').map(Number);
      const args = [
        project.cli, 'test', ...selectTest(found?.wanted ?? wanted), `--config=${project.config}`,
        '--reporter=list,json', '--trace=on', '--retries=0', '--repeat-each=1', '--workers=1', `--output=${output}`,
        // Otherwise a missing snapshot is written into the user's repo, and the test passes next time.
        ...(major > 1 || minor >= 50 ? ['--update-snapshots=none'] : []), ...(headed ? ['--headed'] : []),
      ];
      const env = { ...settings, PLAYWRIGHT_JSON_OUTPUT_FILE: report, PLAYWRIGHT_JSON_OUTPUT_NAME: report };
      const code = await new Promise<number | null>((done, fail) => {
        if (job.stopped) return done(null);
        const child = spawn(process.execPath, args, { cwd: found?.folder ?? project.folder, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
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
      const projects = log.match(/Project\(s\) .*? not found\. Available (?:projects|named projects): (.*)/i);
      if (projects) return void this.problems.set(job.testId, { message: `On ${name}, your Playwright config has no project called “${target.testProject}”. It has ${projects[1].replace(/["“”]/g, '')}.`, output: log });
      if (/No tests found/i.test(log)) return void this.problems.set(job.testId, { message: `This test isn’t in ${project.folder}. It may have been renamed or removed, or your copy may be out of date.`, output: log });
      if (!existsSync(report)) return void this.problems.set(job.testId, { message: `Playwright stopped before running the test${code === null ? '' : ` (exit code ${code})`}.`, output: log });

      // A test may print a password it was given. Traces are kept as Playwright made them.
      if (secrets.length) await writeFile(report, secrets.reduce((text, s) => text.replaceAll(JSON.stringify(s).slice(1, -1), '[hidden]'), await readFile(report, 'utf8')));
      const warnings = [...(found?.notes ?? [])];
      const used = await hostsUsed(output);
      const wrong = used.length ? target.check(used) : null;
      if (wrong) warnings.push(wrong);
      const { id } = await this.store.import([{ path: report, name: 'Rerun' }], work, { name, warnings, rerunOf: job.testId, folder: output });
      const old = (this.store.db.prepare('SELECT id FROM runs WHERE rerun_of = ? AND id <> ? ORDER BY imported_at DESC, rowid DESC').all(job.testId, id) as Row[]).slice(KEEP - 1);
      if (old.length) await this.store.remove(old.map(r => r.id));
    } finally { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
  }
}

/** Projects are sometimes named after the environment too, so the name changes with it. */
function projectFor(project: string, ways: Ways, name: string): string {
  const was = ways.failedIn;
  return was && was !== name && named(project, ways.names).includes(was) ? renamed(project, was, name) : project;
}
const wayId = (w: Way) => `found-${createHash('sha1').update(JSON.stringify([w.environment, Object.entries(w.set).sort(), w.config, ...(w.projects ? ['project'] : [])])).digest('hex').slice(0, 10)}`;

export const clean = (line: string, secrets: string[]) => secrets.reduce((text, s) => text.replaceAll(s, '[hidden]'), redact(stripAnsi(line))).slice(0, 500);

async function hostsUsed(output: string): Promise<string[]> {
  const files = (await readdir(output, { recursive: true })).filter(f => /(^|[\\/])trace\.zip$/.test(f)).slice(0, 5);
  return [...new Set((await Promise.all(files.map(f => traceHosts(join(output, f)).catch(() => [])))).flat())];
}

export async function checkReruns(config: RerunConfig, allowed: string[] = [], told: Told | null = null): Promise<Check[]> {
  const { folder, environments } = config;
  const base = { id: 'reruns', group: 'Test repository', label: 'Reruns on this PC' };
  if (!folder && !environments.length) return [{ ...base, status: 'off', detail: 'Not set up.', fix: 'Choose the folder to rerun tests from in Settings.' }];
  if (!folder) return [{ ...base, status: 'fail', detail: 'There’s no folder to run tests from.', fix: 'Choose the folder to rerun tests from in Settings.' }];
  try {
    const configs = await findConfigs(folder);
    if (!environments.length) {
      const { version } = await locate(configs[0]);
      const { names, chooses } = await findWays({ root: folder, configs, build: null, hosts: [], project: '', told, learn: path => learn(path, config) });
      if (!names.length || !chooses) return [{ ...base, status: 'warn', detail: 'Proscenium couldn’t tell how your tests choose an environment.', fix: 'Open a failing test, choose “Rerun this test on this PC”, and say which variable chooses it.' }];
      const on = names.filter(n => allowed.includes(n.toLowerCase()));
      return [on.length ? { ...base, status: 'ok', detail: `Playwright ${version} in ${dirname(configs[0])}, allowed on ${on.join(', ')}.` } : { ...base, status: 'warn', detail: `Found ${names.join(', ')}, but reruns aren’t allowed on any of them yet.`, fix: 'Open a failing test and choose where reruns are allowed.' }];
    }
    const { folder: found, version } = await locate(pickConfig(folder, configs, null));
    const bare = environments.filter(e => !Object.keys(e.set).length);
    if (bare.length) return [{ ...base, status: 'warn', detail: `Nothing tells your tests to use ${bare.map(e => e.name).join(' or ')}, so they’ll go wherever your Playwright config points.`, fix: `Set RERUN_${bare[0].id}_SET_ followed by the variable your config reads, such as RERUN_${bare[0].id}_SET_BASE_URL.` }];
    return [{ ...base, status: 'ok', detail: `Playwright ${version} in ${found}, for ${environments.map(e => e.name).join(', ')}.` }];
  } catch (e) {
    if (!(e instanceof RerunError)) throw e;
    return [{ ...base, status: 'fail', detail: e.message }];
  }
}
