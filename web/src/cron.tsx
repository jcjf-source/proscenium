import { useEffect } from 'react';
import type { CronDashboard, CronJob, CronView, Tile } from '../../shared/types.ts';
import { strip, type Cell } from '../../shared/rates.ts';
import { plural, useApi, when } from './api.ts';
import { cronWords, StatusDot } from './CronPage.tsx';
import { Big } from './rates.tsx';

const cellWords: Record<Cell, string> = { ok: 'worked', failed: 'failed', mixed: 'some runs failed', unknown: 'ran, result unclear', none: 'no runs', missed: 'didn’t run' };
const rank = { failed: 0, late: 1, unknown: 2, running: 3, suspended: 4, ok: 5 };
const odd = (j: CronJob) => rank[j.status] < 3;
export const jobLink = (board: string, key: string) => `#/cron/${board}/${encodeURIComponent(key)}`;

/** The dashboard a tile shows, or why there isn't one. */
export function useBoard(tile: Pick<Tile, 'cron' | 'range'>) {
  const { data: setup, error: noSetup } = useApi<{ ready: boolean; dashboards: CronDashboard[] }>('/api/cron');
  const board = setup?.ready ? setup.dashboards.find(d => d.id === tile.cron) ?? setup.dashboards[0] ?? null : null;
  const { data, error, reload } = useApi<CronView>(board ? `/api/cron/${board.id}/view?range=${tile.range}` : null);
  useEffect(() => { const timer = setInterval(() => { if (!document.hidden) reload(); }, 60_000); return () => clearInterval(timer); }, [reload]);
  return { board, data, error: noSetup ?? error, needs: !setup ? null : !setup.ready ? 'datadog' as const : !board ? 'dashboard' as const : null };
}
const Needs = ({ what }: { what: 'datadog' | 'dashboard' }) => (what === 'datadog' ? <>Datadog isn’t set up yet. Add your site and keys in <a href="#/settings">Settings</a>.</> : <>Choose which jobs to follow on the <a href="#/cron">Cron jobs</a> page.</>);

