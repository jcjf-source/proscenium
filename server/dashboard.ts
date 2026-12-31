import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { earlierRuns, isNew } from './history.ts';
import type { Book } from './domain.ts';
import { ImportError } from './archive.ts';
import { getRun } from './queries.ts';
import type { AreaTotal, FailingView, FlakyView, FoundTest, Tile, TileType } from '../shared/types.ts';

type Row = Record<string, any>;
const TYPES: TileType[] = ['overall', 'health', 'rates', 'pipelines', 'failing', 'trend', 'flaky', 'runs', 'cron', 'services', 'areas', 'coming'];
const WIDTHS = [2, 3, 4, 6] as const, DAYS = [7, 14, 30, 90] as const, ORDERS = ['lowest', 'newest', 'name'] as const, BUILDS = [10, 20, 30] as const;
const MOST_TILES = 30, STREAK = 30;

/** Checks a layout from the page, so nothing odd is ever stored. */
export function readTiles(input: unknown): Tile[] {
  if (!Array.isArray(input)) throw new ImportError('That isn’t a dashboard.');
  if (input.length > MOST_TILES) throw new ImportError(`A dashboard can have up to ${MOST_TILES} tiles.`);
  const seen = new Set<string>();
  return input.map((raw): Tile => {
    const t = (raw ?? {}) as Record<string, unknown>;
    if (!TYPES.includes(t.type as TileType)) throw new ImportError('This version of Proscenium doesn’t have one of those tiles.');
    let id = typeof t.id === 'string' && /^[\w-]{1,40}$/.test(t.id) ? t.id : '';
    if (!id || seen.has(id)) id = randomUUID().slice(0, 8);
    seen.add(id);
    return {
      id, type: t.type as TileType, width: WIDTHS.find(w => w === t.width) ?? 3,
      title: typeof t.title === 'string' && t.title.trim() ? t.title.trim().slice(0, 60) : null,
      pipelines: Array.isArray(t.pipelines) ? [...new Set(t.pipelines.filter((p): p is string => typeof p === 'string' && /^\w{1,40}$/.test(p)))].slice(0, 100) : [],
      days: DAYS.find(d => d === t.days) ?? 14,
      cron: typeof t.cron === 'string' && /^\w{1,40}$/.test(t.cron) ? t.cron : null,
      below: t.below === true, order: ORDERS.find(o => o === t.order) ?? 'lowest', builds: BUILDS.find(b => b === t.builds) ?? 10, range: t.range === '7d' ? '7d' : '24h', problems: t.problems === true,
    };
  });
}

const tile = (id: string, type: TileType, width: Tile['width'], cron: string | null | undefined = null): Tile => ({ id, type, width, title: null, pipelines: [], days: 14, cron: cron ?? null, below: false, order: 'lowest', builds: 10, range: '24h', problems: false });

/** `older` means it was arranged before there were pass rates and cron jobs to put first. */
export function loadTiles(db: Db): { tiles: Tile[]; saved: boolean; older: boolean } {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'dashboard'").get() as Row | undefined;
  if (row) try { const raw = JSON.parse(row.value), tiles = readTiles(raw); return { tiles, saved: true, older: tiles.length > 0 && raw.every((t: object) => !('order' in t)) }; } catch { /* from a newer version, so start again */ }
  const cron = db.prepare('SELECT id FROM cron_dashboards ORDER BY created_at LIMIT 1').get() as Row | undefined;
  return { saved: false, older: false, tiles: [tile('overall', 'overall', 4), tile('health', 'health', 2, cron?.id), tile('rates', 'rates', 6), cron ? tile('cron', 'cron', 6, cron.id) : tile('failing', 'failing', 6)] };
}
export function saveTiles(db: Db, input: unknown) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('dashboard', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(readTiles(input)));
}
export const resetTiles = (db: Db) => void db.prepare("DELETE FROM settings WHERE key = 'dashboard'").run();

interface Source { id: string; name: string }
interface Latest { run: Row; name: string; earlier: string[] }

/** The samples only count until there's something real. */
export const sampleFlag = (db: Db) => (db.prepare('SELECT 1 FROM runs WHERE is_sample = 0 AND rerun_of IS NULL LIMIT 1').get() ? 0 : 1);

/** The newest imported run of each pipeline, with the ones before it. Without any, the newest run there is. */
function latest(db: Db, sources: Source[], everything: boolean): Latest[] {
  const runs = db.prepare('SELECT r.* FROM runs r JOIN run_links l ON l.run_id = r.id WHERE l.link = ? AND r.rerun_of IS NULL ORDER BY r.started_at DESC, r.imported_at DESC LIMIT 1');
  const before = (run: Row) => earlierRuns(db, { id: run.id, startedAt: run.started_at }, STREAK).map(r => r.id);
  const found: Latest[] = [];
  for (const { id, name } of sources) {
    const run = runs.get(id) as Row | undefined;
    // Two links can cover the same pipeline.
    if (run && !found.some(f => f.run.id === run.id)) found.push({ run, name, earlier: before(run) });
  }
  if (found.length || !everything) return found;
  const run = db.prepare('SELECT * FROM runs WHERE is_sample = ? AND rerun_of IS NULL ORDER BY started_at DESC, imported_at DESC LIMIT 1').get(sampleFlag(db)) as Row | undefined;
  return run ? [{ run, name: run.name, earlier: before(run) }] : [];
}

