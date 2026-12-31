import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, parseExpression } from '@babel/parser';
import { parse as parseYaml } from 'yaml';
import type { Address, AddressPart } from '../shared/types.ts';
import { hides } from './environments.ts';
import { same } from './listing.ts';

/*
 * Follows a test's code to the addresses it opens, without running any of it.
 * It works like a very small interpreter: anything it can't know stays as a named
 * gap in the address, so the page can say what's missing instead of guessing.
 */

type Node = any;
type Lit = { k: 'lit'; v: number | boolean | null | undefined; at: Place | null };
type Str = { k: 'str'; parts: AddressPart[] };
type Obj = { k: 'obj'; props: Map<string, Value>; /** Whether it may hold things that couldn't be read. */ loose: boolean };
type Fn = { k: 'fn'; node: Node; scope: Scope; self: Value | null; name: string; getter?: boolean };
type Class = { k: 'class'; node: Node; scope: Scope; name: string; parent: Value | null; statics: Map<string, Value> };
type Inst = { k: 'inst'; cls: Class; fields: Map<string, Value> };
type Native = { k: 'native'; call: (args: Value[], node: Node) => Value; props?: Record<string, Value> };
type Value = Lit | Str | Obj | Fn | Class | Inst | Native
  | { k: 'arr'; items: Value[] } | { k: 'url'; parts: AddressPart[] } | { k: 'regex'; v: RegExp } | { k: 'env' }
  | { k: 'file'; path: string } | { k: 'test'; layers: Map<string, Value>[] } | { k: 'fixtures'; get: (name: string) => Value }
  /** Things from Playwright that open pages and make calls. A base of their own replaces the project's. */
  | { k: 'page' | 'request' | 'browser'; base?: Str | null } | { k: 'module'; module: Module }
  /** `web` marks something that came from Playwright, such as a locator or a response. */
  | { k: 'unknown'; part: AddressPart; web?: boolean };
interface Place { file: string; line: number }
interface Module { file: string; scope: Scope; exports: Map<string, () => Value>; stars: (() => Value)[]; cjs: Obj }
interface Suite { parent: Suite | null; title: string; hooks: { fn: Value; layers: Map<string, Value>[] }[]; uses: Value[]; marks: Mark[] }
/** Something that stops a test running, or runs it on its own. `sure` is false when it depends on something. */
export interface Mark { how: 'skip' | 'fixme' | 'only' | 'fail'; sure: boolean; reason: string | null; file: string; line: number }
export interface FoundTest { title: string; path: string[]; file: string; line: number; suite: Suite; fn: Value; layers: Map<string, Value>[]; marks: Mark[] }
/** What following a test reached: the functions and classes that ran, as pieces of code. `body` leaves out hooks and fixtures. */
export interface Reach { all: Set<Node>; body: Set<Node>; marks: Mark[]; /** Calls that couldn't be followed. */ lost: string[] }
/** What a statement did, when that ends the block it's in. */
type End = { how: 'return' | 'throw' | 'break'; value: Value; sure: boolean } | null;

class Scope {
  readonly parent: Scope | null; readonly file: string; self: Value | null = null;
  /** The class whose constructor or method this is, for `super`. */
  home: Class | null = null;
  readonly vars = new Map<string, { v?: Value; get?: () => Value }>();
  constructor(parent: Scope | null, file: string) { this.parent = parent; this.file = file; }
  find(name: string): { v?: Value; get?: () => Value } | null { for (let s: Scope | null = this; s; s = s.parent) { const b = s.vars.get(name); if (b) return b; } return null; }
  this(): Value | null { for (let s: Scope | null = this; s; s = s.parent) if (s.self) return s.self; return null; }
  owner(): Class | null { for (let s: Scope | null = this; s; s = s.parent) if (s.home) return s.home; return null; }
  set(name: string, v: Value) { this.vars.set(name, { v }); }
}
class TooMuch extends Error {}

export interface FollowOptions {
  /** Nothing outside this folder is read. */
  root: string;
  /** Where Playwright runs, which relative file paths start from. */
  folder: string;
  config: string;
  vars: Record<string, string>;
  /** Variables that are set but private. */
  hidden: string[];
  /** Whether `vars` is everything the config set, so one that isn't there really is empty. */
  complete: boolean;
}

const GAP = '\ufffc';
const MOST_STEPS = 250_000, DEEPEST = 60, LONGEST = 4000, LONGEST_MS = 2000;
const OTHER_RUNNERS = /^(?:node:test|bun:test|vitest|@?jest|mocha|ava|tap|uvu|cypress|@testing-library)\b/;
const plugins = ['typescript', 'jsx', 'decorators', 'explicitResourceManagement'] as any[];
const parsed = new Map<string, { at: number; ast: Node; text: string }>();
/** A file as pieces of code, or a null `ast` when it can't be read. Unchanged files give the same pieces each time. */
export function readCode(file: string): { ast: Node; text: string } {
  const at = statSync(file).mtimeMs, kept = parsed.get(file);
  if (kept?.at === at) return kept;
  const text = readFileSync(file, 'utf8');
  let ast: Node = null;
  try { ast = parse(text, { sourceType: 'unambiguous', plugins, errorRecovery: true, allowReturnOutsideFunction: true }).program; } catch { /* left out */ }
  const source = { at, ast, text };
  parsed.delete(file);
  if (parsed.size >= 4000) parsed.delete(parsed.keys().next().value!);
  parsed.set(file, source);
  return source;
}
const undef: Lit = { k: 'lit', v: undefined, at: null };
const isKnownPart = (p: AddressPart) => p.kind !== 'unknown' && p.kind !== 'hidden';
const flat = (parts: AddressPart[]) => parts.map(p => (isKnownPart(p) ? p.text : GAP)).join('');
const whole = (parts: AddressPart[]) => parts.every(isKnownPart);
const known = (v: Value): string | null => (v.k === 'str' || v.k === 'url') && whole(v.parts) ? flat(v.parts) : v.k === 'lit' && v.v !== undefined && v.v !== null ? String(v.v) : null;
/** Names of private things. An address can be called something like authUrl without being private. */
const isPrivate = (name: string, value: string) => (hides(name) || /user_?name|e-?mail/i.test(name)) && !/^https?:\/\/[^@?\s]*$/i.test(value);

