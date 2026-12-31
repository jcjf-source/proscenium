import { useEffect, useState } from 'react';
import type { Hunt, HuntRange, RunDetail, ServiceTrouble, TagChoice, Tile, TroubleDetail } from '../../shared/types.ts';
import { ago, api, plural, useApi, when } from './api.ts';
import { Problem } from './bits.tsx';
import { StatusDot } from './CronPage.tsx';
import { TagPickers, tagText } from './TagPicker.tsx';

interface Setup { ready: boolean; choice: TagChoice }
const ranges: Record<HuntRange, string> = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days' };
const many = (n: number) => n.toLocaleString('en');
export const isWorse = (s: ServiceTrouble) => s.change === 'new' || s.change === 'up' || s.monitors.some(m => m.alert);

function found(s: ServiceTrouble) {
  const said = [s.logs ? `${many(s.logs)} ${s.logs === 1 ? 'error' : 'errors'} in logs` : '', s.traces ? `${many(s.traces)} failed ${s.traces === 1 ? 'operation' : 'operations'} in traces` : ''].filter(Boolean);
  return said.join(', ') || 'No errors in logs or traces';
}
function versus(s: ServiceTrouble) {
  const before = (s.logsBefore ?? 0) + (s.tracesBefore ?? 0);
  return s.change === 'new' ? 'None in the time before' : s.change === 'up' ? `Up from ${many(before)}` : s.change === 'down' ? `Down from ${many(before)}` : s.change === 'same' ? 'About the same as before' : '';
}
const dot = (s: ServiceTrouble) => (s.monitors.some(m => m.alert) || s.change === 'new' || s.change === 'up' ? 'failed' : s.monitors.length ? 'late' : 'unknown');

function Bars({ service, from, to }: { service: ServiceTrouble; from: number; to: number }) {
  const most = Math.max(...service.cells), slot = (to - from) / service.cells.length;
  if (!most) return null;
  const peak = service.cells.indexOf(most);
  return <span className="error-bars" role="img" aria-label={`Most errors around ${when(from + peak * slot)}: ${many(most)}`}>{service.cells.map((n, i) => <i key={i} className={n ? 'some' : ''} style={{ height: n ? `${12 + (n / most) * 88}%` : undefined }} title={`${when(from + i * slot)}: ${many(n)} ${n === 1 ? 'error' : 'errors'}`} />)}</span>;
}

function Detail({ service, query }: { service: ServiceTrouble; query: string }) {
  const { data, error, reload } = useApi<TroubleDetail>(`/api/hunt/service?${query}&${new URLSearchParams({ name: service.name })}`);
  const read = data && [data.read.logs && `${many(data.read.logs)} log ${data.read.logs === 1 ? 'entry' : 'entries'}`, data.read.traces && plural(data.read.traces, 'failed operation')].filter(Boolean).join(' and ');
  return <div className="trouble">
    {service.monitors.length > 0 && <section><h3>Monitors alerting now</h3><ul className="lines">{service.monitors.map(m => <li key={m.id}><StatusDot status={m.alert ? 'failed' : 'late'} /><div><a href={m.url} target="_blank" rel="noreferrer">{m.name}</a><small>{m.alert ? 'Alerting' : 'Warning'}</small></div></li>)}</ul></section>}
    {error ? <Problem message={error} retry={reload} /> : !data ? <p className="faint" role="status">Reading its newest errors…</p> : <>
      {data.problems.map(p => <p key={p} className="note">{p}</p>)}
      {data.messages.length > 0 && <section><h3>What they say</h3>
        <table><thead><tr><th scope="col">Error</th><th scope="col" className="num">Times</th><th scope="col">Last seen</th></tr></thead><tbody>{data.messages.map(m => <tr key={m.from + m.text}><td><code>{m.text}</code></td><td className="num">{many(m.count)}</td><td>{ago(m.last)}</td></tr>)}</tbody></table>
        <p className="faint">Counted from the newest {read}. Similar messages are grouped.</p></section>}
      {data.operations.length > 0 && <section><h3>Where they happened</h3><table><thead><tr><th scope="col">Operation</th><th scope="col" className="num">Failed</th></tr></thead><tbody>{data.operations.map(o => <tr key={o.name}><td><code>{o.name}</code></td><td className="num">{many(o.count)}</td></tr>)}</tbody></table></section>}
      {!data.messages.length && !data.operations.length && !data.problems.length && <p className="faint">Its errors have no message to show.</p>}
      <div className="row"><a className="button quiet" href={data.logsUrl} target="_blank" rel="noreferrer">Logs in Datadog</a><a className="button quiet" href={data.tracesUrl} target="_blank" rel="noreferrer">Traces in Datadog</a></div>
    </>}
  </div>;
}