export function Ticks({ job, from, to, small = false }: { job: CronJob; from: number; to: number; small?: boolean }) {
  const cells = strip(job);
  if (!cells) return <span className="faint">No history from monitors</span>;
  const slot = (to - from) / cells.length, n = (...kinds: Cell[]) => cells.filter(c => kinds.includes(c)).length;
  return <span className={`ticks ${small ? 'small' : ''}`} role="img" aria-label={`${n('failed', 'mixed')} of ${cells.length} periods had failures${n('missed') ? `, and it didn’t run in ${n('missed')}` : ''}`}>{cells.map((c, i) => <i key={i} className={c} title={`${when(from + i * slot)}: ${cellWords[c]}`}>{(c === 'failed' || c === 'mixed') && !small && <svg viewBox="0 0 10 10" width="11" height="11" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6" /></svg>}</i>)}</span>;
}
export const TickKey = ({ jobs }: { jobs: CronJob[] }) => <p className="tick-key">{(['ok', 'failed', 'missed', 'unknown', 'none'] as const).filter(c => c !== 'unknown' || jobs.some(j => strip(j)?.includes(c))).map(c => <span key={c}><span className="ticks"><i className={c} /></span>{{ ok: 'Worked', failed: 'Failed', missed: 'Didn’t run', unknown: 'Unclear', none: 'Not due' }[c]}</span>)}</p>;

/** How many jobs are healthy, and which aren't. */
export function Health({ tile, title }: { tile: Tile; title: string }) {
  const { board, data, error, needs } = useBoard(tile);
  // Suspended jobs aren't meant to run, so they don't count either way.
  const jobs = (data?.jobs ?? []).filter(j => j.status !== 'suspended').sort((a, b) => rank[a.status] - rank[b.status]), wrong = jobs.filter(odd), off = (data?.jobs.length ?? 0) - jobs.length;
  return <div className="hero health">
    <h2>{title}</h2>
    {needs || error || !data || !jobs.length ? <p className="hero-say">{needs ? <Needs what={needs} /> : error ?? (data ? 'No jobs found.' : 'Asking Datadog…')}</p> : <>
      <Big unit={` of ${jobs.length}`}>{jobs.length - wrong.length}</Big>
      {jobs.length <= 30 && <div className={`pips ${jobs.length > 10 ? 'many' : ''}`} aria-hidden="true">{[...jobs.filter(j => !odd(j)), ...wrong].map(j => (odd(j) ? <Bad key={j.key} job={j} size={jobs.length > 10 ? 18 : 28} /> : <i key={j.key} />))}</div>}
      <ul className="hero-list">{wrong.slice(0, 2).map(j => <li key={j.key}><a href={jobLink(board!.id, j.key)}><Bad job={j} size={22} /><span><strong>{j.name}</strong>{j.reason || cronWords[j.status]}</span></a></li>)}</ul>
      {(wrong.length > 2 || !wrong.length || off > 0 || data.problems.length > 0) && <p>{wrong.length > 2 && <a href={`#/cron/${board!.id}`}>And {wrong.length - 2} more</a>}{!wrong.length && 'Everything ran as it should.'}{off > 0 && ` ${plural(off, 'job')} suspended.`}{data.problems.length > 0 && ' Some jobs couldn’t be checked.'}</p>}
    </>}
  </div>;
}
/** Failed is a red square with a cross. Anything else to look at is a triangle, so it never depends on colour. */
function Bad({ job, size }: { job: CronJob; size: number }) {
  return job.status === 'failed' ? <svg className="job-failed" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><rect x="0.5" y="0.5" width="15" height="15" rx="3.5" /><path d="M5 5l6 6M11 5l-6 6" /></svg>
    : <svg className="job-odd" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8L15 14.2H1zM8 6.4v3.6M8 12v.2" /></svg>;
}

/** Every job's recent runs, with anything wrong given more room. */
export function Strips({ tile, title, editing }: { tile: Tile; title: string; editing: boolean }) {
  const { board, data, error, needs } = useBoard(tile);
  const jobs = [...(data?.jobs ?? [])].sort((a, b) => rank[a.status] - rank[b.status]), wrong = jobs.filter(odd), fine = tile.problems ? [] : jobs.filter(j => !odd(j)), shown = fine.slice(0, 12);
  return <>
    <header className="tile-top">{!editing && <h2><a href={board ? `#/cron/${board.id}` : '#/cron'}>{title}</a></h2>}{jobs.some(j => j.history) && <TickKey jobs={jobs} />}</header>
    {needs || error || !data ? <p className="faint">{needs ? <Needs what={needs} /> : error ?? 'Asking Datadog…'}</p> : <>
      {data.problems.map(p => <p key={p} className="note">{p}</p>)}
      {!jobs.length && <p className="faint">No jobs found.</p>}
      {wrong.length > 0 && <ul className="job-rows">{wrong.slice(0, 8).map(j => <li key={j.key}><a href={jobLink(board!.id, j.key)}><span className="job-name"><Bad job={j} size={22} /><span><strong>{j.name}</strong><span>{j.reason || cronWords[j.status]}</span></span></span><Ticks job={j} from={data.from} to={data.to} /></a></li>)}</ul>}
      {wrong.length > 8 && <p className="faint">And {plural(wrong.length - 8, 'more job')} to check. <a href={`#/cron/${board!.id}`}>See all of them</a></p>}
      {!wrong.length && jobs.length > 0 && <p className="all-good"><StatusDot status="ok" />{jobs.length === 1 ? 'The job is healthy.' : `All ${jobs.length} jobs are healthy.`}</p>}
      {shown.length > 0 && <ul className="job-cards">{shown.map(j => <li key={j.key}><a href={jobLink(board!.id, j.key)}><strong>{j.name}</strong>{j.status !== 'ok' && <small>{cronWords[j.status]}</small>}<Ticks small job={j} from={data.from} to={data.to} /></a></li>)}</ul>}
      {(fine.length > shown.length || (tile.problems && jobs.length > wrong.length)) && <p className="faint">{plural(tile.problems ? jobs.length - wrong.length : fine.length - shown.length, 'other job')} fine. <a href={`#/cron/${board!.id}`}>See all of them</a></p>}
    </>}
  </>;
}
