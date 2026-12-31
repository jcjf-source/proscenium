import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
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
  /** The Playwright projects that belong to it, when it's chosen by project and not by a variable. */
  projects?: string[];
  /** The one this test runs in there. */
  project?: string;
}
/** What loading the Playwright config showed. */
export interface Learned { projects: { name: string; baseURL: string | null }[]; /** Variables its code read while loading. */ reads: string[]; vars: Record<string, string>; problem: string | null }
/** What the user said when it couldn't be worked out. With no variable, the project's name decides. */
export interface Told { variable: string | null; names: string[] }
export interface Ways { names: string[]; ways: Way[]; /** The environment the test failed in, when that's clear. */ failedIn: string | null; source: 'build' | 'pipeline' | 'config' | 'playwright' | 'you'; /** Why the config couldn't be loaded, if that was tried. */ problem?: string | null; /** Whether there's a known way to choose an environment. */ chooses: boolean; /** Variables the config reads. */ reads: string[] }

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

/** Names environments usually have. The vague ones are only believed beside another. */
const USUAL = /^(?:dev|develop|development|test|testing|qa|sit|uat|int|integration|st|stg|stage|staging|pre|pre-?prod|preproduction|ppe|prod|production|live|prd|perf|nft|oat|sandbox|demo)(?:[-_]?\d{1,2})?$/i;
const VAGUE = /^(?:dev|develop|development|test|testing|int|integration|st|stage|pre|live|demo|sandbox)[-_]?\d*$/i;
const unique = (names: string[]) => [...new Map(names.map(n => [n.toLowerCase(), n])).values()];
/** The names that look like environments, so long as there are enough of them to be sure. */
function several(names: string[]): string[] {
  const found = unique(names.filter(n => USUAL.test(n)));
  return found.length > 1 && found.some(n => !VAGUE.test(n)) ? found : [];
}
/** Environments that have a settings file or folder each, such as configuration/uat.json or env/uat/.env. */
async function settingsNames(root: string): Promise<string[]> {
  const groups = new Map<string, string[]>();
  for (const f of await filesIn(root, 5, n => /\.(?:json|ya?ml|env|[cm]?[jt]s)$|^\.env/i.test(n))) {
    const path = relative(root, f).split(sep), file = path.pop()!, stem = file.replace(/\.(?:json|ya?ml|env|[cm]?[jt]s)$/i, '').split('.').pop()!;
    for (const [i, name] of [...path, stem].entries()) { const key = path.slice(0, i).join('/'), list = groups.get(key) ?? []; list.push(name); groups.set(key, list); }
  }
  return unique([...groups.values()].flatMap(several));
}
/** What a pipeline lets people pick for its environment. */
function offered(yaml: Iterable<string>): string[] {
  const found: string[] = [];
  for (const text of yaml) if (/^\s*values:/m.test(text)) try {
    const { parameters } = parse(text, { logLevel: 'silent' }) as { parameters?: unknown };
    if (Array.isArray(parameters)) for (const p of parameters) if (p && Array.isArray(p.values) && isLikely(String(p.name))) found.push(...p.values.map(String).filter((v: string) => /^[\w-]{1,40}$/.test(v)));
  } catch { /* not a pipeline that can be read */ }
  return unique(found);
}

