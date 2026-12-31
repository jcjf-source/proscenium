import type { BuildStatus, Counts, CronCell, CronJob, PipelineStatus, RunSummary } from './types.ts';
import { meetsMark, passRate, rateText } from './pass.ts';

export type State = 'ok' | 'bad' | 'unsure' | 'unknown';
const many = (n: number) => n.toLocaleString('en');
export const words = (c: Counts) => {
  if (!c.failed) return c.flaky ? `${many(c.flaky)} flaky` : `${many(c.passed)} ${c.passed === 1 ? 'test' : 'tests'} passed`;
  return `${many(c.failed)} failed, ${rateText(passRate(c)!)} passed`;
};
const results: Record<string, string> = { succeeded: 'Succeeded', failed: 'Build failed', partiallySucceeded: 'Partly succeeded', canceled: 'Cancelled' };

/** How a build did against the pass mark. `unsure` means it failed, but how many tests passed isn't known yet. */
export function judge(b: BuildStatus, mark: number): { state: State; text: string; counts: Counts | null } {
  const by = (counts: Counts) => ({ state: meetsMark(counts, mark) ? 'ok' as const : 'bad' as const, text: words(counts), counts });
  if (b.run) return by(b.run.counts);
  const broke = b.result === 'failed' || b.result === 'partiallySucceeded';
  // When a build broke with no failed tests, something else broke it, and no percentage excuses that.
  if (b.tests && (!broke || b.tests.failed)) return by(b.tests);
  if (!broke) return { state: b.result === 'succeeded' ? 'ok' : 'unknown', text: results[b.result] ?? 'Result unknown', counts: null };
  return { state: !b.tests && b.report && mark < 100 ? 'unsure' : 'bad', text: results[b.result], counts: null };
}

/** One build or run of a pipeline. `counts` is null when nobody knows how many tests passed. */
export interface Point { key: string; at: number; state: State; counts: Counts | null; text: string; label: string; runId: string | null; url: string | null }

const ofRun = (r: RunSummary, mark: number): Point => ({ key: r.id, at: r.startedAt, state: meetsMark(r.counts, mark) ? 'ok' : 'bad', counts: r.counts, text: words(r.counts), label: r.name, runId: r.id, url: null });
/** Imported runs, oldest first. */
export const runPoints = (runs: RunSummary[], mark: number, most = 30) => runs.map(r => ofRun(r, mark)).sort((a, b) => a.at - b.at).slice(-most);

/** A pipeline's recent builds, oldest first, with imported runs from before Azure DevOps' list starts. */
export function pointsOf(p: PipelineStatus, runs: RunSummary[], most = 30): Point[] {
  const builds = p.builds.map((b): Point => {
    const { state, text, counts } = judge(b, p.passMark);
    return { key: String(b.id), at: b.finishedAt ?? 0, state, counts, text, label: b.number, runId: b.run?.id ?? null, url: b.url };
  });
  const have = new Set(builds.map(b => b.runId)), start = Math.min(...builds.map(b => b.at));
  const older = runs.filter(r => r.links.includes(p.id) && !have.has(r.id) && r.startedAt < start).map(r => ofRun(r, p.passMark));
  return [...older, ...builds].sort((a, b) => a.at - b.at).slice(-most);
}

export interface Day { /** When the day ends. */ at: number; counts: Counts | null; /** How many pipelines it covers. */ from: number }
const DAY = 86_400_000, STALE = 14 * DAY;
/** All pipelines together at the end of each day, going by the newest build each had by then. A build whose tests nobody knows leaves its pipeline out. */
export function byDay(pipelines: Point[][], now: number, days = 10): Day[] {
  const end = new Date(now); end.setHours(23, 59, 59, 999);
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(end); day.setDate(day.getDate() - (days - 1 - i));
    const at = day.getTime(), sum: Counts = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
    let from = 0;
    // Two links can cover the same pipeline.
    const counted = new Set<string>();
    for (const points of pipelines) {
      // A cancelled build says nothing about the tests.
      const last = points.findLast(p => p.at <= at && p.at > at - STALE && (p.state !== 'unknown' || p.counts));
      if (!last?.counts || passRate(last.counts) === null || counted.has(last.key)) continue;
      counted.add(last.key);
      from++;
      for (const k of ['passed', 'failed', 'flaky', 'skipped'] as const) sum[k] += last.counts[k];
    }
    return { at, counts: from ? sum : null, from };
  });
}

export type Cell = CronCell | 'missed';
const join = (a: CronCell, b: CronCell): CronCell => (a === b || b === 'none' ? a : a === 'none' ? b : a === 'unknown' ? b : b === 'unknown' ? a : 'mixed');
/** A job's history in half as many, wider pieces. When it has stopped running, the times it would usually have run show as missed. */
export function strip(job: Pick<CronJob, 'history' | 'status'>): Cell[] | null {
  if (!job.history) return null;
  const cells: Cell[] = [];
  for (let i = 0; i < job.history.length; i += 2) cells.push(join(job.history[i], job.history[i + 1] ?? 'none'));
  const ran = cells.flatMap((c, i) => (c === 'none' ? [] : [i]));
  if (job.status === 'late' && ran.length > 1) {
    const gaps = ran.slice(1).map((r, i) => r - ran[i]).sort((a, b) => a - b), gap = gaps[gaps.length >> 1];
    for (let i = ran.at(-1)! + gap; i < cells.length; i += gap) cells[i] = 'missed';
  }
  return cells;
}
