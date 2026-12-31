import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { findOperation } from './apidocs.ts';
import { editorEnv } from './ask.ts';
import type { Docs } from './docs.ts';
import { filesIn, repoTop } from './environments.ts';
import { Follower, readCode, type FoundTest, type Mark } from './follow.ts';
import type { Store } from './ingest.ts';
import { functionAt, inspect, isCheck, shape, type Inspected, type Spot } from './inspect.ts';
import { listTests, same, type ListedTest, type Listing } from './listing.ts';
import { clean, locate, privateValues, RerunError, stopTree, type Layout, type Reruns } from './reruns.ts';
import { readTraffic } from './traffic.ts';
import type { Address, ApiDoc, ApiOperation, DocCoverage, Finding, FindingKind, SuiteCall, SuiteScan, SuiteTest } from '../shared/types.ts';

type Row = Record<string, any>;
interface Call { method: string | null; url: string | null; host: string | null; text: string }
interface Read { stamp: string; /** Other folders and files it depends on. */ watch: string[]; listed: boolean; problem: string | null; at: number; folder: string; files: number; names: string[]; tests: Omit<SuiteTest, 'last' | 'flaky'>[]; calls: Call[][]; findings: Record<FindingKind, Finding[]>; notes: string[] }

const MOST_FILES = 3000, MOST_TIME = 3 * 60_000, RUNS = 50, TRACES = 60, TRACE_TIME = 15_000;
const TEST_FILE = /\.(?:spec|test|setup|e2e)\.[cm]?[jt]sx?$/, CODE = /(?<!\.d)\.[cm]?[jt]sx?$/;
const none = (): Record<FindingKind, Finding[]> => ({ only: [], unawaited: [], unchecked: [], flaky: [], wait: [], selector: [], skipped: [], unseen: [], duplicate: [], unused: [] });

/** Fits Playwright's tests to the ones read from the code. Several of its tests can come from one, made in a loop. */
export function pair(read: FoundTest[], list: ListedTest[]): { read: FoundTest | null; list: ListedTest }[] {
  const name = (t: { path: string[]; title: string }) => [...t.path, t.title].join(' › ');
  return list.map(l => {
    const line = read.filter(r => r.line === l.line && same(r.file) === same(l.at));
    return { list: l, read: line.find(r => name(r) === name(l)) ?? line.find(r => r.title === l.title) ?? line.find(r => like(name(r)).test(name(l))) ?? line[0] ?? read.find(r => name(r) === name(l)) ?? null };
  });
}
/** A name with gaps, such as “{type} signs in”, as a pattern. */
const like = (made: string) => new RegExp(`^${made.split(/\{[^{}]*\}/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');

/** Playwright's file patterns, as far as they're commonly used. */
export function globToRegex(glob: string): RegExp {
  let out = '', closers: string[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i], next = glob[i + 1];
    if ('@?*+'.includes(c) && next === '(') { out += '(?:'; closers.push(c === '@' ? ')' : `)${c}`); i++; }
    else if (c === '*' && next === '*') { out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') { out += '(?:'; closers.push(')'); }
    else if ((c === '}' || c === ')') && closers.length) out += closers.pop();
    else if (c === ',' && closers.length) out += '|';
    else if (c === '|' || c === '[' || c === ']') out += c;
    else out += c.replace(/[.+^$()\\{}]/, '\\$&');
  }
  try { return new RegExp(`(?:^|/)${out}$`); } catch { return /$^/; }
}

/** The part of an address that shows which endpoint it is. Pieces that can't be known stand in for an ID. Null when there's nothing to go on. */
export function endpointUrl(a: Pick<Address, 'parts'>): string | null {
  const text = a.parts.map(p => (p.kind === 'unknown' || p.kind === 'hidden' ? '\ufffc' : p.text)).join('').replace(/[?#].*$/s, '');
  const path = /^https?:\/\//i.test(text) ? text.replace(/^https?:\/\/[^/]*/i, '') : text.replace(/^[^/]*/, '');
  const pieces = path.split('/').filter(Boolean).map(s => (s.includes('\ufffc') ? '0' : s));
  return pieces.some(s => s !== '0') ? `https://any.invalid/${pieces.join('/')}` : null;
}

