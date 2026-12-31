import { useState, type CSSProperties, type ReactNode } from 'react';
import type { PipelineOverview, PipelineStatus, RunSummary, Tile } from '../../shared/types.ts';
import { passRate, rateText } from '../../shared/pass.ts';
import { byDay, pointsOf, runPoints, type Point } from '../../shared/rates.ts';
import { ago, plural, useApi, when } from './api.ts';
import { Mark } from './bits.tsx';
import { Ridge, Ring, Spark } from './charts.tsx';

export interface Series { id: string | null; name: string; mark: number; points: Point[]; now: Point | null; rate: number | null; href: string }
const seriesOf = (id: string | null, name: string, mark: number, points: Point[], href: string): Series => { const now = points.at(-1) ?? null; return { id, name, mark, points, now, rate: now?.counts ? passRate(now.counts) : null, href }; };

/** What each pipeline's recent builds did. Before any pipelines are added, imported runs stand in for one. */
export function seriesFor(pipelines: PipelineStatus[], runs: RunSummary[], usual: number, most?: number): Series[] {
  if (pipelines.length) return pipelines.map(p => seriesOf(p.id, p.name, p.passMark, pointsOf(p, runs, most), `#/pipelines/${p.id}`));
  const real = runs.some(r => !r.isSample) ? runs.filter(r => !r.isSample) : runs;
  return real.length ? [seriesOf(null, 'Imported runs', usual, runPoints(real, usual, most), '#/runs')] : [];
}
const bad = (s: Series) => s.now?.state === 'bad';
/** The one mark they all share, if they do. */
const shared = (list: Series[]) => (list.every(s => s.mark === list[0]?.mark) ? list[0]?.mark ?? null : null);
const word = (s: Series) => {
  const c = s.now?.counts;
  if (!s.now) return 'No builds yet';
  if (!c) return s.now.state === 'unsure' ? 'Build failed. Not imported' : s.now.text;
  return c.failed ? `${c.failed.toLocaleString('en')} of ${(c.passed + c.failed + c.flaky).toLocaleString('en')} failed` : c.flaky ? `${c.flaky} flaky` : 'All passed';
};
const dayName = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
/** Large digits, sized so that they always fit the card with room to spare. */
export const Big = ({ children, unit }: { children: ReactNode; unit: string }) => <span className="big" style={{ '--wide': (`${children}`.replace('.', '').length * 0.72 + (`${children}`.includes('.') ? 0.32 : 0) + unit.length * 0.3 + (unit === '%' ? 0.2 : 0)).toFixed(2) } as CSSProperties}>{children}<small>{unit}</small></span>;

/** Every pipeline as one number, with where it's been heading. */
export function Overall({ series, title }: { series: Series[]; title: string }) {
  const days = byDay(series.map(s => s.points), Date.now()), today = days.at(-1)!, rate = today.counts && passRate(today.counts);
  const failing = series.filter(bad).length, mark = shared(series), known = days.filter(d => d.counts);
  if (!series.length) return <div className="hero rate"><h2>{title}</h2><p className="hero-say"><strong>Nothing to show yet</strong><a href="#/pipelines">Add your pipelines</a> to see how many tests pass.</p></div>;
  const line = failing ? `${plural(failing, 'pipeline')} ${failing === 1 ? 'is' : 'are'} ${mark !== null && mark < 100 && series.every(s => !bad(s) || s.rate !== null) ? `below your ${mark}% pass mark` : 'failing'}` : series.some(s => s.now) ? 'No pipelines are failing' : 'No finished builds yet';
  const c = today.counts, missing = series.length - today.from;
  return <div className="hero rate">
    <h2>{title}</h2>
    <div className="hero-top">
      {rate !== null ? <Big unit="%">{rateText(rate).slice(0, -1)}</Big> : <Big unit={` of ${series.length}`}>{series.filter(s => s.now?.state === 'ok').length}</Big>}
      <p className="hero-say"><strong>{rate === null ? 'pipelines are passing' : line}</strong>{c ? `${c.failed.toLocaleString('en')} of ${(c.passed + c.failed + c.flaky).toLocaleString('en')} tests failed` : 'Import some results to see how many tests pass.'}{c && missing > 0 && <span>Leaves out {plural(missing, 'pipeline')} without test results</span>}</p>
    </div>
    <Ridge name="Pass rate by day" mark={mark} spots={known.map(d => ({ rate: passRate(d.counts!)!, label: d === today ? 'Today' : dayName(d.at), detail: `${plural(d.counts!.failed, 'failed test')}, ${plural(d.from, 'pipeline')}` }))} />
  </div>;
}

