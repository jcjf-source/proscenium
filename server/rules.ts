import { readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { type AreaEntry, type Book } from './domain.ts';
import { AREAS, CHANGES, CHECKED } from './rulebook.ts';
import type { Figure, FigureKind, OwnRules, Period } from '../shared/types.ts';

export class RulesError extends Error {}

const STARTER = {
  rules: [
    {
      title: 'Example: fund dealing cut-off',
      area: 'Dealing and settlement',
      words: ['cut-off', 'fund order'],
      rule: 'Replace this with your own rule. Fund orders placed after 12:00 are dealt on the next working day.',
    },
    {
      title: 'Example: platform fee',
      area: 'Costs and charges',
      words: ['platform fee'],
      rule: 'Replace this with your own rule. When a figure changes, add the new one with its start date and keep the old one.',
      figures: [
        { name: 'Platform fee', value: '0.45%' },
        { name: 'Platform fee', value: '0.40%', from: '2027-04-06' },
      ],
      link: 'https://example.com/our-charges',
    },
  ],
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

function readValue(value: unknown): { kind: FigureKind; value: number; text: string } | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const number = (s: string) => Number(s.replaceAll(',', ''));
  const NUM = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
  const rules: [RegExp, FigureKind][] = [[new RegExp(`^£${NUM}$`), 'money'], [new RegExp(`^${NUM}\\s?%$`), 'percent'], [new RegExp(`^${NUM} (?:calendar |working |business )?days?$`), 'days'], [new RegExp(`^(?:age )?${NUM}(?: years old)$|^age ${NUM}$`), 'age']];
  for (const [re, kind] of rules) { const m = text.match(re); if (m) return { kind, value: number(m[1] ?? m[2]), text }; }
  return null;
}

/** Reads the user's file. Every rule that makes sense is kept, and each problem is described so they can find it. */
export function parseOwn(raw: string, areas: AreaEntry[], file: string): { areas: AreaEntry[]; count: number; problems: string[] } {
  const problems: string[] = [];
  let data: unknown;
  // Notepad can add an invisible mark at the start of a file, which isn't valid JSON.
  const text = raw.replace(/^\uFEFF/, '');
  try { data = JSON.parse(text); } catch (e) {
    const at = (e as Error).message.match(/position (\d+)/)?.[1];
    const line = at ? text.slice(0, Number(at)).split('\n').length : null;
    return { areas, count: 0, problems: [`${file} can’t be read${line ? `. Look at line ${line}, or just before it,` : ', so check it'} for a missing comma, quote or bracket.`] };
  }
  const list = (data as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(list)) return { areas, count: 0, problems: [`${file} needs a list called "rules".`] };

  const result = areas.map(a => ({ ...a, words: [...a.words], rules: [...a.rules] }));
  let count = 0;
  list.forEach((entry: unknown, i) => {
    const r = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const title = typeof r.title === 'string' ? r.title.trim() : '';
    const problem = (what: string) => { problems.push(`${title ? `“${title}”` : `Rule ${i + 1}`} ${what}`); };
    if (!title) return problem('needs a "title".');
    if (typeof r.rule !== 'string' || !r.rule.trim()) return problem('needs a "rule", the sentence people will read.');
    if (typeof r.area !== 'string' || !slug(r.area)) return problem('needs an "area", such as "Dealing and settlement".');
    const words = Array.isArray(r.words) ? r.words.filter((w): w is string => typeof w === 'string' && /[\p{L}\p{N}]/u.test(w)).map(w => w.trim()) : [];
    if (!words.length) return problem('needs "words", a list of what to look for in test names and errors.');
    if (r.link !== undefined && (typeof r.link !== 'string' || !/^https?:\/\//.test(r.link))) return problem('has a "link" that doesn’t start with https://.');

    const figures: Figure[] = [];
    for (const f of (r.figures === undefined ? [] : Array.isArray(r.figures) ? r.figures : [null]) as (Record<string, unknown> | null)[]) {
      const value = readValue(f?.value);
      if (!f || typeof f.name !== 'string' || !f.name.trim()) return problem('has a figure without a "name".');
      if (!value) return problem(`has a value for ${f.name} that isn’t understood. Use one like "£20,000", "0.45%", "14 days" or "age 18".`);
      for (const key of ['from', 'to']) if (f[key] !== undefined && !isDate(f[key])) return problem(`has a "${key}" date for ${f.name} that isn’t a real date. Use one like "2027-04-06".`);
      const period: Period = { value: value.value, text: value.text, from: (f.from as string) ?? null, to: (f.to as string) ?? null };
      const same = figures.find(x => x.name === (f.name as string).trim());
      if (same && same.kind !== value.kind) return problem(`mixes different kinds of value for ${f.name}.`);
      if (same) same.periods.push(period); else figures.push({ name: f.name.trim(), kind: value.kind, periods: [period] });
    }
    for (const f of figures) {
      f.periods.sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
      // A value lasts until the next one starts.
      f.periods.forEach((p, n) => { const next = f.periods[n + 1]?.from; if (next && (!p.to || p.to >= next)) p.to = new Date(Date.parse(next) - 86_400_000).toISOString().slice(0, 10); });
      if (f.periods.some((p, n) => n > 0 && !p.from) || f.periods.some(p => p.from && p.to && p.from > p.to)) return problem(`has values for ${f.name} whose dates overlap. Give each new value its own "from" date.`);
    }

    const id = slug(r.area);
    let area = result.find(a => a.id === id || slug(a.name) === id);
    if (!area) result.push(area = { id: `own-${id}`, name: r.area.trim(), why: 'From your own rules.', importance: 2, words: [], hints: [], rules: [] });
    area.words.push(...words);
    area.rules.unshift({ words, rule: { id: `own-${i + 1}`, title, text: r.rule.trim(), figures, source: r.link ? { name: 'Your link', url: r.link as string } : null, checked: null, own: true } });
    count++;
  });
  return { areas: result, count, problems };
}

const builtIn: AreaEntry[] = AREAS.map(a => ({ ...a, rules: a.rules.map(({ words, ...r }) => ({ words, rule: { ...r, figures: r.figures ?? [], checked: CHECKED, own: false } })) }));

/** The built-in rules with the user's own added. Their file is read again whenever it changes. */
export class Rules {
  private readonly path: string | null;
  private cached: { stamp: string; book: Book } | null = null;
  constructor(path: string | null) { this.path = path; }

  book(): Book {
    const stat = this.path ? statSync(this.path, { throwIfNoEntry: false }) : undefined;
    const stamp = stat ? `${stat.mtimeMs}/${stat.size}` : '';
    if (this.cached?.stamp === stamp) return this.cached.book;
    let areas = builtIn;
    const own: OwnRules = { path: this.path, exists: !!stat, count: 0, problems: [] };
    if (stat) {
      try {
        const read = parseOwn(readFileSync(this.path!, 'utf8'), builtIn, basename(this.path!));
        areas = read.areas; own.count = read.count; own.problems = read.problems;
      } catch { own.problems = [`${this.path} can’t be opened. Check that it’s a file you can read.`]; }
    }
    const book: Book = {
      areas,
      view: { areas: areas.map(a => ({ id: a.id, name: a.name, why: a.why, rules: a.rules.map(r => r.rule) })), changes: CHANGES, checked: CHECKED, own },
    };
    this.cached = { stamp, book };
    return book;
  }

  /** Makes a file to start from, and never replaces one that's there. */
  async createStarter() {
    if (!this.path) throw new RulesError('There’s nowhere to keep your own rules. Set PROSCENIUM_RULES in .env.');
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.path, `${JSON.stringify(STARTER, null, 2)}\n`, { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new RulesError(`Couldn’t create ${this.path}. Check that you can write to that folder, or set PROSCENIUM_RULES in .env.`);
    }
  }
}
