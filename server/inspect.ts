import { readCode } from './follow.ts';

type Node = any;
/** Something found by reading a file. `owners` are the functions or class it's inside, which show the tests that reach it. */
export interface Spot { kind: 'wait' | 'selector' | 'unawaited' | 'check'; text: string; line: number; owners: Node[] }
export interface Declared { name: string; label: string; line: number; owner: string | null }
export interface Inspected { spots: Spot[]; declared: Declared[]; /** How often each name is mentioned, and how many of those declare it. */ names: Map<string, number>; declares: Map<string, number> }

const SKIP = new Set(['loc', 'start', 'end', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'errors', 'range', 'type']);
const CHECK = /^(?:expect|assert|should|verify|ensure)|^(?:waitFor|waitForURL|waitForSelector|toPass)$/i;
/** Checks that wait for the page, which do nothing reliable unless they're awaited. */
const WAITS = /^to(?:Be(?:Attached|Checked|Disabled|Editable|Enabled|Focused|Hidden|InViewport|Visible|OK)|ContainText|ContainClass|Have(?:Accessible\w+|Attribute|Class|Count|CSS|Id|JSProperty|Role|Screenshot|Text|Title|URL|Values?)|MatchAriaSnapshot|Pass)$/;
const TAGS = /^(?:\*|a|article|aside|body|button|div|fieldset|footer|form|h[1-6]|header|iframe|img|input|label|li|main|nav|ol|option|p|section|select|span|svg|table|tbody|td|textarea|th|thead|tr|ul)$/;

export const isCheck = (name: string) => CHECK.test(name);
const nameOf = (n: Node): string | null => (n?.type === 'Identifier' || n?.type === 'JSXIdentifier' ? n.name : n?.type === 'PrivateName' ? n.id.name : n?.type === 'StringLiteral' ? n.value : null);
const isFn = (n: Node) => /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration|ObjectMethod)$/.test(n.type);
const bare = (n: Node): Node => { while (n && /^(?:TSAsExpression|TSSatisfiesExpression|TSNonNullExpression|ParenthesizedExpression)$/.test(n.type)) n = n.expression; return n; };

/** A timer that only ends a promise is a pause. One that does more is usually a time limit. */
const isPause = (n: Node) => { n = bare(n); return n?.type === 'Identifier' || (/Function/.test(n?.type ?? '') && bare(n.body.type === 'BlockStatement' && n.body.body.length === 1 ? n.body.body[0].expression : n.body)?.type === 'CallExpression' && !/reject/i.test(bare(n.body.type === 'BlockStatement' ? n.body.body[0].expression : n.body).callee.name ?? '')); };
/** Whether a call's first value is a selector. locator.fill('text') and keyboard.type('text') take text instead. */
function takesSelector(name: string, n: Node): boolean {
  const on = bare(bare(n.callee).object);
  if (nameOf(on?.property) === 'keyboard' || nameOf(on) === 'keyboard') return false;
  if (/^(?:fill|type|press|selectOption)$/.test(name)) return n.arguments.length > 1 && bare(n.arguments[1]).type !== 'ObjectExpression';
  return /^(?:locator|frameLocator|\$|\$\$|\$eval|\$\$eval|waitForSelector|click|dblclick|check|uncheck|hover|tap|focus|textContent|innerText|isVisible)$/.test(name);
}

