import { parse } from 'yaml';

/** One way a pipeline runs the tests, as far as it can be read without running anything. */
export interface TestCommand {
  /** Variables given to this command in particular. */
  set: Record<string, string>;
  /** The pipeline's own variables, which every step gets. Most have nothing to do with the tests. */
  ambient: Record<string, string>;
  config: string | null;
  projects: string[];
}

/** Values still holding something that's only known while a pipeline runs, or that Azure DevOps has masked. */
export const isKnown = (value: string) => !/\$[({[\w]|\*\*\*|%\w+%/.test(value);

/* Reading a command line --------------------------------------------------- */

/** Splits a script into commands, each a list of words, without running any of it. */
function words(script: string): string[][] {
  const text = script.replace(/[ \t]*[\\`^]\r?\n[ \t]*/g, ' ');
  const commands: string[][] = [[]];
  let word = '', started = false, quote = '';
  const end = () => { if (started) commands.at(-1)!.push(word); word = ''; started = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; else word += c; continue; }
    // A pipeline's own $(NAME) and ${{ name }} can hold spaces, and aren't the end of anything.
    const reference = c === '$' && text.slice(i).match(/^\$(?:\([\w. -]+\)|\{\{.*?\}\}|\{\w+\})/)?.[0];
    if (reference) { word += reference; started = true; i += reference.length - 1; continue; }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (/[\n;|&]/.test(c)) { end(); if (commands.at(-1)!.length) commands.push([]); continue; }
    if (/\s/.test(c)) { end(); continue; }
    if (c === '#' && !started) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
    word += c; started = true;
  }
  end();
  return commands.filter(c => c.length);
}

const ASSIGN = /^([A-Za-z_]\w*)=(.*)$/s;
const isPlaywright = (w: string) => /(?:^|[\\/])playwright(?:\.cmd|\.js)?$/.test(w) || /playwright[\\/](?:test[\\/])?cli(?:\.js)?$/.test(w);

/** Finds each `playwright test` in a script, including behind an npm script, and the variables set for it. */
export function readScript(script: string, given: Record<string, string>, ambient: Record<string, string>, npm: Record<string, string>, depth = 0): TestCommand[] {
  const found: TestCommand[] = [];
  const set = { ...given };
  const fill = (text: string, local: Record<string, string>) => text.replace(/\$env:(\w+)|\$\{(\w+)\}|\$(\w+)|%(\w+)%/g, (all, ...names: (string | undefined)[]) => {
    const name = names.slice(0, 4).find(Boolean)!;
    return local[name] ?? ambient[name] ?? all;
  });
  for (const raw of words(script)) {
    const line = raw.join(' ');
    const shell = line.match(/^\$env:(\w+)\s*=\s*(.*)$/is);
    if (shell) { set[shell[1]] = fill(shell[2], set); continue; }
    if (/^(?:export|set)$/i.test(raw[0])) { for (const w of raw.slice(1)) { const m = w.match(ASSIGN); if (m) set[m[1]] = fill(m[2], set).trim(); } continue; }
    const local = { ...set };
    let i = 0;
    for (; i < raw.length; i++) {
      const m = raw[i].match(ASSIGN);
      if (m) local[m[1]] = fill(m[2], local);
      else if (!/^(?:cross-env(?:-shell)?|env|npx|bunx|call|exec|dlx|-y|--yes|--no-install|--)$/i.test(raw[i])) break;
    }
    const rest = raw.slice(i);
    // Yarn and pnpm run Playwright, or one of the package's scripts, by name alone.
    if (/^(?:yarn|pnpm)$/.test(rest[0] ?? '') && /^(?:exec|dlx|playwright)$/.test(rest[1] ?? '')) rest.splice(0, rest[1] === 'playwright' ? 1 : 2);
    if (rest[0] === 'node') rest.shift();
    if (isPlaywright(rest[0] ?? '') && rest[1] === 'test') {
      const command: TestCommand = { set: local, ambient, config: null, projects: [] };
      for (let j = 2; j < rest.length; j++) {
        const [, flag, value] = rest[j].match(/^(--config|-c|--project)(?:=(.*))?$/s) ?? [];
        if (!flag) continue;
        const values = value !== undefined ? [value] : [];
        if (value === undefined) while (j + 1 < rest.length && !rest[j + 1].startsWith('-') && (flag === '--project' || !values.length)) values.push(rest[++j]);
        for (const v of values.map(v => fill(v, local))) if (flag === '--project') command.projects.push(v); else command.config = v;
      }
      found.push(command);
      continue;
    }
    const runner = /^(?:npm|yarn|pnpm)(?:\.cmd)?$/.test(rest[0] ?? '');
    if (!runner || depth > 3) continue;
    const args = rest.slice(1);
    if (/^(?:run|run-script)$/.test(args[0] ?? '')) args.shift();
    const name = args.shift() ?? '';
    const own = Object.hasOwn(npm, name) ? npm[name] : Object.hasOwn(npm, name.replace(/^t$/, 'test')) ? npm.test : null;
    if (own) found.push(...readScript([own, ...args.filter(a => a !== '--').map(a => (/[\s"]/.test(a) ? `'${a}'` : a))].join(' '), local, ambient, npm, depth + 1));
  }
  return found;
}

/** Finds the commands in a build's log, which shows them with the pipeline's values filled in. */
export function readLog(log: string, npm: Record<string, string>): TestCommand[] {
  return log.split(/\r?\n/).flatMap(raw => {
    const line = raw.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').replace(/^\s*(?:\[command\]|[>+$]\s)\s*/, '');
    return /playwright/.test(line) && /\btest\b/.test(line) && !/^\s*(?:##|To |Run )/.test(line) ? readScript(line, {}, {}, npm) : [];
  });
}

/* Reading a pipeline ------------------------------------------------------- */

type Values = Record<string, unknown>;
interface Scope { parameters: Values; variables: Record<string, string>; loop: Values }
export interface PipelineContext {
  parameters: Values; variables: Record<string, string>; npm: Record<string, string>;
  /** Reads another file the pipeline refers to, given the one it's mentioned in. Null when it isn't here. */
  file?: (path: string, from: string) => { path: string; text: string } | null;
}

const isMap = (x: unknown): x is Values => !!x && typeof x === 'object' && !Array.isArray(x);
const MOST_COMMANDS = 60, DEEPEST = 40;

/** Looks up `parameters.name`, `variables['name']` or a loop's own name. */
function lookUp(path: string, s: Scope): unknown {
  const steps = [...path.trim().matchAll(/[\w-]+/g)].map(m => m[0]);
  let at: unknown = { ...s.loop, parameters: s.parameters, variables: s.variables };
  for (const step of steps) at = isMap(at) && Object.hasOwn(at, step) ? at[step] : undefined;
  return at;
}
const PATH = /^[A-Za-z_][\w-]*(?:\.[\w-]+|\['[^']+'\])*$/;

/** Works out an operand of a condition. Undefined when it can't be known. */
function operand(text: string, s: Scope): string | undefined {
  const t = text.trim();
  const literal = t.match(/^'((?:[^']|'')*)'$/);
  if (literal) return literal[1].replaceAll("''", "'");
  if (/^(?:true|false|\d+)$/i.test(t)) return t.toLowerCase();
  const value = PATH.test(t) ? lookUp(t, s) : undefined;
  return value === undefined || typeof value === 'object' ? undefined : String(value);
}
/** Only settles plain comparisons. Anything else might be true. */
function condition(text: string, s: Scope): boolean | null {
  const m = text.trim().match(/^(eq|ne)\(([^,()]+),([^,()]+)\)$/);
  if (!m) return null;
  const [a, b] = [operand(m[2], s), operand(m[3], s)];
  return a === undefined || b === undefined ? null : (a.toLowerCase() === b.toLowerCase()) === (m[1] === 'eq');
}

const fillIn = (text: string, s: Scope) => {
  const known = text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (all, path: string) => { const v = PATH.test(path) ? lookUp(path, s) : undefined; return v === undefined || typeof v === 'object' ? all : String(v); });
  const names = new Map(Object.entries(s.variables).map(([k, v]) => [k.toLowerCase(), v]));
  let out = known;
  // One variable can hold another.
  for (let i = 0; i < 4 && /\$\(/.test(out); i++) out = out.replace(/\$\(([\w.-]+)\)/g, (all, name: string) => names.get(name.toLowerCase()) ?? all);
  return out;
};

/** Settles `${{ if }}`, `${{ each }}` and `${{ insert }}` in a list or map. */
function settle(node: unknown, s: Scope): { value: unknown; scope: Scope }[] {
  if (Array.isArray(node)) return node.flatMap(item => {
    if (!isMap(item) || Object.keys(item).length !== 1 || !/^\$\{\{/.test(Object.keys(item)[0])) return [{ value: item, scope: s }];
    return directive(item, s).flatMap(d => settle(d.value, d.scope));
  });
  return [{ value: node, scope: s }];
}
function directive(map: Values, s: Scope): { value: unknown; scope: Scope }[] {
  return Object.entries(map).flatMap(([key, value]) => {
    const inner = key.match(/^\$\{\{\s*(.*?)\s*\}\}$/)?.[1] ?? '';
    const loop = inner.match(/^each\s+(\w+)\s+in\s+(.+)$/);
    if (loop) {
      const over = PATH.test(loop[2]) ? lookUp(loop[2], s) : undefined;
      const items = Array.isArray(over) ? over : isMap(over) ? Object.entries(over).map(([key, value]) => ({ key, value })) : [];
      return items.slice(0, MOST_COMMANDS).map(item => ({ value, scope: { ...s, loop: { ...s.loop, [loop[1]]: item } } }));
    }
    const test = inner.match(/^(?:if|elseif)\s+(.+)$/);
    return test && condition(test[1], s) === false ? [] : [{ value, scope: s }];
  });
}
/** A map with its conditions settled. */
function flatten(map: Values, s: Scope): Values {
  const out: Values = {};
  for (const [key, value] of Object.entries(map)) {
    if (/^\$\{\{/.test(key)) { for (const d of directive({ [key]: value }, s)) if (isMap(d.value)) Object.assign(out, flatten(d.value, d.scope)); } else out[key] = value;
  }
  return out;
}

/** Reads every way a pipeline runs Playwright. Follows its templates, but runs nothing. */
export function readPipeline(text: string, path: string, context: PipelineContext): TestCommand[] {
  const found: TestCommand[] = [];
  const open = (name: unknown, from: string) => {
    if (typeof name !== 'string' || name.includes('@')) return null;
    const file = context.file?.(name, from);
    try { const doc = file && parse(file.text, { logLevel: 'silent' }) as unknown; return file && isMap(doc) ? { path: file.path, doc } : null; } catch { return null; }
  };
  const defaults = (doc: Values, given: Values): Values => {
    const listed = Array.isArray(doc.parameters) ? doc.parameters.filter(isMap).filter(p => p.default !== undefined).map(p => [String(p.name), p.default]) : isMap(doc.parameters) ? Object.entries(doc.parameters) : [];
    return { ...Object.fromEntries(listed), ...given };
  };
  const deep = (value: unknown, s: Scope): unknown => (typeof value === 'string' ? (() => { const whole = value.match(/^\$\{\{\s*(.*?)\s*\}\}$/); const v = whole && PATH.test(whole[1]) ? lookUp(whole[1], s) : undefined; return v ?? fillIn(value, s); })()
    : Array.isArray(value) ? value.map(v => deep(v, s)) : isMap(value) ? Object.fromEntries(Object.entries(flatten(value, s)).map(([k, v]) => [k, deep(v, s)])) : value);

  const variables = (node: unknown, s: Scope, from: string, depth: number): Scope => {
    const own: Record<string, string> = {};
    const now = () => ({ ...s, variables: { ...s.variables, ...own } });
    const put = (k: string, v: unknown, scope: Scope) => { if (v !== null && typeof v !== 'object') own[k] = fillIn(String(v), { ...scope, variables: now().variables }); };
    if (isMap(node)) for (const [k, v] of Object.entries(flatten(node, s))) put(k, v, s);
    if (Array.isArray(node) && depth < DEEPEST) for (const { value: v, scope } of settle(node, s)) {
      if (!isMap(v)) continue;
      if (v.name !== undefined) put(String(v.name), v.value, scope);
      else if (v.template) {
        const t = open(fillIn(String(v.template), scope), from);
        if (t) Object.assign(own, variables(t.doc.variables, { ...now(), parameters: defaults(t.doc, isMap(v.parameters) ? deep(v.parameters, scope) as Values : {}) }, t.path, depth + 1).variables);
      }
    }
    return now();
  };

  const visit = (node: unknown, s: Scope, from: string, depth: number): void => {
    if (depth > DEEPEST || found.length >= MOST_COMMANDS) return;
    if (Array.isArray(node)) { for (const { value, scope } of settle(node, s)) visit(value, scope, from, depth + 1); return; }
    if (!isMap(node)) return;
    const map = flatten(node, s);
    if (typeof map.template === 'string') {
      const t = open(fillIn(map.template, s), from);
      if (t) visit({ ...t.doc, parameters: undefined }, { ...s, loop: {}, parameters: defaults(t.doc, isMap(map.parameters) ? deep(map.parameters, s) as Values : {}) }, t.path, depth + 1);
      return;
    }
    const scope = map.variables ? variables(map.variables, s, from, depth) : s;
    const inputs = isMap(map.inputs) ? map.inputs : {};
    const script = [map.script, map.bash, map.pwsh, map.powershell, inputs.script, inputs.inline, inputs.inlineScript].find(x => typeof x === 'string') as string | undefined
      ?? (/^Npm@/i.test(String(map.task)) && typeof inputs.customCommand === 'string' ? `npm ${inputs.customCommand}` : undefined);
    if (script !== undefined) {
      const env = isMap(map.env) ? flatten(map.env, scope) : {};
      const given = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== null && typeof v !== 'object').map(([k, v]) => [k, fillIn(String(v), scope)]));
      // Azure DevOps gives scripts each variable under this spelling of its name.
      const ambient = Object.fromEntries(Object.entries(scope.variables).map(([k, v]) => [k.toUpperCase().replace(/[^A-Z0-9_]/g, '_'), v]));
      found.push(...readScript(fillIn(script, scope), given, ambient, context.npm));
      return;
    }
    const matrix = isMap(map.strategy) && isMap(map.strategy.matrix) ? Object.values(flatten(map.strategy.matrix, scope)).filter(isMap) : [];
    const scopes = matrix.length ? matrix.slice(0, MOST_COMMANDS).map(leg => variables(leg, scope, from, depth)) : [scope];
    for (const x of scopes) for (const key of ['extends', 'stages', 'jobs', 'steps', 'deploy', 'runOnce', 'rolling', 'canary', 'preDeploy', 'postRouteTraffic'] as const) if (map[key]) visit(map[key], x, from, depth + 1);
    if (isMap(map.strategy)) visit({ ...map.strategy, matrix: undefined }, scope, from, depth + 1);
  };

  let doc: unknown;
  try { doc = parse(text, { logLevel: 'silent' }); } catch { return []; }
  if (isMap(doc)) visit({ ...doc, parameters: undefined }, { parameters: defaults(doc, context.parameters), variables: context.variables, loop: {} }, path, 0);
  return found;
}
