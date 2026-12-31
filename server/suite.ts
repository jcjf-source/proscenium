import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { findOperation } from './apidocs.ts';
import type { Docs } from './docs.ts';
import { filesIn, repoTop } from './environments.ts';
import { Follower, readCode, type FoundTest, type Mark } from './follow.ts';
import type { Store } from './ingest.ts';
import { inspect, isCheck, shape, type Inspected, type Spot } from './inspect.ts';
import { RerunError, type Reruns } from './reruns.ts';
import { readTraffic } from './traffic.ts';
import type { Address, ApiDoc, ApiOperation, DocCoverage, Finding, FindingKind, SuiteCall, SuiteScan, SuiteTest } from '../shared/types.ts';

type Row = Record<string, any>;
interface Call { method: string | null; url: string | null; host: string | null; text: string }
interface Read { stamp: string; at: number; folder: string; files: number; names: string[]; tests: Omit<SuiteTest, 'last' | 'flaky'>[]; calls: Call[][]; findings: Record<FindingKind, Finding[]>; notes: string[] }

const MOST_FILES = 3000, MOST_TIME = 3 * 60_000, RUNS = 50, TRACES = 60, TRACE_TIME = 15_000;
const TEST_FILE = /\.(?:spec|test|setup|e2e)\.[cm]?[jt]sx?$/, CODE = /(?<!\.d)\.[cm]?[jt]sx?$/;
const none = (): Record<FindingKind, Finding[]> => ({ only: [], unawaited: [], unchecked: [], flaky: [], wait: [], selector: [], skipped: [], unseen: [], duplicate: [], unused: [] });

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

/** Reads the whole test suite: what's in it, what's worth fixing, and which documented endpoints it calls. Nothing is run. */
export class Suite {
  private readonly reruns: Reruns; private readonly store: Store; private readonly docs: Docs;
  private read: Read | null = null;
  private job: { done: number; total: number } | null = null;
  private problem: string | null = null;
  private stopped = false;
  private recorded = new Map<string, { method: string; url: string }[]>();
  constructor(reruns: Reruns, store: Store, docs: Docs) { this.reruns = reruns; this.store = store; this.docs = docs; reruns.closing.push(() => { this.stopped = true; }); }

  /** The latest scan, or how far a new one has got. Starts one when the code has changed. */
  async view(fresh = false): Promise<SuiteScan> {
    if (this.job) return { status: 'scanning', ...this.job };
    if (this.problem) { const message = this.problem; this.problem = null; throw new Error(message); }
    const job = this.job = { done: 0, total: 0 };
    try {
      const layout = await this.reruns.layout(), folder = layout.project.folder;
      const files = (await filesIn(folder, 12, f => CODE.test(f))).sort();
      const stamp = createHash('sha1').update(JSON.stringify([layout.set, await Promise.all([...files, ...await filesIn(folder, 4, f => /\.(?:json|ya?ml)$/.test(f))].map(async f => [f, await stat(f).then(s => s.mtimeMs, () => 0)]))])).digest('hex');
      if (!fresh && this.read?.stamp === stamp) { this.job = null; return await this.compare(this.read); }
      job.total = files.length;
      void this.scan(layout, files, stamp, job).then(r => { this.read = r; }, e => { console.error(e); this.problem = 'The scan stopped because of a problem. The terminal running Proscenium has the details.'; }).finally(() => { this.job = null; });
      return { status: 'scanning', ...job };
    } catch (e) {
      this.job = null;
      if (e instanceof RerunError) return { status: 'setup', message: e.message };
      throw e;
    }
  }

