import type { Db } from './db.ts';

type Row = Record<string, any>;
/** How many earlier runs decide whether something is new. */
export const EARLIER = 11;

/**
 * Picks the runs that are fair to compare with one: earlier or later runs of the same pipeline.
 * Runs imported by hand have no pipeline, so they're compared with each other. Samples only go with samples. The SQL expects `runs r`.
 */
export function samePipeline(db: Db, runId: string): { where: string; values: (string | number)[] } {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Row;
  // A local rerun belongs with the run its test came from.
  const from = run.rerun_of === null ? run : (db.prepare('SELECT r.* FROM runs r JOIN tests t ON t.run_id = r.id WHERE t.id = ?').get(run.rerun_of) as Row | undefined) ?? run;
  const links = (db.prepare('SELECT link FROM run_links WHERE run_id = ?').all(from.id) as Row[]).map(l => l.link as string);
  const always = 'r.rerun_of IS NULL AND r.is_sample = ?', sample = from.is_sample as number, pipeline = from.pipeline as string | null;
  if (!pipeline && !links.length) return { where: `${always} AND r.pipeline IS NULL AND NOT EXISTS (SELECT 1 FROM run_links l WHERE l.run_id = r.id)`, values: [sample] };
  // A link can cover a whole project, so it only decides for runs imported before their pipeline was recorded.
  const shares = `EXISTS (SELECT 1 FROM run_links l WHERE l.run_id = r.id AND l.link IN (${links.map(() => '?').join()}))`;
  return pipeline ? { where: `${always} AND (r.pipeline = ? OR (r.pipeline IS NULL AND ${shares}))`, values: [sample, pipeline, ...links] } : { where: `${always} AND ${shares}`, values: [sample, ...links] };
}

/** The runs of the same pipeline before this one, newest first. */
export function earlierRuns(db: Db, run: { id: string; startedAt: number }, most = EARLIER): { id: string; name: string; startedAt: number }[] {
  const { where, values } = samePipeline(db, run.id);
  return (db.prepare(`SELECT r.id, r.name, r.started_at FROM runs r WHERE ${where} AND r.started_at < ? AND r.id <> ? ORDER BY r.started_at DESC, r.imported_at DESC LIMIT ?`).all(...values, run.startedAt, run.id, most) as Row[])
    .map(r => ({ id: r.id, name: r.name, startedAt: r.started_at }));
}

/** The one meaning of “new”: there are earlier runs to compare with, and none of them had it, even as a flaky test. `counts` is newest first. */
export const isNew = (counts: number[]) => counts.length > 0 && counts.slice(0, EARLIER).every(n => n === 0);
