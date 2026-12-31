import { stripAnsi } from './text.ts';
import type { AffectedArea, Figure, FigureNote, Rule, Rulebook, TestRules } from '../shared/types.ts';

/** A rule with the words that make it relevant. */
export interface RuleEntry { rule: Rule; words: string[] }
export interface AreaEntry { id: string; name: string; why: string; importance: number; words: string[]; hints: string[]; rules: RuleEntry[] }
/** Everything known about rules at one moment: the built-in ones and the user's own. */
export interface Book { areas: AreaEntry[]; view: Rulebook }

export interface TestText { file: string; path: string[]; title: string; message: string | null }

const spaced = (s: string) => ` ${s.replace(/\bT\s?\+\s?([0-3])\b/g, 'tplus$1')
  .replace(/([A-Z]{2,})s\b/g, '$1')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** A word or phrase as a pattern that also accepts its plural. */
const pattern = (word: string) => { const w = spaced(word).trim(); return /[^aeiou]y$/i.test(w) ? `${w.slice(0, -1)}(?:y|ies)` : `${w}s?`; };
/** One matcher for a list of words. Those in capitals only match in capitals, so "Lisa" isn't a Lifetime ISA. */
function matcher(words: string[]) {
  const build = (list: string[]) => (list.length ? new RegExp(` (${list.map(pattern).join('|')})(?= )`, 'g') : null);
  const exact = build(words.filter(w => /^[A-Z]+$/.test(w)));
  const loose = build(words.filter(w => !/^[A-Z]+$/.test(w)).map(w => w.toLowerCase()));
  return {
    test: (text: string) => { for (const [re, s] of [[exact, text], [loose, text.toLowerCase()]] as const) if (re) { re.lastIndex = 0; if (re.test(s)) return true; } return false; },
    count: (text: string) => new Set([...(exact ? text.matchAll(exact) : []), ...(loose ? text.toLowerCase().matchAll(loose) : [])].map(m => m[1].toLowerCase())).size,
  };
}
type Matcher = ReturnType<typeof matcher>;
interface Compiled { area: AreaEntry; words: Matcher; hints: Matcher; rules: { rule: Rule; words: Matcher }[] }
const compiled = new WeakMap<Book, Compiled[]>();
function compile(book: Book) {
  let done = compiled.get(book);
  if (!done) compiled.set(book, done = book.areas.map(area => ({ area, words: matcher(area.words), hints: matcher(area.hints), rules: area.rules.map(r => ({ rule: r.rule, words: matcher(r.words) })) })));
  return done;
}

const nameOf = (t: TestText) => spaced([t.file, ...t.path, t.title].join(' / '));
interface Match { area: AreaEntry; /** Rules whose own words also appear, best first. */ rules: { rule: Rule; score: number }[] }

function match(book: Compiled[], names: string, message: string, platform: boolean): Match[] {
  const all = names + message;
  return book.filter(a => a.words.test(all) || (platform && a.hints.test(names)))
    .map(a => ({ area: a.area, rules: a.rules.map(r => ({ rule: r.rule, score: r.words.count(all) })).filter(r => r.score).sort((x, y) => y.score - x.score) }));
}

/** The calendar date in the UK, where every rule here applies. */
export const ukDate = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
export const longDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

interface Amount { value: number; unit: '£' | '%' | null; text: string }
/** Numbers a person would read as amounts. Years, dates, times and parts of ids are left out. */
export function amounts(text: string): Amount[] {
  const clean = text.replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?|\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|\b(?:19|20)\d{2}\s?(?:to|[-/–])\s?(?:20)?\d{2}\b/g, ' ');
  const out: Amount[] = [];
  for (const m of clean.matchAll(/(?<![\w.,-])(£|GBP\s?)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s?%|\s?(?:per cent|k|m)\b)?(?![\w]|,\d|\.\d)/gi)) {
    const tail = (m[4] ?? '').trim().toLowerCase();
    const percent = tail === '%' || tail === 'per cent';
    const value = Number(m[2].replaceAll(',', '') + (m[3] ?? '')) * (tail === 'k' ? 1e3 : tail === 'm' ? 1e6 : 1);
    if (!m[1] && !percent && !m[2].includes(',') && !m[3] && value >= 1900 && value < 2100) continue;
    out.push({ value, unit: m[1] ? '£' : percent ? '%' : null, text: m[0].trim() });
  }
  return out;
}

/** What a failing assertion wanted and what it got, from Playwright's error text. */
export function compared(message: string): { expected: Amount[]; received: Amount[] } {
  const text = stripAnsi(message);
  const values = (label: string) => [...text.matchAll(new RegExp(`^\\s*${label}(?: [a-z]+)*\\s*:\\s*(.+)$`, 'gm'))].map(m => m[1]);
  const wanted = values('Expected');
  // "not" turns the meaning round, so nothing can be said about the figure.
  if (wanted.some(v => /^not\b/.test(v)) || /\)\.not\.to/.test(text)) return { expected: [], received: [] };
  const got = values('Received').filter(v => !/^<element/.test(v));
  if (/^\s*- Expected/m.test(text)) {
    for (const m of text.matchAll(/^\s*([-+])\s+(?!Expected|Received)(.+)$/gm)) (m[1] === '-' ? wanted : got).push(m[2]);
  }
  let expected = amounts(wanted.join('\n'));
  // A missing element has no expected value, but its locator can name one: getByText('£20,000').
  if (!expected.length) expected = amounts([...text.matchAll(/^\s*(?:Locator:|- waiting for|.*waiting for) ?(.+)$/gm)].map(m => m[1]).join('\n')).filter(a => a.unit === '£');
  const received = amounts(got.join('\n'));
  const same = (a: Amount) => (b: Amount) => a.value === b.value;
  return { expected: expected.filter(a => !received.some(same(a))), received: received.filter(a => !expected.some(same(a))) };
}

/** Whether a number in a test could be this kind of figure, given how it was written and what the test is about. */
function fits(figure: Figure, a: Amount, ruleMatched: boolean, all: string) {
  switch (figure.kind) {
    case 'money': return a.unit === '£' || (a.unit === null && a.value >= 1000);
    case 'percent': return ruleMatched && (a.unit === '%' || (a.unit === null && !Number.isInteger(a.value)));
    case 'days': return ruleMatched && a.unit === null && / (days?|working days?) /i.test(all);
    case 'age': return ruleMatched && a.unit === null && / (age|aged|ages|years old|birthday) /i.test(all);
  }
}
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;
/** Percentages also turn up as fractions: 10.75% as 0.1075. */
const equals = (figure: Figure, a: Amount, value: number) => close(a.value, value) || (figure.kind === 'percent' && a.unit === null && close(a.value * 100, value));

interface Verdict extends FigureNote { score: number }
function judge(figure: Figure, rule: Rule, areaId: string, score: number, date: string, expected: Amount[], received: Amount[], all: string): Verdict | null {
  const { periods } = figure;
  const now = periods.find(p => (!p.from || p.from <= date) && (!p.to || p.to >= date));
  // Past the last date the figure is known for, there's nothing safe to say.
  if (!now) return null;
  const want = (value: number) => expected.find(a => fits(figure, a, score > 0, all) && equals(figure, a, value));
  const got = (value: number) => received.some(a => fits(figure, a, score > 0, all) && equals(figure, a, value));
  const shown = received.length === 1 && fits(figure, received[0], score > 0, all) ? received[0].text : null;
  const next = periods.find(p => p.from && p.from > date && p.value !== now.value);
  const base = { areaId, ruleId: rule.id, score };
  const { name } = figure;

  if (want(now.value)) {
    if (!received.length) return null;
    const old = periods.findLast(p => p.to && p.to < date && p.value !== now.value && got(p.value));
    if (old) return { ...base, kind: 'app-old', title: 'The app may be using an old figure', text: `The test expects ${now.text}, which is right for the ${name} on the day of this run. The app gave ${old.text}, which stopped applying after ${longDate(old.to!)}.` };
    return { ...base, kind: 'app-differs', title: 'The expected figure is right', text: `${now.text} is the ${name} on the day of this run.${next ? ` It changes to ${next.text} on ${longDate(next.from!)}.` : ''}${shown ? ` The app gave ${shown}.` : ''}` };
  }
  const before = periods.findLast(p => p.to && p.to < date && p.value !== now.value && want(p.value));
  if (before) {
    const right = got(now.value);
    return { ...base, kind: 'test-old', title: 'The test looks out of date', text: `It expects ${before.text}, which was the ${name} until ${longDate(before.to!)}. It’s been ${now.text}${now.from ? ` since ${longDate(now.from)}` : ''}${right ? ', which is what the app gave' : ''}.` };
  }
  const after = periods.find(p => p.from && p.from > date && p.value !== now.value && want(p.value));
  if (after) return { ...base, kind: 'test-early', title: 'The test expects a future figure', text: `${after.text} becomes the ${name} on ${longDate(after.from!)}. Until ${longDate(dayBefore(after.from!))} it’s ${now.text}${got(now.value) ? ', which is what the app gave' : ''}.` };
  const dropped = figure.dropped?.find(d => want(d.value));
  if (dropped) return { ...base, kind: 'test-dropped', title: 'The test expects a figure that was dropped', text: dropped.note };
  return null;
}

function notesFor(matches: Match[], text: TestText, names: string, date: string): FigureNote[] {
  if (!text.message || !matches.length) return [];
  const { expected, received } = compared(text.message);
  if (!expected.length) return [];
  const all = names + spaced(text.message);
  const found = matches.flatMap(({ area, rules }) => area.rules.flatMap(({ rule }) => {
    const score = rules.find(r => r.rule === rule)?.score ?? 0;
    return rule.figures.flatMap(f => judge(f, rule, area.id, score, date, expected, received, all) ?? []);
  }));
  if (!found.length) return [];
  // Several figures share a value, such as £10,000. Keep the ones the test is most clearly about, and stay quiet if that doesn't settle it.
  const best = Math.max(...found.map(n => n.score));
  const top = found.filter(n => n.score === best);
  if (best === 0 && top.length > 1) return [];
  // A value that's right today beats one that used to be right for something else.
  const current = top.filter(n => n.kind.startsWith('app'));
  const seen = new Set<string>();
  return (current.length ? current : top).filter(n => !seen.has(n.areaId) && seen.add(n.areaId)).map(({ score: _, ...note }) => note);
}

/** Whether these tests are for an investment platform, which decides if everyday words such as "withdrawal" count. */
export const isPlatform = (book: Book, tests: TestText[]) => compile(book).some(a => tests.some(t => a.words.test(nameOf(t))));

const failing = (outcome: string) => outcome === 'failed' || outcome === 'flaky';

export function affected(book: Book, tests: (TestText & { id: number; outcome: string })[], startedAt: number) {
  const areas = compile(book);
  const names = new Map(tests.map(t => [t, nameOf(t)]));
  const platform = [...names.values()].some(n => areas.some(a => a.words.test(n)));
  const date = ukDate(startedAt);
  const found = new Map<string, AffectedArea & { importance: number; hits: Map<string, number> }>();
  const notes = new Map<string, FigureNote & { testIds: number[] }>();
  for (const t of tests.filter(t => failing(t.outcome))) {
    const matches = match(areas, names.get(t)!, spaced(t.message ?? ''), platform);
    for (const { area, rules } of matches) {
      let a = found.get(area.id);
      if (!a) found.set(area.id, a = { id: area.id, name: area.name, why: area.why, importance: area.importance, testIds: [], failed: 0, flaky: 0, total: 0, rules: [], hits: new Map() });
      a.testIds.push(t.id);
      if (t.outcome === 'failed') a.failed++; else a.flaky++;
      for (const { rule } of rules.slice(0, 2)) a.hits.set(rule.title, (a.hits.get(rule.title) ?? 0) + 1);
    }
    for (const n of notesFor(matches, t, names.get(t)!, date)) {
      const key = `${n.ruleId}|${n.text}`;
      const same = notes.get(key);
      if (same) same.testIds.push(t.id); else notes.set(key, { ...n, testIds: [t.id] });
    }
  }
  const list = [...found.values()].map(({ importance, hits, ...a }): AffectedArea & { importance: number } => {
    const c = areas.find(x => x.area.id === a.id)!;
    const ids = new Set(a.testIds);
    const total = tests.filter(t => ids.has(t.id) || c.words.test(names.get(t)!) || (platform && c.hints.test(names.get(t)!))).length;
    return { ...a, importance, total, rules: [...hits].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([title]) => title) };
  }).sort((a, b) => a.importance - b.importance || b.failed - a.failed || b.flaky - a.flaky || a.name.localeCompare(b.name));
  return { areas: list.map(({ importance: _, ...a }): AffectedArea => a), notes: [...notes.values()] };
}

/** The rules behind one test. `platform` comes from the whole run, as one test's name may not be enough. */
export function rulesFor(book: Book, test: TestText & { outcome: string }, platform: boolean, startedAt: number): TestRules {
  const names = nameOf(test);
  const date = ukDate(startedAt);
  const matches = match(compile(book), names, spaced(test.message ?? ''), platform).sort((a, b) => a.area.importance - b.area.importance);
  return {
    date,
    notes: failing(test.outcome) ? notesFor(matches, test, names, date) : [],
    areas: matches.map(({ area, rules }) => {
      const shown = (rules.length ? rules.map(r => r.rule) : area.rules.map(r => r.rule)).slice(0, 3);
      return { id: area.id, name: area.name, rules: shown, more: area.rules.length - shown.length };
    }),
  };
}