/** One pipeline as a number. */
export function PipelineRate({ series: s, children }: { series: Series; children?: ReactNode }) {
  if (!s.points.some(p => p.counts)) return null;
  const known = s.points.filter(p => p.counts && passRate(p.counts) !== null), run = s.points.length - 1 - s.points.findLastIndex(p => p.state !== 'bad');
  return <section className="hero rate wide" aria-label="Pass rate">
    <div className="hero-top">
      {s.rate !== null ? <Big unit="%">{rateText(s.rate).slice(0, -1)}</Big> : <span className="big none">No results</span>}
      <p className="hero-say"><strong>{word(s)}</strong>{bad(s) ? `${s.mark < 100 && s.rate !== null ? `Below its ${s.mark}% pass mark` : 'Failing'}${run > 1 ? ` for ${run} builds` : ' in the latest build'}` : s.now?.state === 'ok' ? s.mark < 100 ? `Meets its ${s.mark}% pass mark` : 'Passing' : 'Its results are needed to say whether it passed'}</p>
      {children}
    </div>
    <Ridge name="Pass rate by build" mark={s.mark} spots={known.map(p => ({ rate: passRate(p.counts!)!, label: dayName(p.at), detail: `${p.label}. ${p.text}` }))} />
  </section>;
}

function Dials({ list }: { list: Series[] }) {
  const [all, setAll] = useState(false);
  const low = list.filter(s => bad(s) && s.rate !== null), mark = shared(list);
  const big = low.length ? low.slice(0, 6) : list.filter(s => s.rate !== null).slice(0, 3), rest = list.filter(s => !big.includes(s)).sort((a, b) => Number(bad(b)) - Number(bad(a))), shown = all ? rest : rest.slice(0, big.length > 3 ? 8 : 5);
  return <div className={`dials ${rest.length && big.length ? '' : 'alone'}`}>
    {big.length > 0 && <div>
      <h3>{!low.length ? 'Meeting the pass mark' : mark !== null && mark < 100 ? `Below your ${mark}% pass mark` : mark === 100 ? 'With failed tests' : 'Below the pass mark'}</h3>
      <ul className="dials-big">{big.map(s => <li key={s.id ?? ''}><a href={s.href}><span className="dial"><Ring counts={s.now!.counts} bad={bad(s)} /><b>{rateText(s.rate!).slice(0, -1)}<small>%</small></b></span><strong>{s.name}</strong><span>{word(s)}</span></a></li>)}</ul>
    </div>}
    {rest.length > 0 && <div>
      <h3>{big.length ? 'Everything else' : 'No test results yet'}</h3>
      <ul className="dials-small">{shown.map(s => <li key={s.id ?? ''}><a href={s.href}><Ring small counts={s.now?.counts ?? null} bad={bad(s)} /><span><strong>{s.name}</strong><span>{word(s)}</span></span><b className={bad(s) ? 'is-bad' : ''}>{s.rate !== null ? rateText(s.rate) : bad(s) ? 'Failed' : ''}</b></a></li>)}</ul>
      {rest.length > shown.length && <button className="link" onClick={() => setAll(true)}>Show {rest.length - shown.length} more</button>}
    </div>}
  </div>;
}

function Trends({ list }: { list: Series[] }) {
  const [all, setAll] = useState(false), shown = all ? list : list.slice(0, 8);
  const lowest = Math.min(...list.flatMap(s => [s.mark, ...s.points.flatMap(p => (p.counts ? [passRate(p.counts) ?? 100] : []))])), floor = Math.max(0, Math.min(99, Math.floor(lowest - (100 - lowest) * 0.2)));
  return <>
    <ul className="trends">{shown.map(s => <li key={s.id ?? ''}><a href={s.href}><span className="trend-head"><strong>{s.name}</strong><b className={bad(s) ? 'is-bad' : ''}>{s.rate !== null ? rateText(s.rate) : s.now?.state === 'bad' ? 'Failed' : ''}</b></span>{s.points.length ? <Spark name={s.name} points={s.points} mark={s.mark} floor={floor} /> : <span className="faint">{word(s)}</span>}</a></li>)}</ul>
    {list.length > shown.length && <button className="link" onClick={() => setAll(true)}>Show {list.length - shown.length} more</button>}
  </>;
}

