import { useEffect, useRef, useState } from 'react';
import type { CronCell, CronDashboard, CronJob, CronRange, CronSource, CronStatus, CronView } from '../../shared/types.ts';
import { ago, api, plural, useApi, when } from './api.ts';
import { Problem } from './bits.tsx';

const words: Record<CronStatus, string> = { ok: 'OK', failed: 'Failing', late: 'Check this', running: 'Running', suspended: 'Suspended', unknown: 'No data' };
const cellWords: Record<CronCell, string> = { ok: 'Succeeded', failed: 'Failed', mixed: 'Some failed', unknown: 'Ran, result unclear', none: 'No runs' };

function Icon({ status }: { status: CronStatus }) {
  return <svg width="20" height="20" viewBox="0 0 22 22" aria-hidden="true" className={`job-icon ${status}`}>
    {status === 'ok' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M7 11.500l2.800 2.800L15.200 8.500" /></>}
    {status === 'failed' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M7.800 7.800l6.400 6.400m0-6.400l-6.400 6.400" /></>}
    {status === 'late' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M11 6.500v5.500m0 3.200v.1" /></>}
    {status === 'running' && <><circle cx="11" cy="11" r="8" className="hollow" /><path d="M11 6.500V11l3 2" className="hollow" /></>}
    {status === 'suspended' && <><circle cx="11" cy="11" r="8" className="hollow" /><path d="M9 8v6m4-6v6" className="hollow" /></>}
    {status === 'unknown' && <circle cx="11" cy="11" r="8" className="hollow" />}
  </svg>;
}

function Strip({ job, from, to }: { job: CronJob; from: number; to: number }) {
  if (!job.history) return <span className="faint">No history from monitors</span>;
  const slot = (to - from) / job.history.length;
  const bad = job.history.filter(c => c === 'failed' || c === 'mixed').length;
  return <div className="strip" role="img" aria-label={bad ? `Failures in ${bad} of ${job.history.length} periods` : 'No failures seen'}>{job.history.map((c, i) => <i key={i} className={c} title={`${when(from + i * slot)}: ${cellWords[c]}`} />)}</div>;
}

const blank = { kubernetes: { type: 'kubernetes', filter: '' }, monitors: { type: 'monitors', query: '' }, logs: { type: 'logs', name: '', success: '', failure: '', everyMinutes: null } } satisfies Record<CronSource['type'], CronSource>;

function Editor({ dashboard, onClose, onSaved, onDeleted }: { dashboard: CronDashboard | null; onClose: () => void; onSaved: (d: CronDashboard) => void; onDeleted: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(dashboard?.name ?? '');
  const [sources, setSources] = useState<CronSource[]>(dashboard?.sources ?? [blank.kubernetes]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const change = (i: number, s: CronSource) => setSources(all => all.map((x, n) => (n === i ? s : x)));
  const act = async (work: () => Promise<void>) => { setBusy(true); setError(null); try { await work(); } catch (e) { setError((e as Error).message); setBusy(false); } };
  const save = () => act(async () => onSaved(await api<CronDashboard>(dashboard ? `/api/cron/${dashboard.id}` : '/api/cron', { method: dashboard ? 'PUT' : 'POST', body: JSON.stringify({ name, sources }) })));
  const remove = () => { if (confirm(`Delete the dashboard "${dashboard!.name}"? Nothing in Datadog changes.`)) void act(async () => { await api(`/api/cron/${dashboard!.id}`, { method: 'DELETE' }); onDeleted(); }); };

  return (
    <dialog ref={dialog} className="import wide" aria-labelledby="cron-title" onClose={onClose}>
      <form onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
        <h2 id="cron-title">{dashboard ? 'Edit dashboard' : 'New dashboard'}</h2>
        <label className="field">Name<input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Billing jobs" /></label>
        {sources.map((s, i) => (
          <div key={i} className="cron-source">
            <header><h3>{s.type === 'kubernetes' ? 'Kubernetes cron jobs' : s.type === 'monitors' ? 'Datadog monitors' : 'Job found in logs'}</h3><button type="button" className="link" onClick={() => setSources(all => all.filter((_, n) => n !== i))}>Remove</button></header>
            {s.type === 'kubernetes' && <label className="field">Tags <span>(leave empty for every cron job)</span><input value={s.filter} onChange={e => change(i, { ...s, filter: e.target.value })} placeholder="env:prod kube_namespace:billing" /></label>}
            {s.type === 'monitors' && <label className="field">Monitor search<input value={s.query} onChange={e => change(i, { ...s, query: e.target.value })} placeholder="tag:cron status:alert" /></label>}
            {s.type === 'logs' && <>
              <div className="pair"><label className="field">Job name<input value={s.name} onChange={e => change(i, { ...s, name: e.target.value })} placeholder="Nightly export" /></label>
                <label className="field">Runs every <span>(minutes, optional)</span><input type="number" min="1" value={s.everyMinutes ?? ''} onChange={e => change(i, { ...s, everyMinutes: e.target.value ? Number(e.target.value) : null })} placeholder="1440" /></label></div>
              <label className="field">Log search for a successful run<input value={s.success} onChange={e => change(i, { ...s, success: e.target.value })} placeholder='service:exporter "export finished"' /></label>
              <label className="field">Log search for a failed run <span>(optional)</span><input value={s.failure} onChange={e => change(i, { ...s, failure: e.target.value })} placeholder="service:exporter status:error" /></label>
            </>}
          </div>
        ))}
        <div className="adders"><span className="faint">Add</span>{(['kubernetes', 'monitors', 'logs'] as const).map(t => <button key={t} type="button" className="button quiet" onClick={() => setSources(all => [...all, blank[t]])}>{t === 'kubernetes' ? 'Kubernetes cron jobs' : t === 'monitors' ? 'Monitors' : 'A job from logs'}</button>)}</div>
        {error && <p className="error" role="alert">{error}</p>}
        <footer>{dashboard && <button type="button" className="link danger" style={{ marginRight: 'auto' }} onClick={remove}>Delete dashboard</button>}<button type="button" className="button quiet" onClick={() => dialog.current?.close()}>Cancel</button><button className="button" disabled={busy}>Save</button></footer>
      </form>
    </dialog>
  );
}

function Board({ dashboard, onEdit }: { dashboard: CronDashboard; onEdit: () => void }) {
  const [range, setRange] = useState<CronRange>('24h');
  const { data, error, reload } = useApi<CronView>(`/api/cron/${dashboard.id}/view?range=${range}`);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) reload(); }, 60_000);
    return () => clearInterval(timer);
  }, [reload]);
  const jobs = data?.jobs ?? [];
  const bad = jobs.filter(j => j.status === 'failed').length;
  const odd = jobs.filter(j => j.status === 'late' || j.status === 'unknown').length;
  const title = !data ? dashboard.name : bad ? `${bad} of ${plural(jobs.length, 'job')} failing` : odd ? `${plural(odd, 'job')} to check` : jobs.length ? 'All jobs healthy' : 'No jobs found';
  return (
    <>
      <header className="cron-head">
        <div><h1>{title}</h1><p>{data ? <>{bad > 0 && odd > 0 && `${odd} more to check. `}Updated {new Date(data.to).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}, and every minute while this is open.</> : !error && 'Asking Datadog…'}</p></div>
        <div><div className="switch" role="group" aria-label="Period">{(['24h', '7d'] as const).map(r => <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{r === '24h' ? '24 hours' : '7 days'}</button>)}</div><button className="button quiet" onClick={onEdit}>Edit</button></div>
      </header>
      {error && <Problem message={error} retry={reload} />}
      {data?.problems.map(p => <p key={p} className="note">{p}</p>)}
      {data && jobs.length > 0 && <table className="jobs">
        <thead><tr><th>Job</th><th>Status</th><th>Last success</th><th className="strip-cell"><span className="strip-axis"><span>{range === '24h' ? '24 hours ago' : '7 days ago'}</span><span>Now</span></span></th></tr></thead>
        <tbody>{jobs.map(j => <tr key={j.key}>
          <td><b>{j.url ? <a href={j.url} target="_blank" rel="noreferrer">{j.name}</a> : j.name}</b><small>{j.group}</small></td>
          <td><div className="job-status"><Icon status={j.status} /><div>{words[j.status]}<small>{j.reason}</small></div></div></td>
          <td title={j.lastSuccess ? when(j.lastSuccess) : undefined}>{j.lastSuccess ? ago(j.lastSuccess) : <span className="faint">Unknown</span>}</td>
          <td className="strip-cell"><Strip job={j} from={data.from} to={data.to} /></td>
        </tr>)}</tbody>
      </table>}
    </>
  );
}