function Rows({ list, hunt, query, title }: { list: ServiceTrouble[]; hunt: Hunt; query: string; title: string }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!list.length) return null;
  return <section className="services"><h2>{title}</h2><ul>{list.map((s, i) => <li key={s.name}>
    <button aria-expanded={open === s.name} aria-controls={`service-${title}-${i}`} onClick={() => setOpen(open === s.name ? null : s.name)}>
      <StatusDot status={dot(s)} />
      <span className="who"><strong>{s.name}</strong><span>{found(s)}</span></span>
      <span className="how">{s.monitors.length > 0 && <b>{plural(s.monitors.length, 'monitor')} {s.monitors.some(m => m.alert) ? 'alerting' : 'warning'}</b>}<span>{versus(s)}</span></span>
      <Bars service={s} from={hunt.from} to={hunt.to} />
      <svg className="chevron" width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" /></svg>
    </button>
    {open === s.name && <div id={`service-${title}-${i}`}><Detail service={s} query={query} /></div>}
  </li>)}</ul></section>;
}

function Look({ choice, run }: { choice: TagChoice; run?: string }) {
  const [range, setRange] = useState<HuntRange>('24h');
  const [shown, setShown] = useState(choice), [saved, setSaved] = useState(choice), [problem, setProblem] = useState<string | null>(null);
  // Wait until they've finished ticking, as each look is several questions to Datadog.
  useEffect(() => {
    if (shown === saved) return;
    const timer = setTimeout(() => { void api<Setup>('/api/hunt', { method: 'PUT', body: JSON.stringify(shown) }).then(() => { setSaved(shown); setProblem(null); }, (e: Error) => setProblem(e.message)); }, 700);
    return () => clearTimeout(timer);
  }, [shown, saved]);
  const query = `${run ? `run=${run}` : `range=${range}`}&for=${encodeURIComponent(JSON.stringify([saved.env, saved.services]))}`;
  const { data, error, reload } = useApi<Hunt>(`/api/hunt/look?${query}`);
  const { data: about } = useApi<RunDetail>(run ? `/api/runs/${run}` : null);
  useEffect(() => { if (run) return; const timer = setInterval(() => { if (!document.hidden) reload(); }, 120_000); return () => clearInterval(timer); }, [reload, run]);
  const worse = data?.services.filter(isWorse) ?? [], rest = data?.services.filter(s => !isWorse(s)) ?? [];
  const title = !data ? 'Services' : worse.length ? `${plural(worse.length, 'service')} ${worse.length === 1 ? 'needs' : 'need'} a look` : rest.length ? 'Nothing getting worse' : 'No failures found';
  return <>
    {run && <nav className="crumbs" aria-label="Breadcrumb"><a href={`#/runs/${run}`}>{about?.run.name ?? 'Run'}</a></nav>}
    <header className="cron-head">
      <div><h1>{title}</h1><p>{run ? data ? `What Datadog recorded while this run was going, ${when(data.from)} to ${new Date(data.to).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}. A failure at the same time isn’t always the cause.` : 'Asking Datadog…' : data ? `Compared with the ${ranges[range]} before. Checked ${new Date(data.to).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.` : !error && 'Asking Datadog…'}</p></div>
      {!run && <div><div className="switch" role="group" aria-label="Period">{(Object.keys(ranges) as HuntRange[]).map(r => <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{ranges[r]}</button>)}</div></div>}
    </header>
    <TagPickers value={shown} onChange={setShown} />
    {problem && <p className="error" role="alert">{problem}</p>}
    {error && <Problem message={error} retry={reload} />}
    {data?.problems.map(p => <p key={p} className="note">{p}</p>)}
    {data && <>
      <Rows title={run ? 'More failures than just before the run' : 'New, rising or alerting'} list={worse} hunt={data} query={query} />
      <Rows title="Failing, but no more than before" list={rest} hunt={data} query={query} />
      {data.quiet.length > 0 && <section className="quiet-services"><h2>{data.problems.length ? 'Nothing found in what could be checked' : 'No failures found'}</h2><p>{data.quiet.join(', ')}</p></section>}
      {data.unseen.length > 0 && <section className="quiet-services"><h2>Not heard from</h2><p>{data.unseen.join(', ')}</p><p className="faint">Datadog has had no logs or traces from {data.unseen.length === 1 ? 'this service' : 'these services'} in the last day, so there’s no telling.</p></section>}
      {!data.services.length && !data.quiet.length && !data.unseen.length && !data.problems.length && <p className="faint">No service{saved.env && ` in ${saved.env}`} logged an error or kept a failed trace in this time, and no monitors for one are alerting.</p>}
    </>}
  </>;
}