const inFolder = (file: string, folder: string) => same(file).startsWith(same(folder) + sep);
/** The deepest folder that holds everything, so long as it isn't a whole drive or someone's home. */
function around(folder: string, files: string[]): string {
  let at = folder;
  while (files.some(f => !inFolder(f, at))) { const up = dirname(at); if (up === at || up.split(sep).length < 4) return folder; at = up; }
  return at;
}

/** Reads the whole test suite: what's in it, what's worth fixing, and which documented endpoints it calls. Playwright lists the tests, and none are run. */
export class Suite {
  private readonly reruns: Reruns; private readonly store: Store; private readonly docs: Docs;
  private read: Read | null = null;
  private job: { asking: boolean; done: number; total: number; since: number } | null = null;
  private problem: string | null = null;
  private stopped = false;
  private running = new Set<ChildProcess>();
  private recorded = new Map<string, { method: string; url: string }[]>();
  constructor(reruns: Reruns, store: Store, docs: Docs) { this.reruns = reruns; this.store = store; this.docs = docs; reruns.closing.push(() => { this.stopped = true; for (const child of this.running) stopTree(child); }); }

  private choice(): { config: string | null; environment: string | null } {
    const row = this.store.db.prepare("SELECT value FROM settings WHERE key = 'suite'").get() as Row | undefined;
    try { const { config, environment } = JSON.parse(row?.value ?? '{}'); return { config: config ?? null, environment: environment ?? null }; } catch { return { config: null, environment: null }; }
  }
  /** Sets which config to use, and the environment to load it with. */
  choose(choice: { config: string | null; environment: string | null }) { this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('suite', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(choice)); }

  /** Changes when the choices do, or any file it read. */
  private async stamp(layout: Layout, watch: string[]): Promise<string> {
    const { config, run, set } = layout, folder = dirname(config);
    const found = (await Promise.all([...new Set([folder, ...watch.filter(w => !CODE.test(w))])].map(d => filesIn(d, 12, f => CODE.test(f))))).flat();
    const files = [...new Set([...found, ...watch.filter(w => CODE.test(w)), ...await filesIn(folder, 4, f => /\.(?:json|ya?ml)$/.test(f) || /^\.env/.test(f))])].sort();
    return createHash('sha1').update(JSON.stringify([config, run, set, await Promise.all(files.map(async f => [f, await stat(f).then(s => s.mtimeMs, () => 0)]))])).digest('hex');
  }

  /** The latest scan, or how far a new one has got. Starts one when the code has changed. */
  async view(fresh = false): Promise<SuiteScan> {
    if (this.job) return { status: 'scanning', ...this.job };
    if (this.problem) { const message = this.problem; this.problem = null; throw new Error(message); }
    const job = this.job = { asking: true, done: 0, total: 0, since: Date.now() };
    try {
      const layout = await this.reruns.layout(this.choice());
      if (!fresh && this.read && this.read.stamp === await this.stamp(layout, this.read.watch)) { const read = this.read; this.job = null; return { ...await this.compare(read), ...this.described(layout) }; }
      void this.scan(layout, job).then(r => { this.read = r; }, e => { console.error(e); this.problem = 'The scan stopped because of a problem. The terminal running Proscenium has the details.'; }).finally(() => { this.job = null; });
      return { status: 'scanning', ...job };
    } catch (e) {
      this.job = null;
      if (e instanceof RerunError) return { status: 'setup', message: e.message };
      throw e;
    }
  }
  private described(l: Layout) { return { config: l.configName, configs: l.configs, environment: l.environment?.id ?? null, environments: l.environments }; }

