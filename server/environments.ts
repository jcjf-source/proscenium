import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isKnown, readLog, readPipeline, readScript, type TestCommand } from './commands.ts';

/** How a build ran, as Azure DevOps tells it. */
export interface BuildRun { yamlPath: string | null; parameters: Record<string, unknown>; variables: Record<string, string>; /** The whole pipeline with its templates filled in, when that's kept. */ expanded: string | null; logs: string[] }
/** One way to run a test: an environment, with whatever else the pipeline sets. */
export interface Way {
  environment: string; set: Record<string, string>; config: string | null;
  /** Variables the pipeline sets whose values can't be known here. */
  missing: string[];
  /** What tells this apart from other ways to run the same environment. */
  variant: string | null;
}
export interface Ways { names: string[]; ways: Way[]; /** The environment the test failed in, when that's clear. */ failedIn: string | null; source: 'build' | 'pipeline' | 'config'; /** Whether there's a known way to choose an environment. */ chooses: boolean; /** Variables the config reads. */ reads: string[] }

const SKIP = new Set(['node_modules', 'dist', 'build', 'test-results', 'playwright-report', 'blob-report']);

/** Files within a few folders of the top. */
export async function filesIn(root: string, depth: number, wanted: (name: string) => boolean): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const own = entries.filter(e => e.isFile() && wanted(e.name)).map(e => join(root, e.name));
  // Hidden folders are skipped, bar the ones pipelines are often kept in.
  const folders = depth === 0 ? [] : entries.filter(e => e.isDirectory() && !SKIP.has(e.name) && (!e.name.startsWith('.') || /^\.(?:azure|azuredevops|pipelines|ado|env)/i.test(e.name)));
  return [...own, ...(await Promise.all(folders.map(f => filesIn(join(root, f.name), depth - 1, wanted)))).flat()];
}

/** The environments that have a file of variables, such as .env.test or uat.env. Only their names are read. */
export async function environmentNames(root: string): Promise<string[]> {
  const name = (file: string) => (file.match(/^\.env\.(.+)$/i) ?? file.match(/^(.+)\.env$/i))?.[1].replace(/\.local$/i, '') ?? '';
  const files = await filesIn(root, 3, f => !!name(f));
  const found = new Map(files.map(f => name(basename(f))).filter(n => /^[\w-]+$/.test(n) && !/^(?:example|sample|template|dist|defaults?|local|ci|shared|common)$/i.test(n)).map(n => [n.toLowerCase(), n]));
  return [...found.values()].sort((a, b) => a.localeCompare(b));
}