/** Why a selector is likely to break when the page changes, or null when it looks fine. */
export function fragile(selector: string, isCall: boolean): string | null {
  const s = selector.trim(), path = s.replace(/^xpath=/, '');
  if (s.length > 1000) return null;
  if (/^\(*\.?\/\/?[a-z*]/i.test(path) && (s !== path || /^\(*\.?\/\//.test(path))) {
    const steps = path.replace(/\[[^\]]*\]/g, '').replace(/^\(*\.?\/+/, '').split(/\/+/);
    if (s === path && !TAGS.test(steps[0].replace(/\W+$/, ''))) return null;
    return /\[\d+\]|\[(?:last|position)\(/.test(path) ? 'depends on position' : steps.length > 3 ? 'depends on how deeply things are nested' : null;
  }
  if (!isCall || s.startsWith('<') || /^(?:text|role|data-\w+|id)=/.test(s) || /[()]\s*=>/.test(s)) return null;
  if (/:nth-(?:child|of-type|last-child|last-of-type)\(/.test(s)) return 'depends on position';
  if (/\.(?:css|sc|jss|emotion|makeStyles)-?[a-z\d]*\d[a-z\d]*\b|\.[\w-]+(?:__|_)[A-Za-z\d-]*\d[A-Za-z\d-]{2,}\b/.test(s)) return 'uses a generated class name';
  return s.split(',').some(one => one.replace(/"[^"]*"|'[^']*'|\[[^\]]*\]/g, '').trim().split(/\s*>+\s*|\s+/).length > 4) ? 'depends on how deeply things are nested' : null;
}

/** Reads one file for things worth knowing. Nothing is run. */
export function inspect(file: string): Inspected {
  const { ast, text } = readCode(file), out: Inspected = { spots: [], declared: [], names: new Map(), declares: new Map() };
  if (!ast) return out;
  const short = (n: Node) => { const t = text.slice(n.start, n.end).replace(/\s+/g, ' '); return t.length > 110 ? `${t.slice(0, 109)}…` : t; };
  const add = (kind: Spot['kind'], n: Node, owners: Node[], said = short(n)) => out.spots.push({ kind, text: said, line: n.loc.start.line, owners });
  const count = (map: Map<string, number>, name: string) => map.set(name, (map.get(name) ?? 0) + 1);
  const declare = (name: string, label: string, n: Node, owner: string | null = null) => { count(out.declares, name); out.declared.push({ name, label, line: n.loc.start.line, owner }); };
  const literal = (n: Node): string | null => { n = bare(n); return n?.type === 'StringLiteral' ? n.value : n?.type === 'TemplateLiteral' ? n.quasis.map((q: Node) => q.value.cooked ?? '').join('x') : null; };

  const top = (n: Node, exported: boolean) => {
    if (n.type === 'FunctionDeclaration' && n.id) declare(n.id.name, `${n.id.name}()`, n);
    if (n.type === 'ClassDeclaration' && n.id) {
      declare(n.id.name, `class ${n.id.name}`, n);
      // Something outside may call the methods of these.
      if (!n.implements?.length) for (const m of n.body.body) if (m.type === 'ClassMethod' && m.kind === 'method' && m.body && !m.computed && nameOf(m.key) && !m.decorators?.length) declare(nameOf(m.key)!, `${n.id.name}.${nameOf(m.key)}()`, m, n.superClass ? nameOf(n.superClass) ?? '?' : n.id.name);
    }
    if (exported && n.type === 'VariableDeclaration') for (const d of n.declarations) if (d.id.type === 'Identifier' && d.init && /Function|Class/.test(bare(d.init).type)) declare(d.id.name, `${d.id.name}${/Class/.test(bare(d.init).type) ? '' : '()'}`, d);
  };
  for (const n of ast.body) { if (n.type === 'ExportNamedDeclaration') { if (n.declaration) top(n.declaration, true); } else top(n, false); }

  const visit = (n: Node, owners: Node[], inPromise: boolean) => {
    const named = nameOf(n);
    if (named !== null && named.length < 80) count(out.names, named);
    if (n.type === 'ExportSpecifier' && nameOf(n.local) === nameOf(n.exported)) return;
    if (/^Class(?:Declaration|Expression)$/.test(n.type)) owners = [n];
    else if (/^Class(?:Private)?Method$/.test(n.type)) { if (n.kind !== 'constructor') owners = [n]; } else if (isFn(n)) owners = [...owners, n];
    const said = n.type === 'StringLiteral' || n.type === 'TemplateLiteral' ? literal(n) : null;
    if (said) { const why = fragile(said, false); if (why) add('selector', n, owners, `${short(n)}  ${why}`); }
    if (n.type === 'ThrowStatement') add('check', n, owners.slice(-1), 'throw');
    if (n.type === 'CallExpression') {
      const callee = bare(n.callee), name = callee.type === 'Identifier' ? callee.name : nameOf(callee.property);
      // Such as expect.poll() and assert.equal().
      const from = callee.type === 'MemberExpression' ? nameOf(bare(callee.object)) : null;
      if ((name && isCheck(name)) || (from && isCheck(from))) add('check', n, owners, name ?? from!);
      if (name === 'waitForTimeout' || (name === 'setTimeout' && inPromise && isPause(n.arguments[0]))) add('wait', n, owners);
      const first = n.arguments[0] && literal(n.arguments[0]);
      if (first && callee.type === 'MemberExpression' && !fragile(first, false) && takesSelector(name ?? '', n)) { const why = fragile(first, true); if (why) add('selector', n.arguments[0], owners, `${short(n.arguments[0])}  ${why}`); }
    }
    if (n.type === 'ExpressionStatement' && n.expression.type === 'CallExpression') {
      const callee = bare(n.expression.callee);
      if (callee.type === 'MemberExpression' && WAITS.test(nameOf(callee.property) ?? '')) {
        let at = callee.object;
        while (at.type === 'MemberExpression') at = at.object;
        const start = at.type === 'CallExpression' ? bare(at.callee) : null;
        // A plain value, such as expect(await page.title()), has nothing to wait for.
        if (start && (start.name === 'expect' || start.object?.name === 'expect') && at.arguments[0] && bare(at.arguments[0]).type !== 'AwaitExpression') add('unawaited', n.expression, owners);
      }
    }
    const promise = inPromise || (n.type === 'NewExpression' && n.callee.name === 'Promise');
    for (const [k, v] of Object.entries(n)) {
      if (SKIP.has(k) || !v || typeof v !== 'object') continue;
      if (Array.isArray(v)) { for (const x of v) if (x?.type) visit(x, owners, promise); } else if ((v as Node).type) visit(v, owners, promise);
    }
  };
  for (const n of ast.body) visit(n, [], false);
  return out;
}

/** The function given to the call on a line, for a test that can't be followed to its code. */
export function functionAt(file: string, line: number): Node | null {
  let found: Node = null;
  const visit = (n: Node) => {
    if (found || n.loc.start.line > line || n.loc.end.line < line) return;
    if (n.type === 'CallExpression' && n.loc.start.line === line) { const fn = n.arguments.findLast((a: Node) => isFn(a)); if (fn) { found = fn; return; } }
    for (const [k, v] of Object.entries(n)) { if (SKIP.has(k) || !v || typeof v !== 'object') continue; for (const x of Array.isArray(v) ? v : [v]) if (x?.type && x.loc) visit(x); }
  };
  const { ast } = readCode(file);
  if (ast) visit(ast);
  return found;
}

/** A test's steps as text, for finding copies. `loose` leaves out the values, so the same steps with other data match. */
export function shape(fn: Node, loose: boolean): string {
  const out: string[] = [];
  const visit = (n: Node) => {
    if (loose && /^(?:StringLiteral|NumericLiteral|BooleanLiteral|TemplateElement)$/.test(n.type)) return void out.push('·');
    out.push(n.type);
    for (const [k, v] of Object.entries(n)) {
      if (SKIP.has(k) || v === null || v === undefined || k === 'raw') continue;
      if (Array.isArray(v)) { out.push('['); for (const x of v) if (x?.type) visit(x); out.push(']'); } else if (typeof v === 'object') { if ((v as Node).type) visit(v); else if (k === 'value') out.push(JSON.stringify(v)); } else out.push(String(v));
    }
  };
  visit(fn.body);
  return out.join(' ');
}
