import { useCallback, useEffect, useState } from 'react';
import type { BuildStatus, Counts, CronStatus, Outcome, PipelineOverview, PipelineStatus } from '../../shared/types.ts';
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

const words = (c: Counts) => [c.failed && `${c.failed.toLocaleString('en')} failed`, c.flaky && `${c.flaky.toLocaleString('en')} flaky`].filter(Boolean).join(', ') || `${plural(c.passed, 'test')} passed`;
const results: Record<string, string> = { succeeded: 'Succeeded', failed: 'Build failed', partiallySucceeded: 'Partly succeeded', canceled: 'Cancelled' };

export interface Standing { icon: CronStatus; bad: boolean; text: string; detail: string; counts: Counts | null; runId: string | null }
/** One pipeline in a few words, going by its newest build. */
export function standing(p: PipelineStatus): Standing {
  const none = { bad: false, counts: null, runId: null };
  const [b] = p.builds;
  if (p.error) return { ...none, icon: 'late', text: 'Can’t read this link', detail: p.error };
  if (b?.run) return { icon: b.run.counts.failed ? 'failed' : 'ok', bad: b.run.counts.failed > 0, text: words(b.run.counts), detail: finished(b), counts: b.run.counts, runId: b.run.id };
  if (b) {
    const bad = b.result === 'failed' || b.result === 'partiallySucceeded';
    return { ...none, icon: bad ? 'failed' : b.result === 'succeeded' ? 'ok' : 'unknown', bad, text: results[b.result] ?? 'Result unknown', detail: `${finished(b)}${b.report === false ? '. No test report' : ''}` };
  }
  // Azure DevOps can't be reached, so fall back on what was imported.
  if (p.lastRun) return { icon: p.lastRun.counts.failed ? 'failed' : 'ok', bad: p.lastRun.counts.failed > 0, text: words(p.lastRun.counts), detail: `Last imported results, ${ago(p.lastRun.startedAt)}`, counts: p.lastRun.counts, runId: p.lastRun.id };
  if (p.problem) return { ...none, icon: 'late', text: 'Couldn’t check', detail: p.problem };
  if (!p.checked) return { ...none, icon: 'unknown', text: 'Checking…', detail: '' };
  return { ...none, icon: 'unknown', text: p.kind === 'pipeline' ? 'No finished builds' : 'No builds with test reports', detail: '' };
}
const finished = (b: BuildStatus) => `${b.number}${b.finishedAt ? `, ${ago(b.finishedAt)}` : ''}`;

export function buildMark(b: BuildStatus): { outcome: Outcome; text: string } {
  if (b.run) return { outcome: b.run.counts.failed ? 'failed' : b.run.counts.flaky ? 'flaky' : 'passed', text: words(b.run.counts) };
  return { outcome: b.result === 'failed' || b.result === 'partiallySucceeded' ? 'failed' : b.result === 'succeeded' ? 'passed' : 'skipped', text: results[b.result] ?? 'Result unknown' };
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
