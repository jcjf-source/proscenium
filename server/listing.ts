import type { ChildProcess } from 'node:child_process';
import { relative, sep } from 'node:path';
import { askPlaywright } from './ask.ts';

export interface ListedTest { title: string; path: string[]; /** The test file, and where in the code the test is made. */ file: string; at: string; line: number; projects: string[]; skipped: boolean }
export interface Listing { tests: ListedTest[] | null; dirs: string[]; /** Why Playwright gave no list. */ problem: string | null; /** Files it couldn't load, which were left out. */ broken: { file: string; message: string }[]; left: string[]; /** Where Playwright could load the config from. */ folder: string | null }
interface Sent { tests: (Omit<ListedTest, 'projects'> & { project: string })[] | null; dirs: string[]; errors: { message: string; file: string | null }[] }

const WAIT = 3 * 60_000, TRIES = 5;
/** Windows sees C: and c: as the same place. */
export const same = (path: string) => (process.platform === 'win32' ? path.toLowerCase().replaceAll('/', '\\') : path);
const upper = (path: string) => path.replace(/^[a-z]:/, d => d.toUpperCase());

/**
 * Asks Playwright for its tests, the way an editor's test explorer does. That loads the config and the test files, but runs no tests.
 * `only` narrows it to some files, which is quicker, unless one of them won't load.
 * `importers` gives the files that need another, so tests can be left out when something they share won't load.
 */
export async function listTests(o: { cli: string; config: string; folders: string[]; env: Record<string, string | undefined>; running: Set<ChildProcess>; only?: string; stopped?: () => boolean; importers: (file: string) => string[]; clean: (line: string) => string }): Promise<Listing> {
  const out: Listing = { tests: null, dirs: [], problem: null, broken: [], left: [], folder: null };
  const first = (text: string) => text.split(/\r?\n/).map(o.clean).find(l => l.trim())?.trim() ?? null;
  // The editor starts from the folder that's open. Some configs only work from their own.
  const folders = [...new Set(o.folders.map(upper))];
  let folder = 0;
  for (let tries = 0; tries < TRIES + folders.length; tries++) {
    const top = folders[folder], names = out.left.map(f => relative(top, f).split(sep).filter(p => p !== '..').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]'));
    const filter = names.length ? [`^(?!.*[\\\\/](?:${names.join('|')})$)`] : o.only ? [o.only] : [];
    if (filter.join().length > 20_000) { out.problem ??= 'Too many test files couldn’t be loaded.'; return out; }
    const { answer, said } = await askPlaywright<Sent>({ ...o, config: upper(o.config), cwd: top, reporter: 'list-reporter.mjs', args: filter, wait: WAIT });
    if (o.stopped?.()) return out;
    if (!answer?.tests) {
      out.problem ??= first(answer?.errors?.[0]?.message ?? said.join('')) ?? 'It stopped without saying why.';
      if (++folder < folders.length) continue;
      return out;
    }
    out.folder = top;
    out.dirs = answer.dirs ?? [];
    const errors = answer.errors ?? [], none = errors.length === 1 && /^Error: No tests found|^No tests found/.test(errors[0].message);
    if (!errors.length || answer.tests.length || none) {
      const all = new Map<string, ListedTest>();
      for (const { project, ...t } of answer.tests) {
        const key = JSON.stringify([t.file, t.path, t.title]), known = all.get(key);
        if (known) { known.projects.push(project); known.skipped &&= t.skipped; } else all.set(key, { ...t, projects: [project] });
      }
      return { ...out, tests: [...all.values()], problem: null };
    }
    // One file that won't load hides every test, so ask again without it and anything that needs it.
    const before = out.left.length;
    for (const e of errors) if (e.file) {
      if (!out.broken.some(b => same(b.file) === same(e.file!))) out.broken.push({ file: e.file, message: first(e.message) ?? 'It couldn’t be loaded.' });
      for (const f of [e.file, ...o.importers(e.file)]) if (!out.left.some(x => same(x) === same(f))) out.left.push(f);
    }
    if (out.left.length === before) { out.problem = first(errors[0].message) ?? 'It couldn’t load your tests.'; return out; }
  }
  out.problem ??= out.broken[0]?.message ?? 'It couldn’t load your tests.';
  return out;
}