/** What's failing in the latest results, with the same error in several pipelines counted once. */
export function failing(db: Db, sources: Source[], everything: boolean): FailingView {
  const runs = latest(db, sources, everything);
  const patterns = db.prepare("SELECT fingerprint, headline, COUNT(*) n, MIN(id) test, title FROM tests WHERE run_id = ? AND outcome = 'failed' AND fingerprint IS NOT NULL GROUP BY fingerprint");
  const had = db.prepare("SELECT 1 FROM tests WHERE run_id = ? AND fingerprint = ? AND outcome = 'failed' LIMIT 1");
  // Flaky tests count here, as they do on the run's page.
  const count = db.prepare('SELECT COUNT(*) n FROM tests WHERE run_id = ? AND fingerprint = ?');
  const items = new Map<string, FailingView['items'][number]>();
  for (const { run, name, earlier } of runs) {
    for (const p of patterns.all(run.id) as Row[]) {
      const since = earlier.findIndex(id => !had.get(id, p.fingerprint));
      const streak = 1 + (since === -1 ? earlier.length : since);
      const item: FailingView['items'][number] = items.get(p.fingerprint) ?? { fingerprint: p.fingerprint, headline: p.headline, tests: 0, streak: 0, isNew: false, compared: false, where: [] };
      item.tests += p.n;
      item.streak = Math.max(item.streak, streak);
      // In several pipelines, it's only new if it's new in all that have earlier runs.
      if (earlier.length) { item.isNew = isNew(earlier.map(id => (count.get(id, p.fingerprint) as Row).n)) && (item.isNew || !item.compared); item.compared = true; }
      item.where.push({ runId: run.id, name, tests: p.n, testId: p.test, title: p.title });
      items.set(p.fingerprint, item);
    }
  }
  return { runs: runs.map(({ run, name }) => ({ id: run.id, name, startedAt: run.started_at })), items: [...items.values()].sort((a, b) => b.tests - a.tests || b.streak - a.streak || a.headline.localeCompare(b.headline)) };
}

/** Tests that needed a retry to pass, most often first. */
export function flaky(db: Db, sources: Source[], everything: boolean, days: number): FlakyView {
  const from = Date.now() - days * 86_400_000;
  const scope = everything ? 'r.is_sample = ?' : `r.id IN (SELECT run_id FROM run_links WHERE link IN (${sources.map(() => '?').join()}))`;
  const values = everything ? [sampleFlag(db)] : sources.map(s => s.id);
  const where = `r.rerun_of IS NULL AND r.started_at >= ? AND ${scope}`;
  const { n } = db.prepare(`SELECT COUNT(*) n FROM runs r WHERE ${where}`).get(from, ...values) as Row;
  // With MAX, SQLite takes the other columns from the newest run.
  const rows = db.prepare(`SELECT t.id, t.title, t.file, t.project, MAX(r.started_at) at, COUNT(DISTINCT r.id) runs, SUM(t.outcome = 'flaky') flaky, SUM(t.outcome = 'failed') failed
    FROM tests t JOIN runs r ON r.id = t.run_id WHERE ${where} AND t.outcome <> 'skipped' GROUP BY t.key HAVING SUM(t.outcome = 'flaky') > 0 ORDER BY flaky DESC, failed DESC, t.title LIMIT 50`).all(from, ...values) as Row[];
  return { runs: n, tests: rows.map(r => ({ testId: r.id, title: r.title, file: r.file, project: r.project, runs: r.runs, flaky: r.flaky, failed: r.failed })) };
}

/** Investment platform areas touched by the latest failures. */
export function areas(db: Db, sources: Source[], everything: boolean, book: Book): AreaTotal[] {
  const totals = new Map<string, AreaTotal>();
  for (const { run, name } of latest(db, sources, everything)) {
    for (const a of getRun(db, run.id, book)?.areas ?? []) {
      const t = totals.get(a.id) ?? { id: a.id, name: a.name, failed: 0, flaky: 0, where: [] };
      t.failed += a.failed;
      t.flaky += a.flaky;
      t.where.push({ runId: run.id, name });
      totals.set(a.id, t);
    }
  }
  return [...totals.values()];
}

/** Tests whose name or file has this in it, each as it was in its newest run. Failing ones come first. */
export function findTests(db: Db, text: string): FoundTest[] {
  const like = `%${text.trim().slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`;
  if (like === '%%') return [];
  const rows = db.prepare(`SELECT * FROM (SELECT t.id, t.title, t.file, t.project, t.outcome, r.name run, MAX(r.started_at) at FROM tests t JOIN runs r ON r.id = t.run_id
    WHERE r.rerun_of IS NULL AND r.is_sample = ? AND (t.title LIKE ? ESCAPE '\\' OR t.file LIKE ? ESCAPE '\\') GROUP BY t.key) ORDER BY outcome <> 'failed', at DESC, title LIMIT 8`).all(sampleFlag(db), like, like) as Row[];
  return rows.map(({ id, title, file, project, outcome, run }) => ({ id, title, file, project, outcome, run }));
}