  /** Asks the project's own Playwright for its tests. */
  private async list(layout: Layout, importers: (file: string) => string[]): Promise<Listing> {
    const { root, config, run, environment } = layout, none: Listing = { tests: null, dirs: [], problem: null, broken: [], left: [], folder: null };
    let cli: string;
    try { ({ cli } = await locate(config)); } catch (e) { if (e instanceof RerunError) return { ...none, problem: e.message }; throw e; }
    const folders = [root, dirname(config)], editor = editorEnv([root, dirname(config), await repoTop(root)]);
    const secrets = [...Object.values(editor), ...Object.values(run)].filter(v => v.length >= 6).concat(await privateValues(root, environment?.name.split(' ')[0] ?? ''));
    return listTests({ cli, config, folders, env: { ...this.reruns.config.base, ...editor, ...run }, running: this.running, importers, clean: line => clean(line, secrets) });
  }

  private async scan(layout: Layout, job: { asking: boolean; done: number; total: number }): Promise<Read> {
    const { root: home, config, set, names } = layout, folder = dirname(config), notes = new Set<string>(), findings = none();
    const short = (f: string) => relative(home, f).split(sep).join('/');
    const top = await repoTop(home), follow = (root: string) => new Follower({ root, folder, config, vars: set, hidden: [], complete: false });
    const code = async (dirs: string[]) => { const all = new Map<string, string>(); for (const d of new Set(dirs)) for (const f of await filesIn(d, 12, n => CODE.test(n))) if (!all.has(same(f))) all.set(same(f), f); return all; };
    const nearby = await code([folder]), scout = follow(top);
    const listing = await this.list(layout, broken => {
      // Everything that needs this file, however indirectly.
      const needs = new Set([same(broken)]), importing = [...nearby.values()].map(f => [f, scout.imports(f).map(same)] as const);
      for (let size = 0; size !== needs.size;) { size = needs.size; for (const [f, uses] of importing) if (uses.some(u => needs.has(u))) needs.add(same(f)); }
      return [...nearby.values()].filter(f => needs.has(same(f)));
    });
    job.asking = false;
    const until = Date.now() + MOST_TIME;
    // Its test files can be outside the config's folder, or in a hidden one.
    const dirs = [folder, ...listing.dirs.filter(d => existsSync(d))], every = await code(dirs), listed = new Map<string, ListedTest[]>();
    for (const t of listing.tests ?? []) { const key = same(t.file); if (!every.has(key)) every.set(key, t.file); listed.set(key, [...(listed.get(key) ?? []), t]); }
    const watch = [...listing.dirs, ...[...listed.keys()].map(k => every.get(k)!)], stamp = await this.stamp(layout, watch);
    const root = around(top, [...every.values()]), follower = follow(root);
    for (const t of listing.tests ?? []) follower.declared.add(`${same(t.at)}:${t.line}`);
    const base = follower.project(''), patterns = follower.matches().map(m => (typeof m === 'string' ? globToRegex(m) : m));
    const named = (f: string) => { const path = f.split(sep).join('/'); return TEST_FILE.test(path) || patterns.some(p => { p.lastIndex = 0; return p.test(path); }); };
    const left = new Set(listing.left.map(same)), isTest = (f: string) => (listing.tests ? listed.has(same(f)) || (left.has(same(f)) && named(f)) : named(f));
    const all = [...every.values()].sort((a, b) => Number(isTest(b)) - Number(isTest(a)) || a.localeCompare(b)), files = all.slice(0, MOST_FILES);
    if (all.length > files.length) notes.add(`There are ${all.length.toLocaleString('en')} code files, so only the first ${MOST_FILES.toLocaleString('en')} were read.`);
    let testFiles = files.filter(isTest);
    // Without Playwright's list, a file with an unusual name can still be told by what's in it.
    if (!listing.tests && !testFiles.length) testFiles = files.filter(f => /\b(?:test|it)(?:\.\w+)*\s*\(/.test(readCode(f).text));
    job.total = files.length + testFiles.length;
    for (const b of listing.broken.slice(0, 5)) notes.add(`Playwright couldn’t load ${short(b.file)}: ${b.message}`);
    if (listing.tests && listing.left.length) notes.add(`Tests in ${listing.left.filter(named).length} ${listing.left.filter(named).length === 1 ? 'file' : 'files'} that couldn’t be loaded come from reading the code instead, so some may be missing.`);

    const inspected = new Map<string, Inspected>();
    for (const f of files) { if (this.stopped) break; inspected.set(f, inspect(f)); job.done++; await breathe(); }

    // Following each test shows which functions it reaches, and so which findings are its own.
    const found: (object | null)[] = [], calls: Call[][] = [], tests: Read['tests'] = [], reached = new Map<object, number[]>(), unsure: number[] = [];
    const checks = [...inspected.values()].flatMap(c => c.spots.filter(s => s.kind === 'check')), checking = new Map<object, Spot[]>();
    for (const s of checks) for (const o of s.owners) checking.set(o, [...(checking.get(o) ?? []), s]);
    let late = false, lostTests = 0;
    for (const f of testFiles) {
      const own = follower.testsIn(f), theirs = listed.get(same(f));
      const pairs: { read: FoundTest | null; list: ListedTest | null }[] = theirs ? pair(own, theirs) : own.map(read => ({ read, list: null }));
      const followed = new Map<FoundTest, { opened: Address[]; reach: Follower['reach'] }>();
      for (const { read: t, list } of pairs) {
        if (this.stopped) break;
        await breathe();
        const id = tests.length, name = list ?? t!, line = list?.line ?? t!.line, at = list && same(list.at) !== same(f) ? list.at : f;
        const node = t ? (t.fn as { node: object }).node : list && existsSync(at) && inFolder(at, root) ? functionAt(at, line) : null;
        let known = t && followed.get(t);
        if (t && !known && !(late ||= Date.now() > until)) { const opened = follower.opens(t, base); followed.set(t, known = { opened, reach: follower.reach }); }
        const opened = known?.opened ?? [], every = known?.reach.all ?? new Set(node ? [node] : []), body = known?.reach.body ?? every, lost = known?.reach.lost ?? [];
        if (!known) lostTests++;
        const marks: Mark[] = [...t?.marks ?? [], ...known?.reach.marks ?? []];
        for (let s: FoundTest['suite'] | null = t?.suite ?? null; s; s = s.parent) marks.push(...s.marks);
        for (const fn of every) reached.set(fn, [...(reached.get(fn) ?? []), id]);
        const skips = marks.filter(m => m.how === 'skip' || m.how === 'fixme'), skipped = list?.skipped || skips.some(m => m.sure);
        tests.push({ title: name.title, path: name.path, file: short(f), line, state: skipped ? 'skipped' : skips.length ? 'sometimes' : 'runs' });
        found.push(node);
        calls.push(opened.filter(a => a.kind === 'call').map(a => ({ method: a.method, url: endpointUrl(a), host: a.host, text: a.text })));
        for (const m of marks) if (m.how === 'only' || m.how === 'skip' || m.how === 'fixme') {
          const place = findings[m.how === 'only' ? 'only' : 'skipped'], file = short(join(follower.top, m.file)), known = place.find(x => x.file === file && x.line === m.line);
          if (known) { if (!known.tests.includes(id)) known.tests.push(id); } else place.push({ text: m.how === 'only' ? 'Only this runs, and everything else is left out' : [m.how === 'fixme' ? 'Marked as needing a fix' : m.sure ? 'Always skipped' : 'Skipped in some cases', m.reason].filter(Boolean).join(': '), code: false, file, line: m.line, tests: [id] });
        }
        if (skipped && !skips.length) findings.skipped.push({ text: 'Always skipped', code: false, file: short(f), line, tests: [id] });
        const has = [...body].some(fn => (checking.get(fn) ?? []).some(s => s.text !== 'throw' || fn === node));
        if (!has && !/\.setup\./.test(f) && !skipped) { if (!known || lost.some(n => !isCheck(n)) || !body.size) unsure.push(id); else if (!lost.length) findings.unchecked.push({ text: [...name.path, name.title].join(' › '), code: false, file: short(f), line, tests: [id] }); }
      }
      job.done++;
      await breathe();
    }
    if (late) notes.add(`Reading the code was stopped after ${MOST_TIME / 60_000} minutes, so some findings may be missing.`);
    else if (lostTests) notes.add(`The code of ${lostTests} ${lostTests === 1 ? 'test' : 'tests'} couldn’t be followed, so findings and API calls for ${lostTests === 1 ? 'it' : 'them'} may be missing.`);
    if (unsure.length) notes.add(`${unsure.length} ${unsure.length === 1 ? 'test has' : 'tests have'} no checks that could be found, but also ${unsure.length === 1 ? 'uses' : 'use'} code that couldn’t be followed, so ${unsure.length === 1 ? 'it isn’t' : 'they aren’t'} listed.`);

    const loaded = new Set(follower.files()), near = new Set([...loaded].map(dirname)), testSide = (f: string) => loaded.has(f) || [...near].some(d => d !== folder && (dirname(f) === d || f.startsWith(d + sep)));
    for (const [f, { spots }] of inspected) if (!listing.tests || isTest(f) || !named(f)) // Not test files this config leaves out.
      for (const s of spots) if (s.kind !== 'check' && testSide(f)) {
      const users = [...new Set(s.owners.flatMap(o => reached.get(o) ?? []))].sort((a, b) => a - b);
      findings[s.kind].push({ text: s.text, code: true, file: short(f), line: s.line, tests: users });
    }
    for (const kind of ['wait', 'selector', 'unawaited'] as const) findings[kind].sort((a, b) => b.tests.length - a.tests.length || a.file.localeCompare(b.file) || a.line - b.line);

    // Tests made in a loop share their code, so they aren't copies of each other.
    const shapes = new Map<string, Map<object, number[]>>();
    for (const [i, node] of (found as any[]).entries()) {
      if (!node || node.body.type !== 'BlockStatement' || node.body.body.length < 2) continue;
      const key = shape(node, true), group = shapes.get(key) ?? new Map<object, number[]>();
      group.set(node, [...(group.get(node) ?? []), i]);
      shapes.set(key, group);
    }
    for (const group of shapes.values()) if (group.size > 1) {
      const ids = [...group.values()].flat(), exact = new Set([...group.keys()].map(n => shape(n, false))).size === 1;
      findings.duplicate.push({ text: exact ? `${ids.length} tests have exactly the same steps` : `${ids.length} tests have the same steps with different values`, code: false, file: tests[ids[0]].file, line: tests[ids[0]].line, tests: ids });
    }
    findings.duplicate.sort((a, b) => b.tests.length - a.tests.length);

    const mentions = new Map<string, number>(), declares = new Map<string, number>(), local = new Set<string>();
    for (const c of inspected.values()) { for (const [n, k] of c.names) mentions.set(n, (mentions.get(n) ?? 0) + k); for (const [n, k] of c.declares) declares.set(n, (declares.get(n) ?? 0) + k); for (const d of c.declared) if (d.label.startsWith('class ')) local.add(d.name); }
    // When the tests live beside the app, its code gets followed too, but only the tests' own helpers are looked at.
    const homes = new Set([...loaded].filter(f => !isTest(f) && !/\.config\.[cm]?[jt]s$/.test(f) && dirname(f) !== folder && /playwright/i.test(readCode(f).text)).map(dirname)), helper = (f: string) => homes.has(dirname(f));
    const isUnused = (n: string) => (mentions.get(n) ?? 0) <= (declares.get(n) ?? 0);
    if (files.length === all.length) for (const [f, c] of inspected) if (helper(f) && !isTest(f)) for (const d of c.declared) {
      // A class from a package may call its own methods, so only classes from here are looked at.
      if (!isUnused(d.name) || (d.owner !== null && !local.has(d.owner)) || (d.owner !== null && isUnused(d.label.split('.')[0]))) continue;
      findings.unused.push({ text: d.label, code: true, file: short(f), line: d.line, tests: [] });
    }
    for (const n of follower.notes) notes.add(n.replace('there may be more addresses than these', 'some findings may be missing'));
    return { stamp, watch, at: Date.now(), folder: home, listed: !!listing.tests, problem: listing.tests ? null : listing.problem, files: new Set(tests.map(t => t.file)).size, names, tests, calls, findings, notes: [...notes] };
  }

  /** Puts the scan beside the imported runs and API documents, which change more often than the code. */
  private async compare(read: Read): Promise<Omit<Extract<SuiteScan, { status: 'done' }>, 'config' | 'configs' | 'environment' | 'environments'>> {
    const { db } = this.store, findings = { ...read.findings, flaky: [] as Finding[], unseen: [] as Finding[] };
    const runs = db.prepare('SELECT id, started_at FROM runs WHERE is_sample = 0 AND rerun_of IS NULL ORDER BY started_at DESC LIMIT ?').all(RUNS) as Row[];
    const list = `(${runs.map(() => '?').join()})`, ids = runs.map(r => r.id as string);
    const rows = runs.length ? db.prepare(`SELECT t.file, t.path, t.title, t.id, t.outcome, t.run_id, MAX(r.started_at) at, SUM(t.outcome = 'flaky') flaky FROM tests t JOIN runs r ON r.id = t.run_id WHERE t.run_id IN ${list} GROUP BY t.file, t.path, t.title`).all(...ids) as Row[] : [];
    const byTitle = new Map<string, Row[]>(), used = new Set<Row>();
    for (const r of rows) byTitle.set(r.title, [...(byTitle.get(r.title) ?? []), r]);
    const ends = (a: string, b: string) => { const [x, y] = [a, b].map(f => `/${f.replaceAll('\\', '/').replace(/^(?:\.{0,2}\/)+/, '')}`); return x.endsWith(y) || y.endsWith(x); };
    const tests: SuiteTest[] = read.tests.map(t => {
      const name = [...t.path, t.title].join(' › '), gaps = /\{[^{}]+\}/.test(name), pattern = gaps ? like(name) : null;
      const hits = (byTitle.get(t.title) ?? (gaps ? rows : [])).filter(r => { const its = [...JSON.parse(r.path) as string[], r.title].join(' › '); return ends(r.file, t.file) && (its === name || !!pattern?.test(its)); });
      for (const h of hits) used.add(h);
      const last = hits.sort((a, b) => b.at - a.at)[0];
      return { ...t, last: last ? { testId: last.id, outcome: last.outcome, at: last.at } : null, flaky: hits.reduce((n, h) => n + h.flaky, 0) };
    });
    const about = (i: number) => ({ code: false, file: tests[i].file, line: tests[i].line, tests: [i] }), name = (i: number) => [...tests[i].path, tests[i].title].join(' › ');
    const uses = (kind: FindingKind) => new Set(findings[kind].flatMap(f => f.tests));
    const reasons: [Set<number>, string][] = [[uses('unawaited'), 'has a check that isn’t waited for'], [uses('wait'), 'uses a fixed wait'], [uses('selector'), 'uses a fragile selector']];
    for (const [i, t] of tests.entries()) {
      if (t.flaky) { const why = reasons.filter(([s]) => s.has(i)).map(([, w]) => w); findings.flaky.push({ ...about(i), text: `${name(i)}  ${why.length ? why.join(', ') : 'nothing in the code stands out'}` }); }
      if (runs.length && !t.last && t.state !== 'skipped') findings.unseen.push({ ...about(i), text: name(i) });
    }
    findings.flaky.sort((a, b) => tests[b.tests[0]].flaky - tests[a.tests[0]].flaky);
    const unknown = rows.filter(r => r.run_id === ids[0] && !used.has(r)).length;
    const { docs, others, unclear, traces } = await this.coverage(read, tests, ids);
    return { status: 'done', folder: read.folder, listed: read.listed, problem: read.problem, at: read.at, files: read.files, tests, findings, docs, others, unclear, runs: runs.length, since: runs.at(-1)?.started_at ?? null, unknown, traces, notes: read.notes };
  }

  private async coverage(read: Read, tests: SuiteTest[], runs: string[]): Promise<{ docs: DocCoverage[]; others: SuiteCall[]; unclear: number; traces: number }> {
    const docs = this.docs.list(), envs = new Set(read.names.map(n => n.toLowerCase()));
    // The same system often has an address for each environment, such as api.uat.example.com.
    const plain = (host: string) => host.toLowerCase().split(/[.-]/).filter(p => !envs.has(p)).join('.');
    const belongs = (doc: ApiDoc, host: string) => doc.hosts.some(h => h === host || plain(h) === plain(host));
    const hits = new Map<ApiOperation, { tests: Set<number>; skipped: Set<number>; recorded: number }>(), elsewhere = docs.map(() => new Map<string, number>());
    const hit = (o: ApiOperation) => { let h = hits.get(o); if (!h) hits.set(o, h = { tests: new Set(), skipped: new Set(), recorded: 0 }); return h; };
    const others = new Map<string, SuiteCall>();
    let unclear = 0;
    for (const [i, calls] of read.calls.entries()) for (const c of calls) {
      if (!c.url) { unclear++; continue; }
      let known = false, other = false;
      for (const [d, doc] of docs.entries()) {
        const own = !c.host || !doc.hosts.length || belongs(doc, c.host), operation = findOperation(doc.operations, c.method, c.url);
        if (!operation) continue;
        if (!own) { elsewhere[d].set(c.host!, (elsewhere[d].get(c.host!) ?? 0) + 1); other = true; continue; }
        known = true;
        hit(operation)[tests[i].state === 'skipped' ? 'skipped' : 'tests'].add(i);
        break;
      }
      if (!known && !other) { const key = `${c.method} ${c.text}`, o = others.get(key) ?? { method: c.method, text: c.text, tests: [] }; if (!o.tests.includes(i)) o.tests.push(i); others.set(key, o); }
    }

    // Traces also show the calls pages make for themselves, which the tests' code can't.
    let traces = 0;
    if (docs.length && runs.length) {
      const until = Date.now() + TRACE_TIME;
      const found = this.store.db.prepare(`SELECT a.sha FROM attachments a JOIN attempts p ON p.id = a.attempt_id JOIN tests t ON t.id = p.test_id JOIN runs r ON r.id = t.run_id
        WHERE t.run_id IN (${runs.map(() => '?').join()}) AND a.name = 'trace' AND a.sha IS NOT NULL GROUP BY t.key ORDER BY MAX(r.started_at) DESC LIMIT ?`).all(...runs, TRACES) as Row[];
      for (const { sha } of found) {
        let calls = this.recorded.get(sha);
        if (!calls) {
          const path = this.store.attachmentPath(sha);
          if (Date.now() > until || !existsSync(path)) continue;
          calls = await readTraffic(path).then(t => t.calls.filter(c => !c.mocked).map(c => ({ method: c.method, url: c.url })), () => []);
          this.recorded.set(sha, calls);
          if (this.recorded.size > 500) this.recorded.delete(this.recorded.keys().next().value!);
        }
        traces++;
        const seen = new Set<ApiOperation>();
        for (const c of calls) { const host = URL.parse(c.url)?.host; for (const doc of docs) if (host && belongs(doc, host)) { const o = findOperation(doc.operations, c.method, c.url); if (o) { seen.add(o); break; } } }
        for (const o of seen) hit(o).recorded++;
      }
    }
    return {
      docs: docs.map((doc, d) => ({
        id: doc.id, name: doc.title || doc.name, elsewhere: [...elsewhere[d]].map(([host, calls]) => ({ host, calls })),
        endpoints: doc.operations.map(o => { const h = hits.get(o); return { method: o.method, path: o.path, title: o.title, page: o.page, tests: [...h?.tests ?? []], skipped: [...h?.skipped ?? []], recorded: h?.recorded ?? 0 }; }),
      })),
      others: [...others.values()].sort((a, b) => b.tests.length - a.tests.length), unclear, traces,
    };
  }
}
