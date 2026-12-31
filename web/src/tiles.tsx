import { useEffect, type ReactNode } from 'react';
import type { AreaTotal, CronDashboard, CronView, FailingView, FlakyView, PipelineStatus, Rulebook, RunSummary, Tile, TileType } from '../../shared/types.ts';
import { ago, plural, useApi, when } from './api.ts';
import { CountsBar, Headline, Mark } from './bits.tsx';
import { cronWords, StatusDot } from './CronPage.tsx';
import { Health, Strips } from './cron.tsx';
import type { Downloads } from './Downloads.tsx';
import { HistoryChart } from './History.tsx';
import { PipelineRows } from './PipelineRows.tsx';
import { standing } from './pipelines.ts';
import { Overall, Rates, type Series } from './rates.tsx';
import { ServicesTile } from './ServicesPage.tsx';
import { tagText } from './TagPicker.tsx';
import { today } from './RuleBits.tsx';

export const kinds: Record<TileType, { name: string; about: string; width: Tile['width'] }> = {
  overall: { name: 'Pipeline pass rate', about: 'Every pipeline as one percentage, day by day', width: 4 },
  health: { name: 'Cron jobs healthy', about: 'How many scheduled jobs are fine, and which aren’t', width: 2 },
  rates: { name: 'Pass rates', about: 'Each pipeline’s pass rate, as dials, trends, a grid or a table', width: 6 },
  pipelines: { name: 'Pipelines', about: 'Each pipeline’s latest result and recent builds', width: 6 },
  failing: { name: 'Failing tests', about: 'Errors in the latest results, and how long they’ve been there', width: 3 },
  trend: { name: 'Failures by run', about: 'Failed and flaky tests over time', width: 3 },
  flaky: { name: 'Flaky tests', about: 'Tests that keep needing a retry to pass', width: 3 },
  runs: { name: 'Latest runs', about: 'The newest results you’ve imported', width: 3 },
  cron: { name: 'Cron jobs', about: 'When each scheduled job ran, failed or was missed, from Datadog', width: 6 },
  services: { name: 'Service failures', about: 'Services with new or rising errors, or alerting monitors, from Datadog', width: 3 },
  areas: { name: 'Platform areas affected', about: 'ISAs, pensions, client money and others with failing tests', width: 3 },
  coming: { name: 'Rule changes coming up', about: 'Dates from the UK rulebook that tests may need to be ready for', width: 3 },
};
/** Tiles that can be limited to some pipelines. */
export const byPipeline: ReadonlySet<TileType> = new Set(['overall', 'rates', 'pipelines', 'failing', 'trend', 'flaky', 'runs', 'areas']);

interface Shared { tile: Tile; pipelines: PipelineStatus[]; downloads: Downloads; /** Changes when there may be something new to show. */ stamp: string; series: Series[]; title: string; editing: boolean }
/** These are big enough to stand on the page without a box, and show their own title. */
export const isPlain = (t: Tile) => t.type === 'overall' || t.type === 'health' || t.type === 'rates' || (t.type === 'cron' && t.width >= 4);

function useFresh<T>(path: string, stamp: string) {
  const result = useApi<T>(path);
  const { reload } = result;
  useEffect(() => { reload(); }, [stamp, reload]);
  return result;
}
const query = (tile: Pick<Tile, 'pipelines'>, more = '') => `?pipelines=${tile.pipelines.join()}${more}`;
const Quiet = ({ children }: { children: ReactNode }) => <p className="faint">{children}</p>;
const State = ({ error }: { error: string | null }) => (error ? <p className="error">{error}</p> : <p className="faint" role="status">Loading…</p>);

export function Failing({ tile, stamp }: { tile: Pick<Tile, 'pipelines'>; stamp: string }) {
  const { data, error } = useFresh<FailingView>(`/api/dashboard/failing${query(tile)}`, stamp);
  if (!data) return <State error={error} />;
  if (!data.runs.length) return <Quiet>Nothing to show until some results are imported.</Quiet>;
  const from = data.runs.length === 1 ? data.runs[0].name : `${data.runs.length} pipelines`;
  if (!data.items.length) return <p className="all-good"><StatusDot status="ok" />No failed tests in the latest results from {from}.</p>;
  const shown = data.items.slice(0, 6);
  return <>
    <ul className="lines">{shown.map(i => {
      const [first] = i.where;
      return <li key={i.fingerprint}><Mark outcome="failed" /><div><a href={i.tests === 1 ? `#/tests/${first.testId}` : `#/runs/${first.runId}/${i.fingerprint}`}><Headline text={i.headline} /></a>
        <small>{i.tests === 1 ? first.title : plural(i.tests, 'test')} · {i.where.length > 2 ? plural(i.where.length, 'pipeline') : i.where.map(w => w.name).join(', ')} · {i.isNew ? <b>New</b> : i.streak > 1 ? `${i.streak} runs in a row` : i.compared ? 'Seen before' : 'No earlier runs to compare'}</small></div></li>;
    })}</ul>
    {data.items.length > shown.length && <Quiet>And {data.items.length - shown.length} more.</Quiet>}
  </>;
}