  private async scan({ project, set, names }: Awaited<ReturnType<Reruns['layout']>>, all: string[], stamp: string, job: { done: number; total: number }): Promise<Read> {
    const root = await repoTop(this.reruns.config.folder!), until = Date.now() + MOST_TIME, notes = new Set<string>(), findings = none();
    const short = (f: string) => relative(project.folder, f).split(sep).join('/');
    const follower = new Follower({ root, folder: project.folder, config: project.config, vars: set, hidden: [], complete: false });
    const base = follower.project(''), patterns = follower.matches().map(m => (typeof m === 'string' ? globToRegex(m) : m));
    const files = all.slice(0, MOST_FILES);
    if (all.length > files.length) notes.add(`There are ${all.length.toLocaleString('en')} code files, so only the first ${MOST_FILES.toLocaleString('en')} were read.`);
    const isTest = (f: string) => { const path = f.split(sep).join('/'); return TEST_FILE.test(path) || patterns.some(p => { p.lastIndex = 0; return p.test(path); }); };
    const testFiles = files.filter(isTest);
    job.total = files.length + testFiles.length;

    const code = new Map<string, Inspected>();
    for (const f of files) { if (this.stopped) break; code.set(f, inspect(f)); job.done++; await breathe(); }

    // Following each test shows which functions it reaches, and so which findings are its own.
    const found: FoundTest[] = [], calls: Call[][] = [], tests: Read['tests'] = [], reached = new Map<object, number[]>(), unsure: number[] = [];
    const checks = [...code.values()].flatMap(c => c.spots.filter(s => s.kind === 'check')), checking = new Map<object, Spot[]>();
    for (const s of checks) for (const o of s.owners) checking.set(o, [...(checking.get(o) ?? []), s]);
    let late = false;
    for (const f of testFiles) {
      for (const t of follower.testsIn(f)) {
        if (this.stopped || (late ||= Date.now() > until)) break;
        await breathe();
        const opened = follower.opens(t, base), { all: every, body, marks: inside, lost } = follower.reach, id = tests.length;
        const marks: Mark[] = [...t.marks, ...inside];
        for (let s: FoundTest['suite'] | null = t.suite; s; s = s.parent) marks.push(...s.marks);
        for (const fn of every) reached.set(fn, [...(reached.get(fn) ?? []), id]);
        const skips = marks.filter(m => m.how === 'skip' || m.how === 'fixme');
        tests.push({ title: t.title, path: t.path, file: short(t.file), line: t.line, state: skips.some(m => m.sure) ? 'skipped' : skips.length ? 'sometimes' : 'runs' });
        found.push(t);
        calls.push(opened.filter(a => a.kind === 'call').map(a => ({ method: a.method, url: endpointUrl(a), host: a.host, text: a.text })));
        for (const m of marks) if (m.how === 'only' || m.how === 'skip' || m.how === 'fixme') {
          const list = findings[m.how === 'only' ? 'only' : 'skipped'], file = relative(project.folder, `${follower.top}${sep}${m.file.split('/').join(sep)}`).split(sep).join('/'), same = list.find(x => x.file === file && x.line === m.line);
          if (same) { if (!same.tests.includes(id)) same.tests.push(id); } else list.push({ text: m.how === 'only' ? 'Only this runs, and everything else is left out' : [m.how === 'fixme' ? 'Marked as needing a fix' : m.sure ? 'Always skipped' : 'Skipped in some cases', m.reason].filter(Boolean).join(': '), code: false, file, line: m.line, tests: [id] });
        }
        const own = (t.fn as { node: object }).node, has = [...body].some(fn => (checking.get(fn) ?? []).some(s => s.text !== 'throw' || fn === own));
        if (!has && !/\.setup\./.test(t.file) && !skips.some(m => m.sure)) { if (lost.some(n => !isCheck(n)) || !body.size) unsure.push(id); else if (!lost.length) findings.unchecked.push({ text: [...t.path, t.title].join(' › '), code: false, file: short(t.file), line: t.line, tests: [id] }); }
      }
      job.done++;
      await breathe();
    }
    if (late) notes.add(`The scan was stopped after ${MOST_TIME / 60_000} minutes, so only ${tests.length.toLocaleString('en')} tests are included.`);
    if (unsure.length) notes.add(`${unsure.length} ${unsure.length === 1 ? 'test has' : 'tests have'} no checks that could be found, but also ${unsure.length === 1 ? 'uses' : 'use'} code that couldn’t be followed, so ${unsure.length === 1 ? 'it isn’t' : 'they aren’t'} listed.`);

    const loaded = new Set(follower.files()), near = new Set([...loaded].map(dirname)), testSide = (f: string) => loaded.has(f) || [...near].some(d => d !== project.folder && (dirname(f) === d || f.startsWith(d + sep)));
    for (const [f, { spots }] of code) for (const s of spots) if (s.kind !== 'check' && testSide(f)) {
      const users = [...new Set(s.owners.flatMap(o => reached.get(o) ?? []))].sort((a, b) => a - b);
      findings[s.kind].push({ text: s.text, code: true, file: short(f), line: s.line, tests: users });
    }
    for (const kind of ['wait', 'selector', 'unawaited'] as const) findings[kind].sort((a, b) => b.tests.length - a.tests.length || a.file.localeCompare(b.file) || a.line - b.line);

    // Tests made in a loop share their code, so they aren't copies of each other.
    const shapes = new Map<string, Map<object, number[]>>();
    for (const [i, t] of found.entries()) {
      const { node } = t.fn as { node: any };
      if (node.body.type !== 'BlockStatement' || node.body.body.length < 2) continue;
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
    for (const c of code.values()) { for (const [n, k] of c.names) mentions.set(n, (mentions.get(n) ?? 0) + k); for (const [n, k] of c.declares) declares.set(n, (declares.get(n) ?? 0) + k); for (const d of c.declared) if (d.label.startsWith('class ')) local.add(d.name); }
    // When the tests live beside the app, its code gets followed too, but only the tests' own helpers are looked at.
    const homes = new Set([...loaded].filter(f => !isTest(f) && !/\.config\.[cm]?[jt]s$/.test(f) && dirname(f) !== project.folder && /playwright/i.test(readCode(f).text)).map(dirname)), helper = (f: string) => homes.has(dirname(f));
    const isUnused = (n: string) => (mentions.get(n) ?? 0) <= (declares.get(n) ?? 0);
    if (files.length === all.length) for (const [f, c] of code) if (helper(f) && !isTest(f)) for (const d of c.declared) {
      // A class from a package may call its own methods, so only classes from here are looked at.
      if (!isUnused(d.name) || (d.owner !== null && !local.has(d.owner)) || (d.owner !== null && isUnused(d.label.split('.')[0]))) continue;
      findings.unused.push({ text: d.label, code: true, file: short(f), line: d.line, tests: [] });
    }
    for (const n of follower.notes) notes.add(n.replace('there may be more addresses than these', 'some findings may be missing'));
    return { stamp, at: Date.now(), folder: project.folder, files: testFiles.filter(f => follower.testsIn(f).length).length, names, tests, calls, findings, notes: [...notes] };
  }

  /** Puts the scan beside the imported runs and API documents, which change more often than the code. */
  private async compare(read: Read): Promise<SuiteScan> {
    const { db } = this.store, findings = { ...read.findings, flaky: [] as Finding[], unseen: [] as Finding[] };
    const runs = db.prepare('SELECT id, started_at FROM runs WHERE is_sample = 0 AND rerun_of IS NULL ORDER BY started_at DESC LIMIT ?').all(RUNS) as Row[];
    const list = `(${runs.map(() => '?').join()})`, ids = runs.map(r => r.id as string);
    const rows = runs.length ? db.prepare(`SELECT t.file, t.path, t.title, t.id, t.outcome, t.run_id, MAX(r.started_at) at, SUM(t.outcome = 'flaky') flaky FROM tests t JOIN runs r ON r.id = t.run_id WHERE t.run_id IN ${list} GROUP BY t.file, t.path, t.title`).all(...ids) as Row[] : [];
    const byTitle = new Map<string, Row[]>(), used = new Set<Row>();
    for (const r of rows) byTitle.set(r.title, [...(byTitle.get(r.title) ?? []), r]);
    const ends = (a: string, b: string) => { const [x, y] = [a, b].map(f => `/${f.replaceAll('\\', '/').replace(/^(?:\.{0,2}\/)+/, '')}`); return x.endsWith(y) || y.endsWith(x); };
    const like = (made: string) => new RegExp(`^${made.split(/\{[^{}]*\}/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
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
    return { status: 'done', folder: read.folder, at: read.at, files: read.files, tests, findings, docs, others, unclear, runs: runs.length, since: runs.at(-1)?.started_at ?? null, unknown, traces, notes: read.notes };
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
