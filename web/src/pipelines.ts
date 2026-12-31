import { useCallback, useEffect, useState } from 'react';
import type { BuildStatus, Counts, CronStatus, Outcome, PipelineOverview, PipelineStatus } from '../../shared/types.ts';
import { meetsMark, passRate, rateText } from '../../shared/pass.ts';
import { ago, api, plural } from './api.ts';
import { fractionOf, type Downloads } from './Downloads.tsx';

export interface Pipelines { data: PipelineOverview | null; error: string | null; reload: () => void; check: () => Promise<void>; seen: () => Promise<void> }

/** Follows every pipeline, more closely while Azure DevOps is being asked. `arrived` changes when a download finishes. */
export function usePipelines(arrived: string): Pipelines {
  const [data, setData] = useState<PipelineOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = useCallback(async (path = '/api/pipelines/overview', method = 'GET') => {
    try { setData(await api<PipelineOverview>(path, { method })); setError(null); } catch (e) { setError((e as Error).message); }
  }, []);
  const waiting = !!data?.checking;
  useEffect(() => { void ask(); }, [ask, arrived]);
  useEffect(() => {
    const look = () => { if (!document.hidden) void ask(); };
    const timer = setInterval(look, waiting ? 1200 : 60_000);
    document.addEventListener('visibilitychange', look);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', look); };
  }, [ask, waiting]);
  return { data, error, reload: useCallback(() => void ask(), [ask]), check: useCallback(() => ask('/api/pipelines/overview', 'POST'), [ask]), seen: useCallback(() => ask('/api/pipelines/seen', 'POST'), [ask]) };
}

const many = (n: number) => n.toLocaleString('en');
const words = (c: Counts) => {
  if (!c.failed) return c.flaky ? `${many(c.flaky)} flaky` : `${plural(c.passed, 'test')} passed`;
  return `${many(c.failed)} failed, ${rateText(passRate(c)!)} passed`;
};
const results: Record<string, string> = { succeeded: 'Succeeded', failed: 'Build failed', partiallySucceeded: 'Partly succeeded', canceled: 'Cancelled' };
const broke = (b: BuildStatus) => b.result === 'failed' || b.result === 'partiallySucceeded';

/** How a build did against the pass mark. `unsure` means it failed, but how many tests passed isn't known yet. */
function judge(b: BuildStatus, mark: number): { state: 'ok' | 'bad' | 'unsure' | 'unknown'; text: string; counts: Counts | null } {
  if (b.run) return { state: meetsMark(b.run.counts, mark) ? 'ok' : 'bad', text: words(b.run.counts), counts: b.run.counts };
  if (!broke(b)) return { state: b.result === 'succeeded' ? 'ok' : 'unknown', text: results[b.result] ?? 'Result unknown', counts: null };
  // With no failed tests, something else broke the build, and no percentage excuses that.
  if (b.tests?.failed) return { state: meetsMark(b.tests, mark) ? 'ok' : 'bad', text: words(b.tests), counts: b.tests };
  return { state: !b.tests && b.report && mark < 100 ? 'unsure' : 'bad', text: results[b.result], counts: null };
}

export interface Standing { icon: CronStatus; bad: boolean; /** The build failed, but its results are needed to say whether that counts. */ unsure: boolean; text: string; detail: string; counts: Counts | null; runId: string | null }
/** One pipeline in a few words, going by its newest build. */
export function standing(p: PipelineStatus): Standing {
  const none = { bad: false, unsure: false, counts: null, runId: null };
  const [b] = p.builds;
  if (p.error) return { ...none, icon: 'late', text: 'Can’t read this link', detail: p.error };
  if (b) {
    const { state, text, counts } = judge(b, p.passMark);
    const more = state === 'unsure' ? '. Import it to see how many tests passed' : b.report === false && !counts ? '. No test report' : '';
    return { icon: ({ ok: 'ok', bad: 'failed', unsure: 'late', unknown: 'unknown' } as const)[state], bad: state === 'bad', unsure: state === 'unsure', text, detail: `${finished(b)}${more}`, counts, runId: b.run?.id ?? null };
  }
  // Azure DevOps can't be reached, so fall back on what was imported.
  if (p.lastRun) { const ok = meetsMark(p.lastRun.counts, p.passMark); return { ...none, icon: ok ? 'ok' : 'failed', bad: !ok, text: words(p.lastRun.counts), detail: `Last imported results, ${ago(p.lastRun.startedAt)}`, counts: p.lastRun.counts, runId: p.lastRun.id }; }
  if (p.problem) return { ...none, icon: 'late', text: 'Couldn’t check', detail: p.problem };
  if (!p.checked) return { ...none, icon: 'unknown', text: 'Checking…', detail: '' };
  return { ...none, icon: 'unknown', text: p.kind === 'pipeline' ? 'No finished builds' : 'No builds with test reports', detail: '' };
}
const finished = (b: BuildStatus) => `${b.number}${b.finishedAt ? `, ${ago(b.finishedAt)}` : ''}`;

export function buildMark(b: BuildStatus, mark: number): { outcome: Outcome; text: string } {
  const { state, text, counts } = judge(b, mark);
  return { outcome: state === 'ok' ? (counts?.flaky && !counts.failed ? 'flaky' : 'passed') : state === 'bad' ? 'failed' : 'skipped', text };
}

/** The newest build with results that could be brought in, if they aren't already. */
export function importable(p: PipelineStatus): BuildStatus | null {
  const b = p.builds.find(x => x.report);
  return b && !b.run ? b : null;
}

export function progressOf(downloads: Downloads, pipeline: string, build: number): string | null {
  const d = downloads.list.find(x => x.source === pipeline && x.build === build);
  if (!d || d.state === 'failed' || d.state === 'done') return null;
  const f = fractionOf(d);
  return d.state === 'waiting' ? 'Waiting' : d.state === 'reading' ? 'Reading…' : f === null ? 'Starting…' : `${Math.floor(f * 100)}%`;
}