const inScope = (tile: Tile, runs: RunSummary[]) => {
  const real = runs.some(r => !r.isSample) ? runs.filter(r => !r.isSample) : runs;
  return tile.pipelines.length ? real.filter(r => r.links.some(l => tile.pipelines.includes(l))) : real;
};

function Trend({ tile, stamp }: Shared) {
  const { data, error } = useFresh<RunSummary[]>('/api/runs', stamp);
  if (!data) return <State error={error} />;
  const runs = inScope(tile, data);
  return runs.length > 1 ? <HistoryChart bare runs={runs} /> : <Quiet>The chart starts once two runs are imported.</Quiet>;
}

function Runs({ tile, pipelines, stamp }: Shared) {
  const { data, error } = useFresh<RunSummary[]>('/api/runs', stamp);
  if (!data) return <State error={error} />;
  const runs = inScope(tile, data).slice(0, 6);
  if (!runs.length) return <Quiet>No results imported yet.</Quiet>;
  return <ul className="lines">{runs.map(r => {
    const from = pipelines.find(p => r.links.includes(p.id))?.name;
    return <li key={r.id}><Mark outcome={r.counts.failed ? 'failed' : r.counts.flaky ? 'flaky' : 'passed'} /><div><a href={`#/runs/${r.id}`}>{r.name}</a><small>{[from && !r.name.startsWith(from) && from, r.counts.failed && `${r.counts.failed} failed`, r.counts.flaky && `${r.counts.flaky} flaky`, ago(r.startedAt)].filter(Boolean).join(' · ')}</small></div><div className="side"><CountsBar counts={r.counts} /></div></li>;
  })}</ul>;
}

function Flaky({ tile, stamp }: Shared) {
  const { data, error } = useFresh<FlakyView>(`/api/dashboard/flaky${query(tile, `&days=${tile.days}`)}`, stamp);
  if (!data) return <State error={error} />;
  if (!data.runs) return <Quiet>No runs imported from the last {tile.days} days.</Quiet>;
  if (!data.tests.length) return <p className="all-good"><StatusDot status="ok" />No flaky tests in {plural(data.runs, 'run')} from the last {tile.days} days.</p>;
  return <>
    <ul className="lines">{data.tests.slice(0, 6).map(t => <li key={t.testId}><Mark outcome="flaky" /><div><a href={`#/tests/${t.testId}`}>{t.title}</a><small><code>{t.file}</code>{t.project && ` · ${t.project}`}</small></div><div className="side"><b>{t.flaky} of {t.runs}</b><small>runs</small></div></li>)}</ul>
    <Quiet>{data.tests.length > 6 && `And ${data.tests.length - 6} more. `}From the last {tile.days} days.</Quiet>
  </>;
}