function Grid({ list, builds }: { list: Series[]; builds: number }) {
  const most = Math.min(builds, Math.max(1, ...list.map(s => s.points.length)));
  const cell = (p: Point | undefined, i: number) => {
    if (!p) return <td key={i} />;
    const rate = p.counts && passRate(p.counts), kind = p.state === 'bad' ? (rate === null ? 'broke' : 'low') : rate !== null && rate < 100 ? 'some' : p.state === 'ok' ? 'good' : 'unsure';
    const text = rate !== null ? rateText(rate).slice(0, -1) : p.state === 'ok' ? 'OK' : p.state === 'bad' ? 'None' : '?', say = `${p.label}, ${when(p.at)}: ${p.text}`;
    return <td key={i}><a href={p.runId ? `#/runs/${p.runId}` : p.url ?? undefined} {...(p.runId ? {} : { target: '_blank', rel: 'noreferrer' })} className={kind} title={say} aria-label={say}>{text}</a></td>;
  };
  return <>
    <div className="rate-grid"><table><thead><tr><th scope="col">Pipeline</th>{Array.from({ length: most }, (_, i) => <th key={i} scope="col">{i === most - 1 ? 'Latest' : i === 0 ? 'Oldest' : <span className="sr">{most - 1 - i} before</span>}</th>)}</tr></thead>
      <tbody>{list.map(s => <tr key={s.id ?? ''}><th scope="row"><a href={s.href}>{s.name}</a></th>{Array.from({ length: most }, (_, i) => cell(s.points[s.points.length - most + i], i))}</tr>)}</tbody></table></div>
    <p className="faint">The percentage of tests that passed in each build. Solid red is below the pass mark. A red outline means some tests failed, but it still meets the mark.</p>
  </>;
}

function Table({ list }: { list: Series[] }) {
  return <table className="rate-table"><thead><tr><th scope="col">Pipeline</th><th scope="col" className="num">Pass rate</th><th scope="col" className="num">Failed</th><th scope="col" className="num">Tests</th><th scope="col">Latest build</th></tr></thead>
    <tbody>{list.map(s => { const c = s.now?.counts; return <tr key={s.id ?? ''}><th scope="row"><span><Mark outcome={bad(s) ? 'failed' : c?.flaky ? 'flaky' : s.now?.state === 'ok' ? 'passed' : 'skipped'} size={16} /><a href={s.href}>{s.name}</a></span></th><td className={`num ${bad(s) ? 'is-bad' : ''}`}>{s.rate !== null ? rateText(s.rate) : 'Not known'}</td><td className="num">{c ? c.failed.toLocaleString('en') : ''}</td><td className="num">{c ? (c.passed + c.failed + c.flaky).toLocaleString('en') : ''}</td><td>{s.now ? `${s.now.text === 'Build failed' ? 'Build failed, ' : ''}${ago(s.now.at)}` : 'No builds yet'}</td></tr>; })}</tbody></table>;
}

const views = { dials: 'Dials', trend: 'Trend', grid: 'Grid', table: 'Table' } as const;
type View = keyof typeof views;

/** Pass rates in whichever way was looked at last. */
export function Rates({ tile, series, title, editing }: { tile: Tile; series: Series[]; title: string; editing: boolean }) {
  const key = `rates-view:${tile.id}`;
  const [view, setView] = useState<View>(() => { const was = localStorage.getItem(key); return was && was in views ? was as View : 'dials'; });
  const list = (tile.below ? series.filter(s => bad(s)) : [...series]).sort((a, b) => (tile.order === 'name' ? a.name.localeCompare(b.name) : tile.order === 'newest' ? (b.now?.at ?? 0) - (a.now?.at ?? 0)
    // Without results, a failed build comes after the pass rates but before anything that's fine.
    : (a.rate ?? (bad(a) ? 100.1 : 100.2)) - (b.rate ?? (bad(b) ? 100.1 : 100.2)) || a.name.localeCompare(b.name)));
  return <>
    <header className="tile-top">{!editing && <h2>{title}</h2>}<div className="switch" role="group" aria-label="Show pass rates as">{(Object.keys(views) as View[]).map(v => <button key={v} aria-pressed={view === v} onClick={() => { localStorage.setItem(key, v); setView(v); }}>{views[v]}</button>)}</div></header>
    {!series.length ? <p className="faint">No pipelines yet. <a href="#/pipelines">Add your pipelines</a></p> : !list.length ? <p className="faint">Every pipeline meets its pass mark.</p>
      : view === 'dials' ? <Dials list={list} /> : view === 'trend' ? <Trends list={list} /> : view === 'grid' ? <Grid list={list} builds={tile.builds} /> : <Table list={list} />}
  </>;
}

/** The series a page needs, kept up to date as runs arrive. */
export function useSeries(data: PipelineOverview | null, chosen: PipelineStatus[], stamp: string, most?: number): Series[] | null {
  const { data: runs } = useApi<RunSummary[]>(`/api/runs?${stamp}`);
  return data && runs ? seriesFor(chosen, runs, data.passMark, most) : null;
}