export function CronPage({ id }: { id?: string }) {
  const { data, error, reload } = useApi<{ ready: boolean; dashboards: CronDashboard[] }>('/api/cron');
  const [editing, setEditing] = useState<CronDashboard | 'new' | null>(null);
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const current = data.dashboards.find(d => d.id === id) ?? data.dashboards[0];
  return (
    <main className="page">
      {data.dashboards.length > 0 && <nav className="cron-bar" aria-label="Cron dashboards">{data.dashboards.map(d => <a key={d.id} href={`#/cron/${d.id}`} aria-current={d.id === current?.id ? 'page' : undefined}>{d.name}</a>)}<button className="button quiet push" onClick={() => setEditing('new')}>New dashboard</button></nav>}
      {!data.ready && <p className="note">Datadog isn’t set up yet. Add DD_SITE, DD_API_KEY and DD_APP_KEY to .env, then restart Proscenium.</p>}
      {current ? data.ready && <Board key={`${current.id}${JSON.stringify(current.sources)}`} dashboard={current} onEdit={() => setEditing(current)} /> : <div className="blank">
        <header className="page-head" style={{ margin: 0 }}><h1>Cron jobs</h1><p>See which scheduled jobs are failing, late or have stopped running, using data already in Datadog. Nothing in Datadog is changed.</p></header>
        <button className="button large" onClick={() => setEditing('new')}>Create a dashboard</button>
      </div>}
      {current && !data.ready && <button className="button quiet" onClick={() => setEditing(current)}>Edit {current.name}</button>}
      {editing && <Editor key={editing === 'new' ? 'new' : editing.id} dashboard={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
        onSaved={d => { setEditing(null); reload(); location.hash = `#/cron/${d.id}`; }} onDeleted={() => { setEditing(null); reload(); location.hash = '#/cron'; }} />}
    </main>
  );
}