function Cron({ tile }: Shared) {
  const { data: setup } = useApi<{ ready: boolean; dashboards: CronDashboard[] }>('/api/cron');
  if (!setup) return <State error={null} />;
  const board = setup.dashboards.find(d => d.id === tile.cron) ?? setup.dashboards[0];
  if (!setup.ready) return <Quiet>Datadog isn’t set up yet. Add your site and keys in <a href="#/settings">Settings</a>.</Quiet>;
  if (!board) return <Quiet>There are no cron dashboards yet. <a href="#/cron">Make one</a></Quiet>;
  return <CronBoard key={board.id} board={board} range={tile.range} />;
}
function CronBoard({ board, range }: { board: CronDashboard; range: Tile['range'] }) {
  const { data, error, reload } = useApi<CronView>(`/api/cron/${board.id}/view?range=${range}`);
  useEffect(() => { const timer = setInterval(() => { if (!document.hidden) reload(); }, 60_000); return () => clearInterval(timer); }, [reload]);
  if (!data) return <State error={error} />;
  const rank = { failed: 0, late: 1, unknown: 2, running: 3, suspended: 4, ok: 5 };
  const odd = data.jobs.filter(j => rank[j.status] < 3).sort((a, b) => rank[a.status] - rank[b.status]);
  const fine = data.jobs.length - odd.length;
  return <>
    {data.problems.map(p => <p key={p} className="note">{p}</p>)}
    {odd.length > 0 && <ul className="lines">{odd.slice(0, 6).map(j => <li key={j.key}><StatusDot status={j.status} /><div><a href={`#/cron/${board.id}`}>{j.name}</a><small>{cronWords[j.status]} · {j.reason}</small></div></li>)}</ul>}
    {data.jobs.length > 0 && !odd.length ? <p className="all-good"><StatusDot status="ok" />{data.jobs.length === 1 ? 'The job is healthy.' : `All ${data.jobs.length} jobs are healthy.`}</p>
      : <Quiet>{!data.jobs.length ? 'No jobs found.' : `${odd.length > 6 ? `And ${odd.length - 6} more. ` : ''}${plural(fine, 'other job')} fine.`} <a href={`#/cron/${board.id}`}>Open {board.name}</a>{tagText(board) && `, showing ${tagText(board)}`}</Quiet>}
  </>;
}

function Areas({ tile, stamp }: Shared) {
  const { data, error } = useFresh<AreaTotal[]>(`/api/dashboard/areas${query(tile)}`, stamp);
  if (!data) return <State error={error} />;
  if (!data.length) return <Quiet>No failures in the latest results match an investment platform area.</Quiet>;
  return <ul className="lines">{data.map(a => <li key={a.id}><Mark outcome={a.failed ? 'failed' : 'flaky'} /><div><a href={`#/runs/${a.where[0].runId}`}>{a.name}</a><small>{a.where.length > 2 ? plural(a.where.length, 'pipeline') : a.where.map(w => w.name).join(', ')} · <a href={`#/rules/${a.id}`}>Rules</a></small></div><div className="side"><b>{[a.failed && `${a.failed} failed`, a.flaky && `${a.flaky} flaky`].filter(Boolean).join(', ')}</b></div></li>)}</ul>;
}

function Coming() {
  const { data, error } = useApi<Rulebook>('/api/rules');
  if (!data) return <State error={error} />;
  const next = data.changes.filter(c => c.on >= today()).slice(0, 5);
  if (!next.length) return <Quiet>Nothing coming up that Proscenium knows of.</Quiet>;
  return <><ul className="lines plain">{next.map(c => <li key={c.on + c.text}><div><a href={`#/rules/${c.area}`}>{c.label}</a><small>{c.text}{c.planned && ' Planned, not yet law.'}</small></div></li>)}</ul><Quiet>Checked {when(Date.parse(data.checked)).split(',')[0]}.</Quiet></>;
}

const worry = (p: PipelineStatus) => { const s = standing(p); return s.bad ? 2 : s.unsure ? 1 : 0; };
const failingFirst = (list: PipelineStatus[]) => [...list].sort((a, b) => worry(b) - worry(a));

export function TileBody(props: Shared) {
  const { tile, pipelines, downloads } = props;
  const chosen = tile.pipelines.length ? pipelines.filter(p => tile.pipelines.includes(p.id)) : pipelines;
  if (byPipeline.has(tile.type) && tile.pipelines.length && !chosen.length) return <Quiet>The pipelines this showed have been removed. Edit the dashboard to choose others.</Quiet>;
  const mine = tile.pipelines.length ? props.series.filter(s => s.id && tile.pipelines.includes(s.id)) : props.series;
  switch (tile.type) {
    case 'overall': return <Overall series={mine} title={props.title} />;
    case 'health': return <Health tile={tile} title={props.title} />;
    case 'rates': return <Rates tile={tile} series={mine} title={props.title} editing={props.editing} />;
    case 'pipelines': return pipelines.length ? <PipelineRows pipelines={failingFirst(chosen)} downloads={downloads} /> : <Quiet>No pipelines yet. <a href="#/pipelines">Add your pipelines</a></Quiet>;
    case 'failing': return <Failing {...props} />;
    case 'trend': return <Trend {...props} />;
    case 'flaky': return <Flaky {...props} />;
    case 'runs': return <Runs {...props} />;
    case 'cron': return isPlain(tile) ? <Strips tile={tile} title={props.title} editing={props.editing} /> : <Cron {...props} />;
    case 'services': return <ServicesTile tile={tile} />;
    case 'areas': return <Areas {...props} />;
    case 'coming': return <Coming />;
  }
}