/** Looks through logs, traces and monitors for services that are going wrong. */
export function ServicesPage({ run }: { run?: string }) {
  const { data, error, reload } = useApi<Setup>('/api/hunt');
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  return <main className="page">{data.ready ? <Look key={run} choice={data.choice} run={run} />
    : <><header className="page-head"><h1>Services</h1><p>Finds services with errors in their logs, failed traces or alerting monitors, and shows which are getting worse.</p></header><p className="note">Datadog isn’t set up yet. Add your site and keys in <a href="#/settings">Settings</a>.</p></>}</main>;
}

/** The dashboard's version: the services most in need of a look. */
export function ServicesTile({ tile }: { tile: Tile }) {
  const { data: setup, error: noSetup } = useApi<Setup>('/api/hunt');
  const { data, error, reload } = useApi<Hunt>(setup?.ready ? `/api/hunt/look?range=${tile.range}` : null);
  useEffect(() => { const timer = setInterval(() => { if (!document.hidden) reload(); }, 120_000); return () => clearInterval(timer); }, [reload]);
  if (setup && !setup.ready) return <p className="faint">Datadog isn’t set up yet. Add your site and keys in <a href="#/settings">Settings</a>.</p>;
  if (!data) return <p className="faint">{error ?? noSetup ?? 'Asking Datadog…'}</p>;
  const worse = data.services.filter(isWorse), others = data.services.length - worse.length;
  return <>
    {data.problems.map(p => <p key={p} className="note">{p}</p>)}
    {worse.length ? <ul className="lines">{worse.slice(0, 6).map(s => <li key={s.name}><StatusDot status={dot(s)} /><div><a href="#/services">{s.name}</a><small>{[s.monitors.length && `${plural(s.monitors.length, 'monitor')} ${s.monitors.some(m => m.alert) ? 'alerting' : 'warning'}`, found(s), versus(s)].filter(Boolean).join('. ')}</small></div></li>)}</ul>
      : !data.problems.length && <p className="all-good"><StatusDot status="ok" />{others ? 'Nothing getting worse.' : 'No failures found.'}</p>}
    <p className="faint">{worse.length > 6 && `And ${worse.length - 6} more. `}{others > 0 && `${plural(others, 'other service')} with errors, but no more than before. `}<a href="#/services">See all services</a>{tagText(setup!.choice) && `, showing ${tagText(setup!.choice)}`}</p>
  </>;
}
