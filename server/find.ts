import { basename } from 'node:path';
import type { ListedTest } from './listing.ts';

export interface Wanted { file: string; path: string[]; title: string; project: string }
export type Match = { test: ListedTest; project: string; /** Anything that isn't quite as it was when the test failed. */ notes: string[] } | { problem: string } | null;

const slashes = (file: string) => file.replaceAll('\\', '/').replace(/^(?:\.{0,2}\/)+/, '').toLowerCase();
const isFile = (listed: string, wanted: string) => `/${slashes(listed)}`.endsWith(`/${slashes(wanted)}`);
const quoted = (names: string[]) => names.map(n => `“${n}”`).join(', ');

/** Finds a test from a report in Playwright's own list. It has to have the same name, but may have moved to another file. Null when it isn't there. */
export function findListed(list: ListedTest[], wanted: Wanted): Match {
  const named = list.filter(t => t.title.trim() === wanted.title.trim() && t.path.join('\n') === wanted.path.join('\n'));
  const here = named.filter(t => isFile(t.file, wanted.file)), alike = named.filter(t => basename(slashes(t.file)) === basename(slashes(wanted.file)));
  const found = [here, alike, named].find(some => some.length);
  if (!found) return null;
  // Copies in several projects can share a name, so the project it failed in may settle it.
  const own = found.filter(t => t.projects.includes(wanted.project)), test = found.length === 1 ? found[0] : own.length === 1 ? own[0] : null;
  if (!test) return { problem: `Your copy has ${found.length} tests with this name, in ${found.slice(0, 3).map(t => t.file).join(', ')}${found.length > 3 ? ' and others' : ''}, so Proscenium can’t tell which one failed.` };
  const notes = here.length ? [] : [`This test has moved to ${test.file} in your copy, so that’s the one that ran.`];
  // Reports leave the project out when the config has none.
  if (!wanted.project || test.projects.includes(wanted.project)) return { test, project: wanted.project, notes };
  if (test.projects.length > 1) return { problem: `Your Playwright config doesn’t run this test in a project called “${wanted.project}”. It has ${quoted(test.projects)}.` };
  const [project] = test.projects;
  return { test, project, notes: [...notes, project ? `This failed in the project “${wanted.project}”, but your config only runs it in “${project}”, so it ran there.` : `This failed in the project “${wanted.project}”, but your config has no projects, so it ran without one.`] };
}

/** The test whose name is most like the one that's gone, for when it was only reworded. */
export function closest(list: ListedTest[], wanted: Wanted): ListedTest | null {
  const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []), want = words(wanted.title);
  const score = (t: ListedTest) => { const has = words(t.title); return 2 * [...want].filter(w => has.has(w)).length / (want.size + has.size || 1) + (isFile(t.file, wanted.file) ? 0.1 : 0); };
  let best: ListedTest | null = null, most = 0.6;
  for (const t of list) { const s = score(t); if (s >= most && s > (best ? most : 0)) { best = t; most = s; } }
  return best;
}