/** Variables a Playwright config reads, following the files it imports. */
export async function variablesRead(config: string): Promise<string[]> {
  const seen = new Set<string>(), names = new Set<string>(), queue = [config];
  while (queue.length && seen.size < 40) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = await readFile(path, 'utf8').catch(() => '');
    for (const m of text.matchAll(/process\.env(?:\??\.(\w+)|(?:\?\.)?\[['"`](\w+)['"`]\])/g)) names.add(m[1] ?? m[2]);
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)) for (const part of m[1].split(',')) { const n = part.trim().match(/^\w+/)?.[0]; if (n) names.add(n); }
    for (const m of text.matchAll(/(?:from|import|require\(|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = resolve(dirname(path), m[1]);
      const hit = [base, ...['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'].flatMap(x => [base + x, base.replace(/\.[cm]?js$/, '') + x, join(base, `index${x}`)])].find(p => /\.[cm]?[jt]s$/.test(p) && existsSync(p));
      if (hit) queue.push(hit);
    }
  }
  names.delete('CI');
  return [...names];
}

/* Choosing ---------------------------------------------------------------- */

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Whether a name stands on its own in an address or project, so "test" isn't found in "latest". */
const holds = (text: string, name: string) => new RegExp(`(?:^|[^a-z0-9])${name.replace(/[^\w]/g, '\\$&')}(?:[^a-z0-9]|$)`, 'i').test(text);
/** Environments named in some text. A longer name wins over one inside it, such as uat-2 over uat. */
export function named(text: string, names: string[]): string[] {
  const hits = names.filter(n => holds(text, n));
  return hits.filter(n => !hits.some(o => o !== n && o.length > n.length && holds(o, n)));
}

const LIKELY = /^(?!NODE_ENV$)(?:\w+_)?(?:ENV|ENVIRONMENT)(?:_?NAME)?$/i;
/** Variables that belong to the computer, not the tests. A pipeline's values for these are never used. */
const OWN = /^(?:PATH|PATHEXT|COMSPEC|SHELL|SYSTEMROOT|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|CI|TF_BUILD|FORCE_COLOR|BASH_ENV|NODE_(?!ENV$)\w+|LD_\w+|DYLD_\w+|NPM_\w+|PLAYWRIGHT_\w+|PW_?\w*|\w*_PROXY|(?:AGENT|SYSTEM|BUILD|PIPELINE)_\w+)$/i;
const like = (old: string, name: string) => (old === old.toUpperCase() && old !== old.toLowerCase() ? name.toUpperCase() : old === old.toLowerCase() ? name.toLowerCase() : name);
const glob = (pattern: string, text: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i').test(text);

export function chooseWays(input: { commands: TestCommand[]; names: string[]; reads: string[]; hosts: string[]; project: string; source: Ways['source'] }): Ways {
  const { hosts, project, reads } = input;
  // A pipeline's own variables only matter when the config reads them.
  let options = (input.commands.length ? input.commands : [{ set: {}, ambient: {}, config: null, projects: [] }]).map(c => ({
    set: Object.fromEntries([...Object.entries(c.ambient).filter(([k]) => reads.includes(k)), ...Object.entries(c.set)].filter(([k]) => !OWN.test(k))), config: c.config, projects: c.projects.filter(isKnown),
  }));
  const guess = [...new Set([...reads, ...options.flatMap(o => Object.keys(o.set))].filter(n => LIKELY.test(n) && !OWN.test(n)))];
  const found = new Map(input.names.map(n => [n.toLowerCase(), n]));
  if (guess.length === 1) for (const o of options) { const v = o.set[guess[0]]; if (v && isKnown(v) && /^[\w-]{1,40}$/.test(v) && !found.has(v.toLowerCase())) found.set(v.toLowerCase(), v); }
  const names = [...found.values()];

  const prepared = options.map(o => {
    // The environment's variable is the one whose value is an environment. Failing that, the one that's named like it.
    const keys = Object.keys(o.set).filter(k => k.toUpperCase() !== 'NODE_ENV' && isKnown(o.set[k]) && names.some(n => same(n, o.set[k])));
    const likely = keys.filter(k => LIKELY.test(k));
    const env = [...new Set((likely.length ? likely : keys).map(k => o.set[k].toLowerCase()))];
    return { ...o, keys: keys.length ? (likely.length ? likely : keys) : guess.length === 1 ? guess : [], own: env.length === 1 ? found.get(env[0]) ?? null : null };
  });

  const narrow = (keep: (o: typeof prepared[number]) => boolean) => { const kept = prepared.filter(keep); if (kept.length && kept.length < prepared.length) prepared.splice(0, prepared.length, ...kept); };
  if (project) narrow(o => o.projects.some(p => glob(p, project)));
  const inHost = [...new Set(hosts.slice(0, 5).flatMap(h => named(h, names)))], inProject = named(project, names);
  const run = [...new Set(prepared.map(o => o.own).filter(n => n !== null))];
  // The address is the best evidence. The pipeline settles it when an address could mean several.
  const failedIn = [inHost, inProject, run].reduce<string[]>((left, next) => { if (!left.length) return next; const both = left.filter(n => next.includes(n)); return both.length ? both : left; }, []);
  const failed = failedIn.length === 1 ? failedIn[0] : null;
  if (failed) narrow(o => o.own === failed);
  // A project such as "adviser-chromium" shows which kind of user it was for.
  const fits = (o: typeof prepared[number]) => Object.entries(o.set).filter(([k, v]) => !o.keys.includes(k) && isKnown(v) && /^[\w-]{2,}$/.test(v) && holds(project, v)).length;
  const best = Math.max(...prepared.map(fits));
  if (best > 0) narrow(o => fits(o) === best);

  const ways = new Map<string, Way>();
  for (const name of names) for (const o of prepared) {
    if (!o.keys.length) continue;
    const set = { ...o.set };
    for (const k of o.keys) set[k] = set[k] && isKnown(set[k]) ? (same(set[k], name) ? set[k] : like(set[k], name)) : name;
    const missing = Object.keys(set).filter(k => !isKnown(set[k]));
    for (const k of missing) delete set[k];
    ways.set(JSON.stringify([name, Object.entries(set).sort(), o.config]), { environment: name, set, config: o.config && isKnown(o.config) ? o.config : null, missing, variant: null });
  }
  const list = [...ways.values()];
  for (const w of list) {
    const others = list.filter(o => o !== w && o.environment === w.environment);
    if (others.length) w.variant = [...Object.entries(w.set).filter(([k, v]) => others.some(o => o.set[k] !== v)).map(([k, v]) => (hides(k) ? k : `${k}=${v}`)), ...(others.some(o => o.config !== w.config) && w.config ? [w.config] : [])].join(', ') || 'another way';
  }
  return { names, ways: list, failedIn: failed, source: input.source, reads, chooses: prepared.some(o => o.keys.length > 0) };
}

/** Variables whose values are kept off the screen. */
export const hides = (name: string) => /pass|pwd|secret|token|key|cred|auth|conn/i.test(name);

/** Reads everything there is to know about how a test was run. Only names and pipeline files are read: never the values in .env files. */
export async function findWays(input: { root: string; configs: string[]; build: BuildRun | null; hosts: string[]; project: string }): Promise<Ways> {
  const { root, configs, build, hosts, project } = input;
  const folder = [dirname(configs[0]), root].find(f => existsSync(join(f, 'package.json'))) ?? root;
  const npm: Record<string, string> = await readFile(join(folder, 'package.json'), 'utf8').then(t => { const s = JSON.parse(t).scripts; return s && typeof s === 'object' ? Object.fromEntries(Object.entries(s).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}; }).catch(() => ({}));
  const top = realpathSync(await repoTop(root));
  const inside = async (path: string) => {
    const full = resolve(top, path);
    if (!full.startsWith(top + sep) || !/\.ya?ml$/i.test(full)) return null;
    try { return realpathSync(full).startsWith(top + sep) && (await stat(full)).size < 1_000_000 ? await readFile(full, 'utf8') : null; } catch { return null; }
  };
  const [names, reads, paths] = await Promise.all([environmentNames(root), Promise.all(configs.slice(0, 10).map(variablesRead)).then(l => [...new Set(l.flat())]), filesIn(top, 4, f => /\.ya?ml$/i.test(f) && !/^(?:pnpm-lock|docker-compose)/i.test(f))]);
  // Read up front, as following a template can't wait.
  const files = new Map<string, string>();
  for (const p of paths.slice(0, 400)) { const r = relative(top, p).split(sep).join('/'), text = await inside(r); if (text !== null) files.set(r, text); }
  const context = {
    parameters: build?.parameters ?? {}, variables: build?.variables ?? {}, npm,
    file: (path: string, from: string) => { const p = path.startsWith('/') ? path.slice(1) : join(dirname(from), path).split(sep).join('/'); const text = files.get(p); return text === undefined ? null : { path: p, text }; },
  };

  const logged = build?.logs.flatMap(l => readLog(l, npm)) ?? [];
  let commands = build?.expanded ? readPipeline(build.expanded, 'azure-pipelines.yml', context) : [];
  let source: Ways['source'] = commands.length ? 'build' : 'pipeline';
  const wanted = build?.yamlPath?.replace(/^\/+/, '');
  if (!commands.length && wanted && files.has(wanted)) commands = readPipeline(files.get(wanted)!, wanted, context);
  // The log has the real values, but not the variables a step was given.
  if (logged.length) {
    const agrees = (c: TestCommand, l: TestCommand) => Object.entries(l.set).every(([k, v]) => !c.set[k] || !isKnown(c.set[k]) || !isKnown(v) || c.set[k] === v) && c.projects.every(p => !isKnown(p) || l.projects.includes(p));
    const joined = logged.flatMap(l => { const fit = commands.filter(c => agrees(c, l)); return (fit.length ? fit : [null]).map(c => (c ? { ...c, set: { ...c.set, ...Object.fromEntries(Object.entries(l.set).filter(([, v]) => isKnown(v))) }, projects: l.projects, config: l.config ?? c.config } : l)); });
    commands = joined;
    source = 'build';
  }
  if (!commands.length) {
    for (const [path, text] of files) if (/^(?:steps|jobs|stages|extends):/m.test(text) && !/^parameters:/m.test(text.split(/^(?:steps|jobs|stages|extends):/m)[0]) || /^(?:trigger|pr|pool|schedules|resources):/m.test(text)) commands.push(...readPipeline(text, path, context));
    commands = commands.slice(0, 200);
  }
  if (!commands.length) { commands = Object.values(npm).flatMap(s => readScript(s, {}, {}, npm)); source = 'config'; }
  return chooseWays({ commands, names, reads, hosts, project, source });
}

/** The top of the repository, where pipelines usually are. */
export async function repoTop(folder: string): Promise<string> {
  for (let at = resolve(folder), i = 0; i < 5; i++) { if (existsSync(join(at, '.git'))) return at; const up = dirname(at); if (up === at) break; at = up; }
  return resolve(folder);
}