/** Part of a pieced-together value, by position. A gap counts as one character. */
function cut(parts: AddressPart[], from: number, to = Infinity): AddressPart[] {
  const out: AddressPart[] = [];
  let at = 0;
  for (const p of parts) {
    const size = isKnownPart(p) ? p.text.length : 1, a = Math.max(from - at, 0), b = Math.min(to - at, size);
    if (a < b) out.push(isKnownPart(p) ? { ...p, text: p.text.slice(a, b) } : p);
    at += size;
  }
  return out;
}
/** An address relative to another, as a browser would work it out. */
function joinAddress(base: AddressPart[] | null, rel: AddressPart[]): AddressPart[] {
  const r = flat(rel);
  if (!base || /^[a-z][\w+.-]*:/i.test(r) || r.startsWith(GAP)) return rel;
  const b = flat(base), origin = b.match(/^[a-z][\w+.-]*:\/\/[^/?#]*/i)?.[0].length ?? 0;
  if (!r) return base;
  if (r.startsWith('//')) return [...cut(base, 0, b.indexOf(':') + 1), ...rel];
  if (r.startsWith('/')) return [...cut(base, 0, origin), ...rel];
  const path = b.search(/[?#]/) === -1 ? b.length : b.search(/[?#]/);
  if (r.startsWith('?') || r.startsWith('#')) return [...cut(base, 0, path), ...rel];
  const slash = b.lastIndexOf('/', path - 1);
  const slashed = slash >= origin ? cut(base, 0, slash + 1) : [...cut(base, 0, origin), { text: '/', kind: 'text' as const, name: null, file: null, line: null }];
  return [...slashed, ...cut(rel, r.startsWith('./') ? 2 : 0)];
}

/** Hides logins that ended up inside an address, wherever they came from. */
function mask(parts: AddressPart[]): AddressPart[] {
  const text = flat(parts), ranges: [number, number][] = [];
  for (const m of text.matchAll(/([?&#;][^=&#;]*(?:pass|pwd|secret|token|key|sig|code|auth|user_?name|e-?mail)[^=&#;]*=)([^&#;]+)/gi)) ranges.push([m.index + m[1].length, m.index + m[0].length]);
  for (const m of text.matchAll(/\/\/([^/?#@\s]+)@/g)) ranges.push([m.index + 2, m.index + 2 + m[1].length]);
  for (const m of text.matchAll(/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g)) ranges.push([m.index, m.index + m[0].length]);
  let out = parts;
  for (const [from, to] of ranges.sort((a, b) => b[0] - a[0])) out = [...cut(out, 0, from), { text: '', kind: 'hidden', name: null, file: null, line: null }, ...cut(out, to)];
  return out;
}

export class Follower {
  private readonly o: FollowOptions;
  private readonly root: string;
  private readonly modules = new Map<string, Module>();
  private readonly vars: Map<string, string>;
  private steps = 0;
  private until = 0;
  private depth = 0;
  /** Set while following something that may not happen. */
  private maybe = 0;
  private via: string[] = [];
  /** The file being followed. */
  private at = '';
  private opened: Address[] = [];
  private suite: Suite | null = null;
  private tests: FoundTest[] = [];
  private found = new Map<string, FoundTest[]>();
  private uses: Value[] = [];
  private settings: { project: Value; config: Value } = { project: undef, config: undef };
  /** The config has projects, but not one that's clearly this test's. */
  private lost = false;
  private base: AddressPart[] | null = null;
  readonly notes = new Set<string>();
  /** What the last test reached. */
  reach: Reach = { all: new Set(), body: new Set(), marks: [], lost: [] };
  private inBody = false;
  /** Where Playwright says tests are made, as lines in files. Finds them however they're made. */
  declared = new Set<string>();
  private isDeclared(node: Node, scope: Scope, args: Value[]) { return !!this.suite && args.some(a => a.k === 'fn') && this.declared.has(`${same(scope.file)}:${node.loc.start.line}`); }

  constructor(options: FollowOptions) {
    this.o = options;
    this.root = realpathSync(options.root);
    this.vars = new Map(Object.entries(options.vars));
  }

  /* What it's asked ---------------------------------------------------------- */

  /** The address the config gives a project, as far as the code shows. */
  project(name: string): AddressPart[] | null {
    const config = this.config(), projects = this.prop(config, 'projects', null);
    const list = projects.k === 'arr' ? projects.items : [];
    // A name can be only partly known, such as one that includes the type of user.
    const could = (p: Value) => { const n = this.text(this.prop(p, 'name', null)); return n.some(x => !isKnownPart(x)) && new RegExp(`^${flat(n).split(GAP).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name); };
    const maybe = list.filter(could), own = list.find(p => known(this.prop(p, 'name', null)) === name) ?? (list.length === 1 ? list[0] : maybe.length === 1 ? maybe[0] : null);
    this.lost = !own && (list.length > 0 || projects.k === 'unknown');
    this.settings = { project: own ? this.prop(own, 'use', null) : undef, config: this.prop(config, 'use', null) };
    const url = [this.prop(this.settings.project, 'baseURL', null), this.prop(this.settings.config, 'baseURL', null)].find(v => !this.isEmpty(v));
    return this.lost ? null : url ? this.text(url) : null;
  }
  private config(): Value {
    this.begin();
    return this.guard(() => { const m = this.load(this.o.config); return m ? this.exported(m, 'default') : undef; }) ?? undef;
  }

  /** Patterns for test files the config sets for itself or its projects. */
  matches(): (string | RegExp)[] {
    const config = this.config(), projects = this.prop(config, 'projects', null);
    const all = [config, ...(projects.k === 'arr' ? projects.items : [])].map(c => this.prop(c, 'testMatch', null)).flatMap(v => (v.k === 'arr' ? v.items : [v]));
    return all.flatMap<string | RegExp>(v => (v.k === 'regex' ? [v.v] : v.k === 'str' && known(v) ? [known(v)!] : []));
  }
  /** The files each file imports, as far as they're in this folder. */
  imports(file: string): string[] {
    const found: string[] = [];
    for (const n of readCode(file).ast?.body ?? []) if (n.source && n.importKind !== 'type' && n.exportKind !== 'type') { const f = this.resolveModule(n.source.value, file); if (f) found.push(f); }
    return found;
  }
  /** The folder file names are given from. */
  get top(): string { return this.root; }
  /** The files that have been followed so far. */
  files(): string[] { return [...this.modules.keys()]; }

  /** The tests in a file, once it's been followed. */
  testsIn(file: string): FoundTest[] {
    const kept = this.found.get(file);
    if (kept) return kept;
    this.tests = [];
    this.suite = { parent: null, title: '', hooks: [], uses: [], marks: [] };
    this.begin();
    this.guard(() => this.load(file));
    this.suite = null;
    this.found.set(file, this.tests);
    return this.tests;
  }

  /** The pages and calls one test makes, including in its hooks and fixtures. `base` is what relative addresses are added to. */
  opens(test: FoundTest, base: AddressPart[] | null): Address[] {
    this.opened = [];
    this.reach = { all: new Set(), body: new Set(), marks: [], lost: [] };
    this.begin();
    this.base = base;
    const suites: Suite[] = [];
    for (let s: Suite | null = test.suite; s; s = s.parent) suites.unshift(s);
    this.uses = suites.flatMap(s => s.uses).reverse();
    const cache = new Map<string, Value>();
    const run = (fn: Value, layers: Map<string, Value>[]) => this.call(fn, [this.fixtures(layers, cache)], null);
    this.guard(() => {
      const top = test.layers;
      // Some fixtures run for every test.
      for (const layer of top) for (const [name, v] of layer) if (v.k === 'arr' && known(this.prop(v.items[1] ?? undef, 'auto', null)) === 'true') this.fixture(name, top, top.length - 1, cache);
      for (const s of suites) for (const h of s.hooks) run(h.fn, h.layers);
      this.inBody = true;
      run(test.fn, top);
    });
    this.inBody = false;
    return this.opened;
  }

  private begin() { this.steps = 0; this.until = Date.now() + LONGEST_MS; }
  private step() { if (++this.steps > MOST_STEPS || (this.steps % 500 === 0 && Date.now() > this.until)) throw new TooMuch(); }
  private guard<T>(work: () => T): T | null {
    try { return work(); } catch (e) {
      if (!(e instanceof TooMuch || e instanceof RangeError)) throw e;
      this.notes.add('The code was too long to follow all the way, so there may be more addresses than these.');
      return null;
    } finally { this.depth = 0; this.maybe = 0; this.via = []; }
  }

  /* Playwright --------------------------------------------------------------- */

  private fixtures(layers: Map<string, Value>[], cache: Map<string, Value>): Value { return { k: 'fixtures', get: name => this.fixture(name, layers, layers.length - 1, cache) }; }
  private fixture(name: string, layers: Map<string, Value>[], top: number, cache: Map<string, Value>): Value {
    const key = `${name} ${top}`, kept = cache.get(key);
    if (kept) return kept;
    // In case it needs itself.
    cache.set(key, this.gap(name, null));
    let found: Value | null = null, at = top;
    if (top === layers.length - 1) for (const from of [...this.uses, this.settings.project, this.settings.config]) { const v = from.k === 'obj' ? from.props.get(name) : undefined; if (v && !this.isEmpty(v)) { found = v; break; } }
    if (name === 'baseURL' && found && !this.uses.some(u => u.k === 'obj' && u.props.has('baseURL'))) found = null;
    if (!found) for (; at >= 0; at--) { const v = layers[at].get(name); if (v) { found = v; break; } }
    // A project can set its own value for an option, so its usual value may be wrong.
    if (found?.k === 'arr') found = this.lost && known(this.prop(found.items[1] ?? undef, 'option', null)) === 'true' ? this.gap(name, null) : found.items[0] ?? undef;
    let value: Value;
    if (found?.k === 'fn') {
      let given: Value | null = null;
      const use: Native = { k: 'native', call: args => { given ??= args[0] ?? undef; return undef; } };
      this.via.push(`the ${name} fixture`);
      const inBody = this.inBody;
      this.inBody = false;
      this.call({ ...found, name: '' }, [{ k: 'fixtures', get: other => this.fixture(other, layers, other === name ? at - 1 : layers.length - 1, cache) }, use], null);
      this.inBody = inBody;
      this.via.pop();
      value = given ?? this.gap(name, null);
    } else if (found) value = found;
    else if (name === 'page' || name === 'context') value = { k: 'page' };
    else if (name === 'request') value = { k: 'request' };
    else if (name === 'browser' || name === 'playwright') value = { k: 'browser' };
    else if (name === 'baseURL') value = this.base ? { k: 'str', parts: this.base } : undef;
    else value = this.gap(name, null);
    cache.set(key, value);
    return value;
  }

  private fetched(args: Value[], node: Node, scope?: Scope): Value {
    if (args[0]) this.open('call', this.verb(args[1], 'GET'), args[0], null, node, scope?.file ?? this.at);
    return { ...this.gap('a response', node) as Extract<Value, { k: 'unknown' }>, web: true };
  }
  /** The method in some options. Without one, it's the usual. */
  private verb(options: Value | undefined, usual: string): string | null {
    if (!options || this.isEmpty(options)) return usual;
    const set = options.k === 'obj' ? options.props.get('method') : undefined;
    return set ? known(set)?.toUpperCase() ?? null : options.k === 'obj' && !options.loose ? usual : null;
  }

  private open(kind: Address['kind'], method: string | null, target: Value, base: Str | null | undefined, node: Node, file: string) {
    if (target.k === 'regex' || this.isEmpty(target)) return;
    const own = this.uses.map(u => (u.k === 'obj' ? u.props.get('baseURL') : undefined)).find(v => v && !this.isEmpty(v));
    const parts = joinAddress(base?.parts ?? (own ? this.text(own) : this.base), this.text(target));
    if (/^(?:about|data|blob|javascript|file):/i.test(flat(parts))) return;
    const found = toAddress(parts, { kind, method, file: this.short(file), line: node?.loc?.start.line ?? null, via: [...new Set(this.via)], sometimes: this.maybe > 0 });
    if (this.opened.length < 100 && !this.opened.some(o => o.text === found.text && o.line === found.line && o.file === found.file)) this.opened.push(found);
  }

  /** `kind` is the last part of something like test.describe.skip. */
  private onTest(t: Extract<Value, { k: 'test' }>, name: string, args: Value[], node: Node, scope: Scope, kind = name): Value {
    const fn = args.findLast(a => a.k === 'fn'), title = args[0] ? this.shown(args[0]) : '', titled = args[0]?.k === 'str' || args[0]?.k === 'unknown';
    const mark = (sure: boolean, reason: string | null): Mark[] => (kind === 'skip' || kind === 'fixme' || kind === 'only' || kind === 'fail' ? [{ how: kind, sure, reason, file: this.short(scope.file), line: node.loc.start.line }] : []);
    switch (name) {
      case '': case 'only': case 'skip': case 'fixme': case 'fail': case 'slow':
        if (fn?.k === 'fn' && this.suite && titled && fn !== args[0]) {
          const path: string[] = [];
          for (let s: Suite | null = this.suite; s; s = s.parent) if (s.title) path.unshift(s.title);
          if (this.tests.length < 5000) this.tests.push({ title, path, file: scope.file, line: node.loc.start.line, suite: this.suite, fn, layers: t.layers, marks: mark(true, null) });
        } else if (name && name !== 'only' && name !== 'slow') {
          // Inside a test or a group, with or without a condition.
          const when = args[0] ? (args[0].k === 'fn' ? null : this.truth(args[0])) : true;
          if (when !== false) (this.suite?.marks ?? this.reach.marks).push(...mark(when === true && !this.maybe, args[1]?.k === 'str' ? this.shown(args[1]) : null));
        }
        return undef;
      case 'describe':
        if (fn && this.suite) {
          const outer: Suite = this.suite;
          this.suite = { parent: outer, title: titled ? title : '', hooks: [], uses: [], marks: mark(true, null) };
          this.call(fn, [], node);
          this.suite = outer;
        }
        return undef;
      case 'beforeEach': case 'beforeAll': if (fn) this.suite?.hooks.push({ fn, layers: t.layers }); return undef;
      case 'use': if (args[0]) this.suite?.uses.push(args[0]); return undef;
      case 'step': return fn ? this.call(fn, [], node) : undef;
      case 'extend': return { k: 'test', layers: [...t.layers, args[0]?.k === 'obj' ? args[0].props : new Map()] };
      default: return this.gap(name, node, scope);
    }
  }

  private external(name: string): Value | null {
    const native = (call: Native['call'], props?: Native['props']): Native => ({ k: 'native', call, props });
    const object = (props: Record<string, Value>): Obj => ({ k: 'obj', props: new Map(Object.entries({ ...props })), loose: true });
    const read = native(args => { const p = this.path(args[0]); return p ? { k: 'file', path: p } : this.gap('a file', null); });
    const data = native((args, node) => (args[0]?.k === 'file' ? this.data(args[0].path) : this.gap('data', node)));
    const paths = (fn: (...p: string[]) => string) => native((args, node) => { const all = args.map(known); return all.every(a => a !== null) ? this.str(fn(...all as string[])) : this.gap('a path', node); });
    switch (name.replace(/^node:/, '')) {
      case '@playwright/test': case 'playwright/test':
        return object({
          test: { k: 'test', layers: [] }, request: { k: 'browser' }, chromium: { k: 'browser' }, firefox: { k: 'browser' }, webkit: { k: 'browser' },
          defineConfig: native(args => args.slice(1).reduce((a, b) => this.merge(a, b), args[0] ?? undef)),
          mergeTests: native(args => ({ k: 'test', layers: args.flatMap(a => (a.k === 'test' ? a.layers : [])) })),
        });
      // They all make calls the same way, near enough.
      case 'axios': case 'got': case 'ky': case 'supertest': return object({ default: { k: 'request', base: null }, axios: { k: 'request', base: null }, got: { k: 'request', base: null } });
      case 'node-fetch': case 'cross-fetch': case 'undici': { const f = native((args, node) => this.fetched(args, node)); return object({ default: f, fetch: f }); }
      case 'path': { const p = object({ join: paths(join), resolve: paths((...a) => resolve(this.o.folder, ...a)), dirname: paths(dirname), basename: paths(basename), sep: this.str(sep) }); p.props.set('default', p); return p; }
      case 'fs': case 'fs/promises': case 'fs-extra': { const f = object({ readFileSync: read, readFile: read, readJsonSync: native((args, node) => { const p = this.path(args[0]); return p ? this.data(p) : this.gap('a file', node); }), existsSync: native(args => { const p = this.path(args[0]); return p ? { k: 'lit', v: existsSync(p), at: null } : this.gap('a file', null); }) }); f.props.set('default', f); f.props.set('promises', f); return f; }
      case 'url': return object({ fileURLToPath: native((args, node) => { const u = args[0] && known(args[0]); try { return u ? this.str(fileURLToPath(u)) : this.gap('a path', node); } catch { return this.gap('a path', node); } }), URL: this.global('URL')! });
      case 'module': return object({ createRequire: native(args => { const from = args[0] && this.path(args[0]); return native((a, node) => this.require(a[0], from || this.o.config, node)); }) });
      case 'process': return this.global('process');
      case 'yaml': case 'js-yaml': { const y = object({ load: data, parse: data }); y.props.set('default', y); return y; }
      default: return null;
    }
  }

  /* Files -------------------------------------------------------------------- */

  private names = new Map<string, string>();
  private short(file: string): string { let name = this.names.get(file); if (name === undefined) { name = relative(this.root, file).split(sep).join('/'); this.names.set(file, name); } return name; }
  private inside(path: string): string | null {
    try { const real = realpathSync(path); return real.startsWith(this.root + sep) && statSync(real).isFile() && statSync(real).size < 2_000_000 ? real : null; } catch { return null; }
  }
  private path(v: Value | undefined): string | null {
    const text = v && known(v);
    if (!text) return null;
    try { return text.startsWith('file:') ? fileURLToPath(text) : isAbsolute(text) ? text : resolve(this.o.folder, text); } catch { return null; }
  }

  /** Reads settings from a JSON or YAML file, remembering where each came from. Other files, such as .env, are never opened. */
  private data(path: string): Value {
    const file = this.inside(path);
    if (!file || !/\.(?:json|ya?ml)$/i.test(file)) return this.gap(basename(path), null);
    let content: unknown;
    try { const text = readFileSync(file, 'utf8').replace(/^\ufeff/, ''); content = /\.json$/i.test(file) ? JSON.parse(text) : parseYaml(text); } catch { return this.gap(basename(path), null); }
    const from = this.short(file);
    const turn = (v: unknown, names: string[]): Value => {
      if (Array.isArray(v)) return { k: 'arr', items: v.slice(0, 1000).map((x, i) => turn(x, [...names, String(i)])) };
      if (v && typeof v === 'object') return { k: 'obj', loose: false, props: new Map(Object.entries(v).map(([k, x]) => [k, turn(x, [...names, k])])) };
      const name = names.filter(n => !/^\d+$/.test(n)).join('.');
      if (typeof v === 'string') return { k: 'str', parts: [isPrivate(names.findLast(n => !/^\d+$/.test(n)) ?? '', v) ? { text: '', kind: 'hidden', name, file: from, line: null } : { text: v, kind: 'setting', name, file: from, line: null }] };
      return { k: 'lit', v: v as Lit['v'], at: null };
    };
    return turn(content, []);
  }

  private find(base: string): string | null {
    const stem = base.replace(/\.[cm]?jsx?$/, '');
    for (const p of [base, ...['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '.json'].flatMap(x => [base + x, stem + x]), ...['.ts', '.js', '.mts', '.mjs'].map(x => join(base, `index${x}`))]) {
      if (/\.(?:[cm]?[jt]sx?|json)$/.test(p) && existsSync(p)) { const real = this.inside(p); if (real) return real; }
    }
    return null;
  }
  private aliases = new Map<string, { base: string; paths: [string, string[]][]; plain: boolean } | null>();
  /** Short names for folders, such as @pages, from the nearest tsconfig. */
  private alias(name: string, from: string): string | null {
    for (let dir = dirname(from); dir.startsWith(this.root); dir = dirname(dir)) {
      let known = this.aliases.get(dir);
      if (known === undefined) { known = this.readTsconfig(join(dir, 'tsconfig.json'), 0); this.aliases.set(dir, known); }
      if (known) {
        for (const [pattern, targets] of known.paths) {
          const [before, after] = pattern.split('*');
          const hit = after === undefined ? name === pattern : name.startsWith(before) && name.endsWith(after) && name.length >= before.length + after.length;
          if (hit) for (const t of targets) { const f = this.find(resolve(known.base, t.replace('*', after === undefined ? '' : name.slice(before.length, name.length - after.length)))); if (f) return f; }
        }
        return known.plain ? this.find(resolve(known.base, name)) : null;
      }
      if (dir === dirname(dir)) break;
    }
    return null;
  }
  private readTsconfig(path: string, depth: number): { base: string; paths: [string, string[]][]; plain: boolean } | null {
    const file = this.inside(path);
    if (!file || depth > 5) return null;
    // It allows comments, so it's read as code.
    let at: Node;
    try { at = parseExpression(readFileSync(file, 'utf8').replace(/^\ufeff/, '')); } catch { return null; }
    const turn = (n: Node): any => (n.type === 'ObjectExpression' ? Object.fromEntries(n.properties.map((p: Node) => [p.key.value ?? p.key.name, turn(p.value)])) : n.type === 'ArrayExpression' ? n.elements.map(turn) : n.value);
    const { extends: parent, compilerOptions: c = {} } = turn(at) ?? {};
    const above = typeof parent === 'string' && parent.startsWith('.') ? this.readTsconfig(resolve(dirname(file), parent.endsWith('.json') ? parent : `${parent}.json`), depth + 1) : null;
    const base = typeof c.baseUrl === 'string' ? resolve(dirname(file), c.baseUrl) : null;
    if (!c.paths) return base ? { base, paths: above?.paths ?? [], plain: true } : above ?? { base: dirname(file), paths: [], plain: false };
    return { base: base ?? dirname(file), paths: Object.entries(c.paths).filter((e): e is [string, string[]] => Array.isArray(e[1])), plain: !!base };
  }

  private resolveModule(name: string, from: string): string | null { return name.startsWith('.') ? this.find(resolve(dirname(from), name)) : isAbsolute(name) ? this.find(name) : this.alias(name, from); }
  /** What an import gives, or null when it's a package that isn't followed. */
  private import(name: string, from: string): Value | null {
    const own = name.startsWith('.') ? null : this.external(name);
    if (own) return own;
    const file = this.resolveModule(name, from);
    if (!file) return null;
    if (extname(file) === '.json') { const d = this.data(file); return { k: 'obj', loose: false, props: new Map([...(d.k === 'obj' ? d.props : []), ['default', d]]) }; }
    const module = this.load(file);
    return module && { k: 'module', module };
  }
  private require(name: Value | undefined, from: string, node: Node): Value {
    const text = name && known(name);
    const got = text ? this.import(text, from) : null;
    if (got?.k === 'module' && got.module.cjs.props.has('exports') && !got.module.exports.size) return got.module.cjs.props.get('exports')!;
    if (!got && text && /^[@\w]/.test(text) && !OTHER_RUNNERS.test(text)) return { k: 'obj', loose: true, props: new Map<string, Value>([['test', { k: 'test', layers: [] }]]) };
    return got ?? this.gap(text ?? 'a file', node);
  }

  private load(path: string): Module | null {
    const file = this.inside(path);
    if (!file) return null;
    const known = this.modules.get(file);
    if (known) return known;
    const source = readCode(file);
    if (!source.ast) this.notes.add(`${this.short(file)} couldn’t be read as code.`);
    const scope = new Scope(null, file), exports: Obj = { k: 'obj', props: new Map(), loose: false };
    const module: Module = { file, scope, exports: new Map(), stars: [], cjs: { k: 'obj', props: new Map([['exports', exports as Value]]), loose: false } };
    this.modules.set(file, module);
    scope.set('module', module.cjs); scope.set('exports', exports);
    scope.set('__dirname', this.str(dirname(file))); scope.set('__filename', this.str(file));
    if (!source.ast) return module;
    const outer = { via: this.via, maybe: this.maybe };
    this.via = []; this.maybe = 0;
    this.block(source.ast.body, scope, module);
    this.via = outer.via; this.maybe = outer.maybe;
    return module;
  }
  private exported(m: Module, name: string, seen = new Set<Module>()): Value {
    if (seen.has(m)) return undef;
    seen.add(m);
    const own = m.exports.get(name);
    if (own) return own();
    for (const star of m.stars) { const s = star(), v = s.k === 'module' ? this.exported(s.module, name, seen) : name === 'default' ? undef : this.prop(s, name, null); if (v !== undef && !this.isEmpty(v)) return v; }
    const cjs = m.cjs.props.get('exports')!;
    if (!m.exports.size && !(cjs.k === 'obj' && !cjs.props.size)) return name === 'default' ? cjs : this.prop(cjs, name, null);
    return undef;
  }

  /* Values ------------------------------------------------------------------- */

  private str(text: string, at: Place | null = null): Str { return { k: 'str', parts: [{ text, kind: 'text', name: null, file: at && this.short(at.file), line: at?.line ?? null }] }; }
  private code(node: Node, scope: Scope): string { const text = (parsed.get(scope.file)?.text.slice(node.start, node.end) ?? '').replace(/^await\s+/, '').replace(/\s+/g, ' '); return text.length > 40 ? `${text.slice(0, 39)}…` : text; }
  private gap(name: string, node: Node, scope?: Scope): Value {
    return { k: 'unknown', part: { text: '', kind: 'unknown', name: scope && node ? this.code(node, scope) || name : name, file: scope && node ? this.short(scope.file) : null, line: node?.loc?.start.line ?? null } };
  }
  private isEmpty(v: Value) { return v.k === 'lit' && (v.v === undefined || v.v === null); }
  private text(v: Value): AddressPart[] {
    if (v.k === 'str' || v.k === 'url') return v.parts;
    if (v.k === 'lit') return [{ text: String(v.v), kind: 'text', name: null, file: v.at && this.short(v.at.file), line: v.at?.line ?? null }];
    if (v.k === 'arr') return v.items.flatMap((x, i) => [...(i ? [this.str(',').parts[0]] : []), ...this.text(x)]);
    return [v.k === 'unknown' ? v.part : { text: '', kind: 'unknown', name: 'a value', file: null, line: null }];
  }
  private shown(v: Value) { return this.text(v).map(p => (isKnownPart(p) ? p.text : `{${p.name}}`)).join(''); }
  /** Whether it counts as true. Null when that can't be known. */
  private truth(v: Value): boolean | null {
    if (v.k === 'lit') return !!v.v;
    if (v.k === 'unknown') return null;
    if (v.k === 'str') return v.parts.some(p => isKnownPart(p) && p.text) || v.parts.some(p => p.kind === 'hidden') ? true : whole(v.parts) ? false : null;
    return true;
  }
  private same(a: Value, b: Value): boolean | null {
    if (a.k === 'unknown' || b.k === 'unknown') return null;
    if (a.k === 'lit' && b.k === 'lit') return a.v === b.v;
    const x = known(a), y = known(b);
    if (x !== null && y !== null) return a.k === b.k && x === y;
    return a.k === 'str' && b.k === 'str' ? null : a === b;
  }
  private merge(a: Value, b: Value): Value {
    if (a.k !== 'obj' || b.k !== 'obj') return this.isEmpty(b) ? a : b;
    const props = new Map(a.props);
    for (const [k, v] of b.props) props.set(k, k === 'use' && props.has(k) ? this.merge(props.get(k)!, v) : v);
    return { k: 'obj', props, loose: a.loose || b.loose };
  }
  /** One value from two that depend on something unknown. */
  private either(a: Value, b: Value, node: Node, scope: Scope): Value { const x = known(a); return x !== null && x === known(b) ? a : a === b ? a : this.gap('', node, scope); }

  private prop(v: Value, name: string, node: Node, scope?: Scope): Value {
    const web = v.k === 'page' || v.k === 'request' || v.k === 'browser' || (v.k === 'unknown' && v.web);
    const lost = (): Value => { const g = this.gap(name, node, scope); return web && g.k === 'unknown' ? { ...g, web: true } : g; };
    switch (v.k) {
      case 'obj': { const p = v.props.get(name); return p ? (p.k === 'fn' && p.getter ? this.call({ ...p, getter: false, self: v }, [], node) : p.k === 'fn' && !p.self && p.node.type !== 'ArrowFunctionExpression' ? { ...p, self: v } : p) : v.loose ? lost() : undef; }
      case 'inst': {
        const own = v.fields.get(name);
        if (own) return own;
        const method = this.method(v.cls, name, false);
        if (method) return method.getter ? this.call({ ...method, getter: false, self: v }, [], node) : { ...method, self: v };
        return lost();
      }
      case 'class': { for (let c: Value | null = v; c?.k === 'class'; c = c.parent) { const s = c.statics.get(name) ?? this.method(c, name, true); if (s) return s.k === 'fn' && s.getter ? this.call({ ...s, getter: false, self: v }, [], node) : s.k === 'fn' ? { ...s, self: s.self ?? v } : s; } return lost(); }
      case 'arr': return name === 'length' ? { k: 'lit', v: v.items.length, at: null } : /^\d+$/.test(name) ? v.items[Number(name)] ?? undef : lost();
      case 'env': {
        if (this.o.hidden.includes(name)) return { k: 'str', parts: [{ text: '', kind: 'hidden', name, file: null, line: null }] };
        const value = this.vars.get(name);
        if (value !== undefined) return { k: 'str', parts: [isPrivate(name, value) ? { text: '', kind: 'hidden', name, file: null, line: null } : { text: value, kind: 'variable', name, file: scope ? this.short(scope.file) : null, line: node?.loc?.start.line ?? null }] };
        return this.o.complete ? undef : { k: 'unknown', part: { text: '', kind: 'unknown', name, file: scope ? this.short(scope.file) : null, line: node?.loc?.start.line ?? null } };
      }
      case 'lit': return this.isEmpty(v) ? undef : lost();
      case 'fixtures': return v.get(name);
      case 'module': return this.exported(v.module, name);
      case 'native': return v.props?.[name] ?? lost();
      case 'page': return name === 'request' ? { k: 'request', base: v.base } : lost();
      case 'browser': return name === 'request' ? v : ['chromium', 'firefox', 'webkit'].includes(name) ? v : lost();
      case 'url': {
        const t = flat(v.parts), origin = t.match(/^[a-z][\w+.-]*:\/\/[^/?#]*/i)?.[0].length ?? 0, path = t.slice(origin).search(/[?#]/), end = path === -1 ? t.length : origin + path;
        if (name === 'href') return { k: 'str', parts: v.parts };
        if (name === 'origin') return { k: 'str', parts: cut(v.parts, 0, origin) };
        if (name === 'host' || name === 'hostname') return { k: 'str', parts: cut(v.parts, t.indexOf('//') + 2, name === 'hostname' ? origin - (t.slice(0, origin).match(/:\d+$/)?.[0].length ?? 0) : origin) };
        if (name === 'pathname') return { k: 'str', parts: cut(v.parts, origin, end) };
        if (name === 'searchParams') {
          const add = (args: Value[]) => { v.parts = [...v.parts, ...this.str(flat(v.parts).includes('?') ? '&' : '?').parts, ...this.text(args[0] ?? undef), ...this.str('=').parts, ...this.text(args[1] ?? undef)]; return undef; };
          return { k: 'obj', loose: true, props: new Map<string, Value>([['set', { k: 'native', call: add }], ['append', { k: 'native', call: add }]]) };
        }
        return lost();
      }
      case 'str': { if (name === 'length') { const t = known(v); return t === null ? lost() : { k: 'lit', v: t.length, at: null }; } return lost(); }
      default: return lost();
    }
  }
  private method(cls: Class, name: string, fixed: boolean): Fn | null {
    for (let c: Value | null = cls; c?.k === 'class'; c = c.parent) {
      const m = c.node.body.body.find((n: Node) => (n.type === 'ClassMethod' || n.type === 'ClassPrivateMethod') && n.kind !== 'constructor' && n.kind !== 'set' && !!n.static === fixed && n.body && keyName(n) === name);
      if (m) { const scope = new Scope(c.scope, c.scope.file); scope.home = c; return { k: 'fn', node: m, scope, self: null, name: `${cls.name}.${name}`, getter: m.kind === 'get' }; }
    }
    return null;
  }

  /* Calls -------------------------------------------------------------------- */

  private mark(node: Node) { this.reach.all.add(node); if (this.inBody) this.reach.body.add(node); }
  private call(fn: Value, args: Value[], node: Node): Value {
    if (fn.k === 'native') return fn.call(args, node);
    if (fn.k !== 'fn') return this.gap('a result', node);
    if (++this.depth > DEEPEST) { this.depth--; return this.gap(fn.name, node); }
    this.mark(fn.node);
    const scope = new Scope(fn.scope, fn.scope.file);
    if (fn.self) scope.self = fn.self;
    const named = fn.name && fn.node.type !== 'ArrowFunctionExpression' || fn.name;
    if (named) this.via.push(fn.name);
    try {
      this.params(fn.node.params, args, scope);
      if (fn.node.body.type !== 'BlockStatement') return this.eval(fn.node.body, scope);
      const end = this.block(fn.node.body.body, scope);
      if (end?.how !== 'return') return undef;
      return end.sure ? end.value : this.either(end.value, undef, node ?? fn.node, node ? scope : scope);
    } finally { if (named) this.via.pop(); this.depth--; }
  }
  private params(params: Node[], args: Value[], scope: Scope, inst?: Inst) {
    params.forEach((p, i) => {
      if (p.type === 'TSParameterProperty') { this.bind(p.parameter, args[i] ?? undef, scope); const id = p.parameter.left ?? p.parameter; if (inst && id.name) inst.fields.set(id.name, scope.find(id.name)!.v!); return; }
      if (p.type === 'RestElement') return this.bind(p.argument, { k: 'arr', items: args.slice(i) }, scope);
      if (p.name !== 'this') this.bind(p, args[i] ?? undef, scope);
    });
  }

  private construct(cls: Class, args: Value[], inst: Inst, node: Node) {
    if (++this.depth > DEEPEST) { this.depth--; return; }
    this.mark(cls.node);
    const fields = () => {
      const scope = new Scope(cls.scope, cls.scope.file);
      scope.self = inst; scope.home = cls;
      for (const m of cls.node.body.body) if ((m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty' || m.type === 'ClassAccessorProperty') && !m.static && !m.declare) inst.fields.set(keyName(m), m.value ? this.named(this.eval(m.value, scope), `${cls.name}.${keyName(m)}`) : undef);
    };
    const ctor = cls.node.body.body.find((m: Node) => m.type === 'ClassMethod' && m.kind === 'constructor' && m.body);
    if (!ctor) { if (cls.parent?.k === 'class') this.construct(cls.parent, args, inst, node); fields(); this.depth--; return; }
    const scope = new Scope(cls.scope, cls.scope.file);
    scope.self = inst; scope.home = cls;
    if (cls.parent) scope.set('super()', { k: 'native', call: a => { if (cls.parent?.k === 'class') this.construct(cls.parent, a, inst, node); fields(); return undef; } });
    else fields();
    this.params(ctor.params, args, scope, inst);
    this.block(ctor.body.body, scope);
    this.depth--;
  }
  private named(v: Value, name: string): Value { return v.k === 'fn' && !v.name ? { ...v, name } : v; }

  private evalCall(node: Node, scope: Scope): Value {
    const callee = strip(node.callee);
    this.at = scope.file;
    const args = () => this.list(node.arguments, scope);
    if (callee.type === 'Import') return this.require(args()[0], scope.file, node);
    if (callee.type === 'Super') { const s = scope.find('super()'); return s?.v ? this.call(s.v, args(), node) : undef; }
    if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
      const name = this.key(callee, scope);
      if (callee.object.type === 'Super') {
        const parent = scope.owner()?.parent, m = parent?.k === 'class' && name !== null ? this.method(parent, name, false) : null;
        return m ? this.call({ ...m, self: scope.this() }, args(), node) : this.gap('', node, scope);
      }
      // test.describe.serial and the like.
      const inner = strip(callee.object);
      if (inner.type === 'MemberExpression' && name !== null) { const t = this.eval(inner.object, scope); if (t.k === 'test') { const middle = this.key(inner, scope) ?? ''; return name === 'configure' ? undef : this.onTest(t, middle, args(), node, scope, name); } }
      const on = this.eval(callee.object, scope);
      if (this.isEmpty(on) && (node.optional || callee.optional)) return undef;
      return this.callOn(on, name, args(), node, scope);
    }
    if (callee.type === 'Identifier' && !scope.find(callee.name)) {
      if (callee.name === 'require') return this.require(args()[0], scope.file, node);
      if (callee.name === 'fetch') return this.fetched(args(), node, scope);
    }
    const fn = this.eval(callee, scope), given = args();
    if (fn.k === 'test') return this.onTest(fn, '', given, node, scope);
    if (fn.k === 'fn' || fn.k === 'native') return this.call(fn, given, node);
    if (fn.k === 'request' && given[0]) {
      // axios(address, options) or axios({ url, method }).
      const own = given[0].k === 'obj' ? given[0] : null, to = own ? own.props.get('url') : given[0];
      if (to) this.open('call', this.verb(own ?? given[1], 'GET'), to, fn.base, node, scope.file);
      return this.web(node, scope);
    }
    if (this.isDeclared(node, scope, given)) return this.onTest({ k: 'test', layers: [] }, '', given, node, scope);
    if (callee.type === 'Identifier' && scope.find(callee.name) && !(fn.k === 'unknown' && fn.web)) this.reach.lost.push(callee.name);
    this.callbacks(node, given);
    return this.gap('', node, scope);
  }
  /** Functions written straight into a call that isn't followed probably get run by it. */
  private callbacks(node: Node, args: Value[]) {
    node.arguments.forEach((a: Node, i: number) => { if (/^(?:Arrow)?Function/.test(a.type) && args.length === node.arguments.length) { this.maybe++; this.call(args[i], [], node); this.maybe--; } });
  }

  private web(node: Node, scope: Scope): Value { return { ...this.gap('', node, scope) as Extract<Value, { k: 'unknown' }>, web: true }; }
  private callOn(on: Value, name: string | null, args: Value[], node: Node, scope: Scope): Value {
    const web = on.k === 'page' || on.k === 'request' || on.k === 'browser' || (on.k === 'unknown' && !!on.web);
    const lost = () => (web ? this.web(node, scope) : this.gap(name ?? '', node, scope));
    if (name === null) return lost();
    if (on.k === 'test') return this.onTest(on, name, args, node, scope);
    if (name === 'then' && on.k !== 'inst' && args[0]?.k === 'fn') return this.call(args[0], [on], node);
    if ((name === 'catch' || name === 'finally') && on.k !== 'inst') return on;
    const own = on.k === 'inst' || on.k === 'obj' || on.k === 'class' || on.k === 'module' || on.k === 'native' || on.k === 'fixtures' ? this.prop(on, name, node, scope) : null;
    if (own?.k === 'fn' || own?.k === 'native') return this.call(own, args, node);
    if (own?.k === 'test') return this.onTest(own, '', args, node, scope);
    const base = on.k === 'page' || on.k === 'request' || on.k === 'browser' ? on.base : undefined;
    if (name === 'goto' && args[0]) { this.open('page', null, args[0], base, node, scope.file); return lost(); }
    if (on.k === 'request' && /^(?:get|post|put|patch|delete|head|fetch)$/.test(name) && args[0]) { this.open('call', name === 'fetch' ? this.verb(args[1], 'GET') : name.toUpperCase(), args[0], base, node, scope.file); return lost(); }
    if (on.k === 'request' && name === 'request' && args[0]?.k === 'obj') { const to = args[0].props.get('url'); if (to) this.open('call', this.verb(args[0], 'GET'), to, base, node, scope.file); return lost(); }
    if (on.k === 'request' && (name === 'create' || name === 'extend')) { const o = args[0]?.k === 'obj' ? args[0].props : null, set = o?.get('baseURL') ?? o?.get('prefixUrl'); return { k: 'request', base: set && !this.isEmpty(set) ? { k: 'str', parts: this.text(set) } : base }; }
    if (on.k === 'browser' || on.k === 'page') {
      const set = args[0]?.k === 'obj' ? args[0].props.get('baseURL') : undefined, next = set && !this.isEmpty(set) ? { k: 'str' as const, parts: this.text(set) } : base;
      if (name === 'newContext') return node.callee && this.isRequest(node, scope) ? { k: 'request', base: next } : { k: 'page', base: next };
      if (name === 'newPage' || name === 'context' || name === 'mainFrame' || name === 'page') return { k: 'page', base: next };
      if (name === 'launch' || name === 'launchPersistentContext') return { k: 'browser' };
      if (/^(?:route|on|once|addInitScript|evaluate|exposeFunction|addLocatorHandler)$/.test(name)) return lost();
    }
    const more = this.method2(on, name, args, node, scope);
    if (more) return more;
    if (this.isDeclared(node, scope, args)) return this.onTest({ k: 'test', layers: [] }, /^(?:only|skip|fixme|fail|slow)$/.test(name) ? name : '', args, node, scope);
    if (!web && (on.k === 'inst' || on.k === 'class' || on.k === 'module' || (on.k === 'unknown' && this.isOwn(node, scope)))) this.reach.lost.push(name);
    this.callbacks(node, args);
    return lost();
  }
  /** Whether a call starts from something in this code, and not from JavaScript itself. */
  private isOwn(node: Node, scope: Scope): boolean {
    let at = strip(node.callee);
    while (at.object || at.callee) at = strip(at.object ?? at.callee);
    return at.type === 'ThisExpression' || (at.type === 'Identifier' && at.name !== 'expect' && !!scope.find(at.name));
  }
  /** Tells request.newContext() from browser.newContext(). */
  private isRequest(node: Node, scope: Scope) { return /request/i.test(this.code(strip(node.callee).object, scope)); }

  /** The parts of JavaScript that addresses are usually built with. */
  private method2(on: Value, name: string, args: Value[], node: Node, scope: Scope): Value | null {
    const lit = (v: Lit['v']): Value => ({ k: 'lit', v, at: null }), first = args[0] ?? undef;
    if (on.k === 'file') return name === 'toString' ? on : null;
    if (on.k === 'url' && (name === 'toString' || name === 'toJSON')) return { k: 'str', parts: on.parts };
    if (on.k === 'lit' && name === 'toString' && !this.isEmpty(on)) return { k: 'str', parts: this.text(on) };
    if (on.k === 'str') {
      const all = known(on), each = (fn: (t: string) => string): Str => ({ k: 'str', parts: on.parts.map(p => (isKnownPart(p) ? { ...p, text: fn(p.text) } : p)) }), t = flat(on.parts);
      switch (name) {
        case 'toString': case 'valueOf': case 'normalize': return on;
        case 'toLowerCase': case 'toLocaleLowerCase': return each(s => s.toLowerCase());
        case 'toUpperCase': case 'toLocaleUpperCase': return each(s => s.toUpperCase());
        case 'trim': return { k: 'str', parts: cut(on.parts, t.length - t.trimStart().length, t.trimEnd().length) };
        case 'concat': return { k: 'str', parts: [...on.parts, ...args.flatMap(a => this.text(a))] };
        case 'replace': case 'replaceAll': return this.replace(on, first, args[1] ?? undef, name === 'replaceAll', node);
        case 'slice': case 'substring': { const [a, b] = args.map(x => Number(known(x) ?? NaN)); if (all === null || Number.isNaN(a) || (args.length > 1 && Number.isNaN(b))) return null; const at = (n: number) => (n < 0 ? Math.max(0, all.length + n) : n); return { k: 'str', parts: cut(on.parts, at(a), args.length > 1 ? at(b) : Infinity) }; }
        case 'charAt': { const i = Number(known(first) ?? 0); return all === null ? null : { k: 'str', parts: cut(on.parts, i, i + 1) }; }
        case 'includes': case 'startsWith': case 'endsWith': { const x = known(first); return all === null || x === null ? null : lit(all[name](x)); }
        case 'split': { const x = known(first); return all === null || x === null ? null : { k: 'arr', items: all.split(x).slice(0, 500).map(s => ({ k: 'str', parts: [{ ...on.parts[0], text: s }] })) }; }
        case 'match': case 'test': return null;
      }
      return null;
    }
    if (on.k === 'regex' && name === 'test') { const x = known(first); return x === null || x.length > 500 ? null : lit(new RegExp(on.v).test(x)); }
    if (on.k === 'arr') {
      const run = (x: Value, i: number) => this.call(first, [x, lit(i), on], node);
      switch (name) {
        case 'join': { const by = args.length ? this.text(first) : this.str(',').parts; return { k: 'str', parts: on.items.flatMap((x, i) => [...(i ? by : []), ...(this.isEmpty(x) ? [] : this.text(x))]) }; }
        case 'map': case 'flatMap': return first.k === 'fn' ? { k: 'arr', items: on.items.map(run).flatMap(x => (name === 'flatMap' && x.k === 'arr' ? x.items : [x])) } : null;
        case 'forEach': on.items.forEach(run); return undef;
        case 'filter': { const kept = on.items.map((x, i) => (first.k === 'fn' ? this.truth(run(x, i)) : this.truth(x))); return kept.includes(null) ? null : { k: 'arr', items: on.items.filter((_, i) => kept[i]) }; }
        case 'find': case 'some': case 'every': { for (const [i, x] of on.items.entries()) { const t = this.truth(run(x, i)); if (t === null) return null; if (name === 'find' ? t : name === 'some' ? t : !t) return name === 'find' ? x : lit(name === 'some'); } return name === 'find' ? undef : lit(name === 'every'); }
        case 'includes': { const hits = on.items.map(x => this.same(x, first)); return hits.includes(true) ? lit(true) : hits.includes(null) ? null : lit(false); }
        case 'concat': return { k: 'arr', items: [...on.items, ...args.flatMap(a => (a.k === 'arr' ? a.items : [a]))] };
        case 'push': on.items.push(...args); return undef;
        case 'at': { const i = Number(known(first) ?? NaN); return Number.isNaN(i) ? null : on.items.at(i) ?? undef; }
        case 'slice': { const [a, b] = args.map(x => Number(known(x) ?? NaN)); return { k: 'arr', items: on.items.slice(a || 0, b || undefined) }; }
      }
    }
    return null;
  }

  private replace(on: Str, find: Value, to: Value, all: boolean, node: Node): Value | null {
    const text = flat(on.parts), plain = known(find);
    if (text.length > LONGEST || (find.k !== 'regex' && plain === null)) return null;
    const pattern = find.k === 'regex' ? find.v : new RegExp(plain!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), all ? 'g' : '');
    const hits = [...text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))].slice(0, pattern.flags.includes('g') ? 100 : 1);
    let parts: AddressPart[] = [], at = 0;
    for (const m of hits) {
      if (m[0].includes(GAP)) return null;
      const own = known(to), put = to.k === 'fn' ? this.text(this.call(to, m.map(g => (g === undefined ? undef : this.str(g))), node)) : own !== null && /\$[\d&<]/.test(own) ? this.str(m[0].replace(new RegExp(pattern.source, pattern.flags.replace('g', '')), own)).parts : this.text(to);
      parts = [...parts, ...cut(on.parts, at, m.index), ...put];
      at = m.index + m[0].length;
    }
    return { k: 'str', parts: [...parts, ...cut(on.parts, at)] };
  }

  private global(name: string): Value | null {
    const native = (call: Native['call'], props?: Record<string, Value>): Native => ({ k: 'native', call, props }), lit = (v: Lit['v']): Value => ({ k: 'lit', v, at: null });
    const entries = (v: Value): [string, Value][] | null => (v.k === 'obj' && !v.loose ? [...v.props] : v.k === 'arr' ? v.items.map((x, i) => [String(i), x]) : null);
    const from = (fn: (e: [string, Value][]) => Value[]) => native((args, node) => { const e = args[0] && entries(args[0]); return e ? { k: 'arr', items: fn(e) } : this.gap('a list', node); });
    switch (name) {
      case 'undefined': return undef;
      case 'process': return { k: 'obj', loose: true, props: new Map<string, Value>([['env', { k: 'env' }], ['cwd', native(() => this.str(this.o.folder))], ['platform', this.str(process.platform)]]) };
      case 'URL': return native((args, node) => {
        const [to, base] = args;
        if (!to || (to.k !== 'str' && to.k !== 'url' && to.k !== 'unknown')) return this.gap('an address', node);
        const b = base && !this.isEmpty(base) ? this.text(base) : null, rel = this.text(to);
        if (b && flat(b).startsWith('file:') && whole(b) && whole(rel)) try { return { k: 'url', parts: this.str(new URL(flat(rel), flat(b)).href).parts }; } catch { return this.gap('an address', node); }
        const parts = joinAddress(b, rel);
        return { k: 'url', parts: /^[a-z][\w+.-]*:\/\/[^/?#]+$/i.test(flat(parts)) && whole(parts) ? [...parts, ...this.str('/').parts] : parts };
      });
      case 'JSON': return { k: 'obj', loose: true, props: new Map<string, Value>([['parse', native((args, node) => (args[0]?.k === 'file' ? this.data(args[0].path) : this.gap('data', node)))]]) };
      case 'Object': return { k: 'obj', loose: true, props: new Map<string, Value>([
        ['keys', from(e => e.map(([k]) => this.str(k)))], ['values', from(e => e.map(([, v]) => v))], ['entries', from(e => e.map(([k, v]) => ({ k: 'arr', items: [this.str(k), v] })))],
        ['freeze', native(args => args[0] ?? undef)], ['assign', native(args => { const [to, ...more] = args; if (to?.k === 'obj') for (const m of more) { if (m.k === 'obj') m.props.forEach((v, k) => to.props.set(k, v)); else if (!this.isEmpty(m)) to.loose = true; } return to ?? undef; })],
        ['fromEntries', native((args, node) => (args[0]?.k === 'arr' ? { k: 'obj', loose: false, props: new Map(args[0].items.flatMap(x => (x.k === 'arr' && known(x.items[0] ?? undef) !== null ? [[known(x.items[0])!, x.items[1] ?? undef] as const] : []))) } : this.gap('data', node)))],
      ]) };
      case 'String': return native(args => ({ k: 'str', parts: this.text(args[0] ?? undef) }), { raw: undef });
      case 'Number': case 'parseInt': return native((args, node) => { const n = Number(known(args[0] ?? undef) ?? NaN); return Number.isNaN(n) ? this.gap('a number', node) : lit(n); });
      case 'Boolean': return native((args, node) => { const t = this.truth(args[0] ?? undef); return t === null ? this.gap('a value', node) : lit(t); });
      case 'encodeURIComponent': case 'encodeURI': return native(args => ({ k: 'str', parts: this.text(args[0] ?? undef).map(p => { try { return isKnownPart(p) ? { ...p, text: name === 'encodeURI' ? encodeURI(p.text) : encodeURIComponent(p.text) } : p; } catch { return p; } }) }));
      case 'Array': return { k: 'obj', loose: true, props: new Map<string, Value>([['isArray', native((args, node) => (args[0]?.k === 'unknown' ? this.gap('a value', node) : lit(args[0]?.k === 'arr')))], ['from', native(args => (args[0]?.k === 'arr' ? { k: 'arr', items: [...args[0].items] } : this.gap('a list', null)))]]) };
      case 'Promise': return { k: 'obj', loose: true, props: new Map<string, Value>(['all', 'allSettled', 'resolve', 'race'].map(n => [n, native(args => args[0] ?? undef)])) };
      default: return null;
    }
  }

  /* Code --------------------------------------------------------------------- */

  private list(nodes: Node[], scope: Scope): Value[] {
    return nodes.flatMap(n => { if (!n) return [undef]; if (n.type !== 'SpreadElement') return [this.eval(n, scope)]; const v = this.eval(n.argument, scope); return v.k === 'arr' ? v.items : [this.gap('', n, scope)]; });
  }
  private key(node: Node, scope: Scope): string | null { return node.computed ? known(this.eval(node.property, scope)) : keyOf(node.property); }

  private eval(raw: Node, scope: Scope): Value {
    this.step();
    const node = strip(raw), at = (): Place => ({ file: scope.file, line: node.loc.start.line }), lost = () => this.gap('', node, scope), lit = (v: Lit['v']): Value => ({ k: 'lit', v, at: at() });
    switch (node.type) {
      case 'StringLiteral': return this.str(node.value, at());
      case 'NumericLiteral': case 'BooleanLiteral': return lit(node.value);
      case 'NullLiteral': return lit(null);
      case 'RegExpLiteral': try { return { k: 'regex', v: new RegExp(node.pattern, node.flags) }; } catch { return lost(); }
      case 'TemplateLiteral': return { k: 'str', parts: node.quasis.flatMap((q: Node, i: number) => [...(q.value.cooked ? this.str(q.value.cooked, { file: scope.file, line: q.loc.start.line }).parts : []), ...(node.expressions[i] ? this.text(this.fill(this.eval(node.expressions[i], scope), node.expressions[i], scope)) : [])]) };
      case 'Identifier': { const b = scope.find(node.name); return b ? b.get?.() ?? b.v ?? undef : this.global(node.name) ?? lost(); }
      case 'ThisExpression': return scope.this() ?? lost();
      case 'AwaitExpression': return this.eval(node.argument, scope);
      case 'ArrowFunctionExpression': case 'FunctionExpression': return { k: 'fn', node, scope, self: null, name: node.id?.name ?? '' };
      case 'ClassExpression': return this.class(node, scope);
      case 'ArrayExpression': return { k: 'arr', items: this.list(node.elements, scope) };
      case 'ObjectExpression': return this.object(node, scope);
      case 'SequenceExpression': return node.expressions.map((e: Node) => this.eval(e, scope)).at(-1);
      case 'MetaProperty': return { k: 'obj', loose: true, props: new Map([['url', this.str(pathToFileURL(scope.file).href)], ['dirname', this.str(dirname(scope.file))], ['filename', this.str(scope.file)]]) };
      case 'ImportExpression': return this.require(this.eval(node.source, scope), scope.file, node);
      case 'MemberExpression': case 'OptionalMemberExpression': {
        if (node.object.type === 'Super') return lost();
        const on = this.eval(node.object, scope), name = this.key(node, scope);
        if (name === null) return lost();
        return this.isEmpty(on) ? (node.type === 'OptionalMemberExpression' ? undef : lost()) : this.prop(on, name, node, scope);
      }
      case 'CallExpression': case 'OptionalCallExpression': return this.evalCall(node, scope);
      case 'NewExpression': {
        const cls = this.eval(node.callee, scope), args = this.list(node.arguments, scope);
        if (cls.k === 'class') { const inst: Inst = { k: 'inst', cls, fields: new Map() }; this.construct(cls, args, inst, node); return inst; }
        if (cls.k === 'native') return cls.call(args, node);
        if (node.callee.name === 'Map' && args[0]?.k === 'arr') { const pairs = args[0].items; return { k: 'obj', loose: true, props: new Map<string, Value>([['get', { k: 'native', call: a => { const hits = pairs.map(p => (p.k === 'arr' ? this.same(p.items[0], a[0] ?? undef) : null)); const i = hits.indexOf(true); return i >= 0 ? (pairs[i] as { items: Value[] }).items[1] : hits.includes(null) ? lost() : undef; } }]]) }; }
        return lost();
      }
      case 'ConditionalExpression': {
        const t = this.truth(this.eval(node.test, scope));
        if (t !== null) return this.eval(t ? node.consequent : node.alternate, scope);
        this.maybe++;
        const [a, b] = [this.eval(node.consequent, scope), this.eval(node.alternate, scope)];
        this.maybe--;
        return this.either(a, b, node, scope);
      }
      case 'LogicalExpression': {
        const a = this.eval(node.left, scope), t = node.operator === '??' ? (a.k === 'unknown' ? null : !this.isEmpty(a)) : this.truth(a);
        if (t !== null) return (node.operator === '&&' ? !t : t) ? a : this.eval(node.right, scope);
        this.maybe++; const b = this.eval(node.right, scope); this.maybe--;
        // Often a variable with a usual value. The variable's own name says more than the whole expression.
        return a.k === 'unknown' && node.operator !== '&&' ? a : this.either(a, b, node, scope);
      }
      case 'UnaryExpression': {
        const v = this.eval(node.argument, scope), t = this.truth(v), n = Number(known(v) ?? NaN);
        if (node.operator === '!') return t === null ? lost() : lit(!t);
        if (node.operator === '-' && !Number.isNaN(n)) return lit(-n);
        if (node.operator === 'typeof' && v.k !== 'unknown') return this.str(v.k === 'str' ? 'string' : v.k === 'lit' ? typeof v.v : v.k === 'fn' || v.k === 'native' || v.k === 'class' ? 'function' : 'object');
        return node.operator === 'void' ? undef : lost();
      }
      case 'BinaryExpression': {
        const a = this.eval(node.left, scope), b = this.eval(node.right, scope), op = node.operator;
        if (op === '+') {
          if (a.k === 'lit' && b.k === 'lit' && typeof a.v === 'number' && typeof b.v === 'number') return lit(a.v + b.v);
          return { k: 'str', parts: [...this.text(this.fill(a, node.left, scope)), ...this.text(this.fill(b, node.right, scope))] };
        }
        if (/^[!=]==?$/.test(op)) { const loose = op.length === 2 && this.isEmpty(a) && this.isEmpty(b), s = loose ? true : this.same(a, b); return s === null ? lost() : lit(op[0] === '!' ? !s : s); }
        if (op === 'in' && b.k === 'obj' && known(a) !== null) return b.props.has(known(a)!) ? lit(true) : b.loose ? lost() : lit(false);
        const x = Number(known(a) ?? NaN), y = Number(known(b) ?? NaN);
        if (Number.isNaN(x) || Number.isNaN(y)) return lost();
        const sums: Record<string, Lit['v']> = { '-': x - y, '*': x * y, '/': x / y, '%': x % y, '<': x < y, '>': x > y, '<=': x <= y, '>=': x >= y };
        return op in sums ? lit(sums[op]) : lost();
      }
      case 'AssignmentExpression': {
        const now = node.operator === '=' ? null : this.eval(node.left, scope);
        if (now && /^(?:\|\||&&|\?\?)=$/.test(node.operator)) { const t = node.operator === '??=' ? (now.k === 'unknown' ? null : !this.isEmpty(now)) : this.truth(now); if (t !== null && (node.operator === '&&=' ? !t : t)) return now; }
        const right = this.eval(node.right, scope);
        const v = now && node.operator === '+=' ? { k: 'str' as const, parts: [...this.text(now), ...this.text(right)] } : now && !/^(?:\|\||&&|\?\?)=$/.test(node.operator) ? lost() : right;
        this.assign(node.left, v, scope);
        return v;
      }
      default: return lost();
    }
  }
  /** Names a gap after the code that made it, when it has no better name. */
  private fill(v: Value, node: Node, scope: Scope): Value { return ['str', 'url', 'lit', 'arr'].includes(v.k) || (v.k === 'unknown' && v.part.file) ? v : this.gap('', node, scope); }

  private object(node: Node, scope: Scope): Obj {
    const out: Obj = { k: 'obj', props: new Map(), loose: false };
    for (const p of node.properties) {
      if (p.type === 'SpreadElement') { const v = this.eval(p.argument, scope); if (v.k === 'obj') { v.props.forEach((x, k) => out.props.set(k, x)); out.loose ||= v.loose; } else if (!this.isEmpty(v)) out.loose = true; continue; }
      const name = p.computed ? known(this.eval(p.key, scope)) : keyOf(p.key);
      if (name === null) { out.loose = true; continue; }
      if (p.type === 'ObjectMethod') { if (p.kind !== 'set') out.props.set(name, { k: 'fn', node: p, scope, self: null, name, getter: p.kind === 'get' }); } else out.props.set(name, this.named(this.eval(p.value, scope), name));
    }
    return out;
  }
  private class(node: Node, scope: Scope): Class {
    const cls: Class = { k: 'class', node, scope, name: node.id?.name ?? 'a class', parent: node.superClass ? this.eval(node.superClass, scope) : null, statics: new Map() };
    const own = new Scope(scope, scope.file);
    own.self = cls; own.home = cls;
    if (node.id) own.set(node.id.name, cls);
    for (const m of node.body.body) if ((m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty') && m.static) cls.statics.set(keyName(m), m.value ? this.named(this.eval(m.value, own), `${cls.name}.${keyName(m)}`) : undef);
    return cls;
  }

  private bind(target: Node, v: Value, scope: Scope) {
    switch (target.type) {
      case 'Identifier': scope.set(target.name, this.named(v, target.name)); break;
      case 'AssignmentPattern': this.bind(target.left, this.isEmpty(v) && (v as Lit).v === undefined ? this.eval(target.right, scope) : v, scope); break;
      case 'ObjectPattern': {
        const taken: string[] = [];
        for (const p of target.properties) {
          if (p.type === 'RestElement') { this.bind(p.argument, v.k === 'obj' ? { k: 'obj', loose: v.loose, props: new Map([...v.props].filter(([k]) => !taken.includes(k))) } : this.gap('', p, scope), scope); continue; }
          const name = p.computed ? known(this.eval(p.key, scope)) : keyOf(p.key);
          if (name) taken.push(name);
          this.bind(p.value, name === null || this.isEmpty(v) ? this.gap('', p.key, scope) : this.prop(v, name, p.key, scope), scope);
        }
        break;
      }
      case 'ArrayPattern': target.elements.forEach((e: Node, i: number) => { if (e) this.bind(e.type === 'RestElement' ? e.argument : e, v.k === 'arr' ? (e.type === 'RestElement' ? { k: 'arr', items: v.items.slice(i) } : v.items[i] ?? undef) : this.gap('', e, scope), scope); }); break;
      default: this.assign(target, v, scope);
    }
  }
  private assign(raw: Node, value: Value, scope: Scope) {
    const target = strip(raw);
    // Something that only happens sometimes leaves either value.
    const settle = (old: Value | undefined): Value => (this.maybe && old && !this.isEmpty(old) ? this.either(old, value, target, scope) : this.maybe && !old ? value : this.maybe ? this.either(old ?? undef, value, target, scope) : value);
    if (target.type === 'Identifier') { const b = scope.find(target.name); if (b) b.v = settle(b.v); return; }
    if (target.type !== 'MemberExpression') return;
    const on = this.eval(target.object, scope), name = this.key(target, scope);
    if (name === null) { if (on.k === 'obj') on.loose = true; return; }
    if (on.k === 'inst') on.fields.set(name, settle(on.fields.get(name)));
    else if (on.k === 'obj') on.props.set(name, settle(on.props.get(name)));
    else if (on.k === 'class') on.statics.set(name, settle(on.statics.get(name)));
    else if (on.k === 'env') { const t = known(value); if (t !== null && !this.maybe && !this.vars.has(name)) this.vars.set(name, t); }
    else if (on.k === 'url' && (name === 'pathname' || name === 'search' || name === 'hash')) {
      const t = flat(on.parts), origin = t.match(/^[a-z][\w+.-]*:\/\/[^/?#]*/i)?.[0].length ?? 0, rest = t.slice(origin).search(/[?#]/), end = rest === -1 ? t.length : origin + rest;
      const put = this.text(value), lead = { pathname: '/', search: '?', hash: '#' }[name];
      const add = flat(put).startsWith(lead) ? put : [...this.str(lead).parts, ...put];
      on.parts = name === 'pathname' ? [...cut(on.parts, 0, origin), ...add, ...cut(on.parts, end)] : [...cut(on.parts, 0, name === 'search' ? end : t.length), ...add];
    }
  }

  private block(body: Node[], scope: Scope, module?: Module): End {
    // Functions and imports can be used before the line they're on.
    for (const n of body) {
      const d = /^Export(?:Named|Default)Declaration$/.test(n.type) ? n.declaration : n;
      if (d?.type === 'FunctionDeclaration' && d.id) scope.set(d.id.name, { k: 'fn', node: d, scope, self: null, name: d.id.name });
      if (n.type === 'ImportDeclaration' && n.importKind !== 'type') {
        let got: Value | null | undefined;
        const from = () => (got === undefined ? (got = this.import(n.source.value, scope.file)) : got);
        for (const s of n.specifiers) {
          const name = s.type === 'ImportSpecifier' ? keyOf(s.imported) : s.type === 'ImportDefaultSpecifier' ? 'default' : null;
          scope.vars.set(s.local.name, { get: () => {
            const m = from();
            // Teams often share their own version of Playwright's test in a package.
            if (!m) return (name === 'test' || name === 'it') && !OTHER_RUNNERS.test(n.source.value) ? { k: 'test', layers: [] } : this.gap(s.local.name, s, scope);
            if (name === null) return m;
            const v = this.prop(m, name, s, scope);
            return name === 'default' && m.k === 'obj' && !m.props.has('default') ? m : v;
          } });
        }
        if (!n.specifiers.length) from();
      }
    }
    let pending = null as End;
    for (const n of body) {
      const end = this.exec(n, scope, module);
      if (!end) continue;
      if (end.sure) return pending && end.how === 'return' && pending.how === 'return' ? { how: 'return', value: this.either(pending.value, end.value, n, scope), sure: true } : pending && end.how === 'throw' && pending.how === 'return' ? { ...pending, sure: true } : end;
      if (end.how === 'return') pending = pending?.how === 'return' ? { ...end, value: this.either(pending.value, end.value, n, scope) } : end;
    }
    return pending;
  }

  private exec(node: Node, scope: Scope, module?: Module): End {
    this.step();
    const inner = (n: Node) => (n ? this.block(n.type === 'BlockStatement' ? n.body : [n], new Scope(scope, scope.file)) : null);
    const unsure = (work: () => End): End => { this.maybe++; const e = work(); this.maybe--; return e && { ...e, sure: false }; };
    const give = (name: string, get: () => Value) => module?.exports.set(name, get);
    switch (node.type) {
      case 'ExpressionStatement': this.eval(node.expression, scope); return null;
      case 'VariableDeclaration': for (const d of node.declarations) this.bind(d.id, d.init ? this.eval(d.init, scope) : undef, scope); return null;
      case 'ClassDeclaration': scope.set(node.id.name, this.class(node, scope)); return null;
      case 'TSEnumDeclaration': {
        const props = new Map<string, Value>();
        (node.body?.members ?? node.members).forEach((m: Node, i: number) => props.set(keyOf(m.id), m.initializer ? this.eval(m.initializer, scope) : { k: 'lit', v: i, at: null }));
        scope.set(node.id.name, { k: 'obj', props, loose: false });
        return null;
      }
      case 'ReturnStatement': return { how: 'return', value: node.argument ? this.eval(node.argument, scope) : undef, sure: true };
      case 'ThrowStatement': return { how: 'throw', value: undef, sure: true };
      case 'BreakStatement': case 'ContinueStatement': return { how: 'break', value: undef, sure: true };
      case 'BlockStatement': return inner(node);
      case 'LabeledStatement': return this.exec(node.body, scope);
      case 'IfStatement': {
        const t = this.truth(this.eval(node.test, scope));
        if (t !== null) return inner(t ? node.consequent : node.alternate);
        const a = unsure(() => inner(node.consequent)), b = unsure(() => inner(node.alternate));
        const ends = [a, b].filter(e => e?.how === 'return');
        if (ends.length === 2) return { how: 'return', value: this.either(a!.value, b!.value, node.test, scope), sure: true };
        return ends[0] ?? null;
      }
      case 'SwitchStatement': {
        const on = this.eval(node.discriminant, scope), hits = node.cases.map((c: Node) => (c.test ? this.same(on, this.eval(c.test, scope)) : false));
        const own = new Scope(scope, scope.file);
        if (!hits.includes(null) || hits.indexOf(true) !== -1 && hits.indexOf(true) < (hits.indexOf(null) + 1 || Infinity)) {
          const start = hits.includes(true) ? hits.indexOf(true) : node.cases.findIndex((c: Node) => !c.test);
          if (start === -1) return null;
          const end = this.block(node.cases.slice(start).flatMap((c: Node) => c.consequent), own);
          return end?.how === 'break' ? null : end;
        }
        const ends = node.cases.map((c: Node) => unsure(() => this.block(c.consequent, new Scope(own, scope.file)))).filter((e: End) => e?.how === 'return') as NonNullable<End>[];
        return ends.length ? { how: 'return', value: ends.map(e => e.value).reduce((a, b) => this.either(a, b, node.discriminant, scope)), sure: ends.length >= node.cases.length - 1 } : null;
      }
      case 'ForOfStatement': {
        const over = this.eval(node.right, scope), left = node.left.type === 'VariableDeclaration' ? node.left.declarations[0].id : node.left;
        const turn = (v: Value) => { const s = new Scope(scope, scope.file); this.bind(left, v, s); return this.block(node.body.type === 'BlockStatement' ? node.body.body : [node.body], s); };
        if (over.k !== 'arr') { const e = unsure(() => turn(this.gap('', left, scope))); return e?.how === 'return' ? e : null; }
        for (const v of over.items.slice(0, 200)) { const e = turn(v); if (e?.how === 'return' || e?.how === 'throw') return e; }
        return null;
      }
      case 'ForStatement': case 'WhileStatement': case 'DoWhileStatement': case 'ForInStatement': {
        const s = new Scope(scope, scope.file);
        if (node.init?.type === 'VariableDeclaration') for (const d of node.init.declarations) this.bind(d.id, this.gap('', d.id, scope), s);
        if (node.left?.type === 'VariableDeclaration') this.bind(node.left.declarations[0].id, this.gap('', node.left.declarations[0].id, scope), s);
        const e = unsure(() => this.block([node.body], s));
        return e?.how === 'return' ? e : null;
      }
      case 'TryStatement': { const e = inner(node.block); if (node.finalizer) inner(node.finalizer); return e?.how === 'throw' ? inner(node.handler?.body) : e; }
      case 'ExportNamedDeclaration': {
        if (node.exportKind === 'type') return null;
        if (node.declaration) {
          this.exec(node.declaration, scope, module);
          const d = node.declaration, names: string[] = d.type === 'VariableDeclaration' ? d.declarations.flatMap((x: Node) => namesIn(x.id)) : d.id ? [d.id.name] : [];
          for (const n of names) give(n, () => { const b = scope.find(n); return b?.v ?? undef; });
        }
        for (const s of node.specifiers ?? []) {
          const from = s.type === 'ExportNamespaceSpecifier' ? null : keyOf(s.local), name = keyOf(s.exported);
          give(name, () => { if (!node.source) { const b = scope.find(from!); return b?.get?.() ?? b?.v ?? undef; } const m = this.import(node.source.value, scope.file); return m ? (from === null ? m : this.prop(m, from, s, scope)) : this.gap(name, s, scope); });
        }
        return null;
      }
      case 'ExportAllDeclaration': module?.stars.push(() => this.import(node.source.value, scope.file) ?? undef); return null;
      case 'ExportDefaultDeclaration': {
        const d = node.declaration;
        const v: Value = d.type === 'FunctionDeclaration' ? { k: 'fn', node: d, scope, self: null, name: d.id?.name ?? '' } : d.type === 'ClassDeclaration' ? this.class(d, scope) : this.eval(d, scope);
        if (d.id) scope.set(d.id.name, v);
        give('default', () => v);
        return null;
      }
      default: return null;
    }
  }
}

const keyOf = (n: Node): string => n.name ?? (n.type === 'PrivateName' ? `#${n.id.name}` : String(n.value));
const keyName = (m: Node): string => keyOf(m.key);
/** Takes off TypeScript's notes, which change nothing. */
function strip(n: Node): Node { while (/^(?:TSAsExpression|TSSatisfiesExpression|TSNonNullExpression|TSTypeAssertion|TSInstantiationExpression|ParenthesizedExpression)$/.test(n.type)) n = n.expression; return n; }
function namesIn(p: Node): string[] {
  if (p.type === 'Identifier') return [p.name];
  if (p.type === 'ObjectPattern') return p.properties.flatMap((x: Node) => namesIn(x.value ?? x.argument));
  if (p.type === 'ArrayPattern') return p.elements.filter(Boolean).flatMap(namesIn);
  return p.left ? namesIn(p.left) : p.argument ? namesIn(p.argument) : [];
}

/** Makes an address ready to show: pieces joined up, and logins hidden. */
export function toAddress(raw: AddressPart[], more: Pick<Address, 'kind' | 'method' | 'file' | 'line' | 'via' | 'sometimes'>): Address {
  const parts: AddressPart[] = [];
  for (const p of mask(raw)) {
    if (isKnownPart(p) && !p.text) continue;
    const last = parts.at(-1);
    if (last && last.kind === p.kind && p.kind !== 'unknown' && p.kind !== 'hidden' && last.name === p.name && (last.file === p.file && last.line === p.line || !p.file)) last.text += p.text;
    else parts.push({ ...p });
  }
  const text = parts.map(p => (p.kind === 'hidden' ? '[hidden]' : p.kind === 'unknown' ? `{${p.name}}` : p.text)).join('');
  const host = flat(parts).match(/^https?:\/\/([^/?#]*)/i)?.[1];
  return { ...more, parts, text, whole: parts.every(p => p.kind !== 'unknown'), host: host && !host.includes(GAP) ? URL.parse(`http://${host}`)?.host ?? null : null };
}
