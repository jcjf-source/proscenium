import { parseEnv } from 'node:util';

export const readEnv = (text: string) => parseEnv(text.replace(/^\uFEFF/, '')) as Record<string, string>;

interface Entry { name: string; start: number; /** Where the value begins, after the equals sign. */ value: number; /** Where it ends, before any comment on the same line. */ stop: number; end: number }

/** Finds each setting's place in the file, as Node reads it: quoted values can run over several lines. */
function entries(text: string): Entry[] {
  const found: Entry[] = [];
  const line = /^[^\S\r\n]*(?:export[^\S\r\n]+)?([\w.-]+)[^\S\r\n]*=[^\S\r\n]*/;
  for (let at = text.charCodeAt(0) === 0xfeff ? 1 : 0; at < text.length;) {
    const next = () => { const n = text.indexOf('\n', at); return n === -1 ? text.length : n; };
    const m = text.slice(at, next()).match(line);
    if (!m) { at = next() + 1; continue; }
    const start = at, value = at + m[0].length;
    const quote = /["'`]/.test(text[value] ?? '') ? text.indexOf(text[value], value + 1) : -1;
    at = quote === -1 ? value : quote;
    const end = text[next() - 1] === '\r' ? next() - 1 : next();
    const stop = quote === -1 ? value + text.slice(value, end).replace(/\s*#.*$/s, '').trimEnd().length : quote + 1;
    found.push({ name: m[1], start, value, stop, end });
    at = next() + 1;
  }
  return found;
}

/** Writes a value so that it reads back as exactly the same thing. Null when no kind of quotes will do. */
function write(value: string, eol: string): string | null {
  for (const text of [value, `"${value}"`, `'${value}'`, `\`${value}\``]) {
    const written = text.replaceAll('\n', eol);
    // Something after it, so a value that runs on is noticed.
    try { const back = readEnv(`A=${written}\nB=1\n`); if (back.A?.replaceAll('\r\n', '\n') === value && back.B === '1' && Object.keys(back).length === 2) return written; } catch { /* try the next */ }
  }
  return null;
}

/** Settings that belong together, so a new one goes beside its relatives. */
const family = (name: string) => name.match(/^(?:API_\d+_|RERUN_\d+_)/)?.[0] ?? name.match(/^[A-Z]+_/)?.[0] ?? name;

/** Changes settings in the text of a .env file, leaving its comments and everything else as they were. Null removes one. */
export function editEnv(text: string, changes: Record<string, string | null>): string {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const before = readEnv(text);
  let out = text;
  for (const [name, raw] of Object.entries(changes)) {
    const value = raw?.replaceAll('\r\n', '\n').trim() ?? null;
    const all = entries(out), own = all.filter(e => e.name === name);
    if (value === null) {
      for (const e of own.reverse()) out = out.slice(0, e.start) + out.slice(e.end).replace(/^\r?\n/, '');
      continue;
    }
    const written = write(value, eol);
    if (written === null) throw new Error(`${name} has every kind of quote mark in it, which a .env file can’t hold.`);
    // The last one in the file is the one that counts.
    const last = own.at(-1);
    if (last) { out = `${out.slice(0, last.value)}${written}${out.slice(last.stop)}`; continue; }
    const wider = family(name).replace(/\d+_$/, '');
    const beside = all.findLast(e => family(e.name) === family(name)) ?? all.findLast(e => e.name.startsWith(wider));
    if (beside) out = `${out.slice(0, beside.end)}${eol}${name}=${written}${out.slice(beside.end)}`;
    else out = `${out}${out && !out.endsWith('\n') ? eol : ''}${name}=${written}${eol}`;
  }
  // Reading it back proves that nothing else was disturbed.
  const after = readEnv(out);
  for (const name of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(changes)])) {
    const wanted = Object.hasOwn(changes, name) ? changes[name]?.replaceAll('\r\n', '\n').trim() : before[name];
    if (after[name]?.replaceAll('\r\n', '\n') !== wanted?.replaceAll('\r\n', '\n')) throw new Error(`The .env file is laid out in a way that can’t be changed safely, near ${name}. Edit it by hand instead.`);
  }
  return out;
}