/** Variables a Playwright config reads, following the files it imports, and any environments it names. */
export async function variablesRead(config: string): Promise<{ reads: string[]; mentions: string[] }> {
  const seen = new Set<string>(), names = new Set<string>(), words: string[] = [], queue = [config];
  while (queue.length && seen.size < 40) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = await readFile(path, 'utf8').catch(() => '');
    for (const m of text.matchAll(/process\.env(?:\??\.(\w+)|(?:\?\.)?\[['"`](\w+)['"`]\])/g)) names.add(m[1] ?? m[2]);
    words.push(...several([...text.matchAll(/['"`]([\w-]{2,20})['"`]|(?:^|[{,\s])([\w-]{2,20})\s*:/g)].map(m => m[1] ?? m[2])));
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)) for (const part of m[1].split(',')) { const n = part.trim().match(/^\w+/)?.[0]; if (n) names.add(n); }
    for (const m of text.matchAll(/(?:from|import|require\(|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = resolve(dirname(path), m[1]);
      const hit = [base, ...['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'].flatMap(x => [base + x, base.replace(/\.[cm]?js$/, '') + x, join(base, `index${x}`)])].find(p => /\.[cm]?[jt]s$/.test(p) && existsSync(p));
      if (hit) queue.push(hit);
    }
  }
  names.delete('CI');
  return { reads: [...names], mentions: unique(words) };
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

/** Variables that sound like they choose an environment, such as ENV, TEST_ENV, testEnvironment or ENV_NAME. */
const isLikely = (name: string) => !/^NODE_ENV$/i.test(name) && (/^(?:\w+_)?(?:ENV|ENVIRONMENT)(?:_?(?:NAME|TYPE))?$/i.test(name) || /[a-z](?:Env|Environment)(?:Name|Type)?$/.test(name) || /^(?:TEST|APP|TARGET)(?:ENV|ENVIRONMENT)$/i.test(name));
/** Variables that belong to the computer, not the tests. A pipeline's values for these are never used. */
const OWN = /^(?:PATH|PATHEXT|COMSPEC|SHELL|SYSTEMROOT|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|CI|TF_BUILD|FORCE_COLOR|BASH_ENV|NODE_(?!ENV$)\w+|LD_\w+|DYLD_\w+|NPM_\w+|PLAYWRIGHT_\w+|PW_?\w*|\w*_PROXY|(?:AGENT|SYSTEM|BUILD|PIPELINE)_\w+)$/i;
export const canChoose = (name: string) => !OWN.test(name) && !/^NODE_ENV$/i.test(name) && !hides(name);
const like = (old: string, name: string) => (old === old.toUpperCase() && old !== old.toLowerCase() ? name.toUpperCase() : old === old.toLowerCase() ? name.toLowerCase() : name);
const glob = (pattern: string, text: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i').test(text);

export function chooseWays(input: { commands: TestCommand[]; names: string[]; reads: string[]; hosts: string[]; project: string; source: Ways['source']; /** The variable that chooses the environment, when it's known for certain. */ variable?: string }): Ways {
  const { hosts, project, reads } = input;
  // A pipeline's own variables only matter when the config reads them.
  let options = (input.commands.length ? input.commands : [{ set: {}, ambient: {}, config: null, projects: [] }]).map(c => ({
    set: Object.fromEntries([...Object.entries(c.ambient).filter(([k]) => reads.includes(k)), ...Object.entries(c.set)].filter(([k]) => !OWN.test(k))), config: c.config, projects: c.projects.filter(isKnown),
  }));
  const { variable } = input, guess = variable ? [variable] : [...new Set([...reads, ...options.flatMap(o => Object.keys(o.set))].filter(n => isLikely(n) && !OWN.test(n)))];
  const found = new Map(input.names.map(n => [n.toLowerCase(), n]));
  if (guess.length === 1 && !variable) for (const o of options) { const v = o.set[guess[0]]; if (v && isKnown(v) && /^[\w-]{1,40}$/.test(v) && !found.has(v.toLowerCase())) found.set(v.toLowerCase(), v); }
  const names = [...found.values()];

  const prepared = options.map(o => {
    // The environment's variable is the one whose value is an environment. Failing that, the one that's named like it.
    const keys = variable ? [variable] : Object.keys(o.set).filter(k => k.toUpperCase() !== 'NODE_ENV' && isKnown(o.set[k]) && names.some(n => same(n, o.set[k])));
    const likely = keys.filter(isLikely);
    const env = [...new Set((likely.length ? likely : keys).filter(k => o.set[k]).map(k => o.set[k].toLowerCase()))];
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

/** A project's name in another environment. */
export const renamed = (project: string, from: string, to: string) => project.replace(new RegExp(`(^|[^a-z0-9])${from}(?=[^a-z0-9]|$)`, 'i'), (_: string, before: string) => before + to);

/** Environments chosen by picking a Playwright project, such as uat-adviser. Null when the projects aren't named that way. */
export function waysByProject(input: { projects: Learned['projects']; names: string[]; commands: TestCommand[]; hosts: string[]; project: string; reads: string[]; source: Ways['source'] }): Ways | null {
  const { projects, hosts, project } = input;
  const of = (name: string) => { const hit = named(name, input.names), usual = hit.length ? hit : name.split(/[^a-z0-9]+/i).filter(w => USUAL.test(w)); return usual.length === 1 ? usual[0] : null; };
  const own = projects.map(p => ({ ...p, environment: of(p.name) })).filter(p => p.environment !== null);
  const names = unique(own.map(p => p.environment!)).sort((a, b) => a.localeCompare(b));
  // One alone is probably what the config falls back to, with something else choosing it.
  if (names.length < 2 || !names.some(n => !VAGUE.test(n) || input.names.some(k => same(k, n)))) return null;
  const pick = (found: string[]) => (new Set(found.map(n => n.toLowerCase())).size === 1 ? names.find(n => same(n, found[0])) ?? null : null);
  const was = pick(named(project, names)), at = own.filter(p => p.baseURL && hosts.includes(URL.parse(p.baseURL)?.host ?? '')).map(p => p.environment!);
  const ways = names.flatMap((environment): Way[] => {
    const mine = own.filter(p => same(p.environment!, environment)).map(p => p.name);
    const here = !project ? undefined : was ? mine.find(n => same(n, renamed(project, was, environment))) : mine.length === 1 ? mine[0] : undefined;
    if (project && !here) return [];
    const set = Object.entries(input.commands.find(c => here && c.projects.some(p => same(p, here)))?.set ?? {}).filter(([k]) => !OWN.test(k));
    return [{ environment, set: Object.fromEntries(set.filter(([, v]) => isKnown(v))), missing: set.filter(([, v]) => !isKnown(v)).map(([k]) => k), config: null, variant: null, projects: mine, project: here }];
  });
  return ways.length ? { names: ways.map(w => w.environment), ways, failedIn: was ?? pick(at) ?? pick(hosts.slice(0, 5).flatMap(h => named(h, names))), source: input.source, reads: input.reads, chooses: true } : null;
}

/** Variables whose values are kept off the screen. */
export const hides = (name: string) => /pass|pwd|secret|token|key|cred|auth|conn/i.test(name);

/** Reads everything there is to know about how a test was run. Only names and pipeline files are read: never the values in .env files. */
export async function findWays(input: { root: string; configs: string[]; build: BuildRun | null; hosts: string[]; project: string; told?: Told | null; /** Loads the config, for when its text isn't enough. */ learn?: (config: string) => Promise<Learned> }): Promise<Ways> {
  const { root, configs, build, hosts, project } = input;
  const folder = [dirname(configs[0]), root].find(f => existsSync(join(f, 'package.json'))) ?? root;
  const npm: Record<string, string> = await readFile(join(folder, 'package.json'), 'utf8').then(t => { const s = JSON.parse(t).scripts; return s && typeof s === 'object' ? Object.fromEntries(Object.entries(s).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}; }).catch(() => ({}));
  const top = realpathSync(await repoTop(root));
  const inside = async (path: string) => {
    const full = resolve(top, path);
    if (!full.startsWith(top + sep) || !/\.ya?ml$/i.test(full)) return null;
    try { return realpathSync(full).startsWith(top + sep) && (await stat(full)).size < 1_000_000 ? await readFile(full, 'utf8') : null; } catch { return null; }
  };
  const [names, texts, paths] = await Promise.all([environmentNames(root), Promise.all(configs.slice(0, 10).map(variablesRead)), filesIn(top, 4, f => /\.ya?ml$/i.test(f) && !/^(?:pnpm-lock|docker-compose)/i.test(f))]);
  const reads = [...new Set(texts.flatMap(t => t.reads))];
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
  const given = { commands, hosts, project }, enough = (w: Ways) => w.chooses && w.names.length > 0;
  const { told, learn } = input;
  if (told?.variable) return chooseWays({ ...given, names: told.names, reads: [...new Set([told.variable, ...reads])], source: 'you', variable: told.variable });
  let found = chooseWays({ ...given, names, reads, source });
  if (enough(found) && !told) return found;

  // Files such as .env.uat are the clearest sign, but plenty of projects have none.
  let more = told ? told.names : names.length ? names : unique([...offered(files.values()), ...await settingsNames(root)]);
  if (!told && more.length && enough(found = chooseWays({ ...given, names: more, reads, source }))) return found;
  if (!learn) return { ...found, names: more };
  const named_ = commands.find(c => c.config && isKnown(c.config))?.config?.replaceAll('\\', '/').split('/').pop();
  const learned = await learn(configs.find(c => basename(c) === named_) ?? configs[0]), all = [...new Set([...reads, ...learned.reads])];
  const by = waysByProject({ ...given, projects: learned.projects, names: more, reads: all, source: told ? 'you' : 'playwright' });
  if (by || told) return by ?? { ...found, names: more, ways: [], chooses: false, reads: all, problem: learned.problem };
  if (!names.length) more = unique([...more, ...all.filter(n => isLikely(n) && !OWN.test(n)).map(n => learned.vars[n] ?? '').filter(v => /^[\w-]{1,40}$/.test(v)), ...(more.length ? [] : texts.flatMap(t => t.mentions))]);
  // Several can sound right in the code. The one it really read while loading settles it.
  const read = learned.reads.filter(n => isLikely(n) && !OWN.test(n));
  found = chooseWays({ ...given, names: more, reads: all, source: 'playwright', variable: read.length === 1 ? read[0] : undefined });
  if (enough(found)) return found;
  return { ...found, names: more, problem: learned.problem };
}

/** The top of the repository, where pipelines usually are. */
export async function repoTop(folder: string): Promise<string> {
  for (let at = resolve(folder), i = 0; i < 5; i++) { if (existsSync(join(at, '.git'))) return at; const up = dirname(at); if (up === at) break; at = up; }
  return resolve(folder);
}
