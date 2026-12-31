import { useEffect, useState } from 'react';
import type { CronCell, CronDashboard, CronJob, CronRange, CronStatus, CronView, TagChoice } from '../../shared/types.ts';
import { ago, api, plural, useApi, when } from './api.ts';
import { Problem } from './bits.tsx';
import { CronEditor } from './CronEditor.tsx';
import { TagPickers } from './TagPicker.tsx';

export const cronWords: Record<CronStatus, string> = { ok: 'OK', failed: 'Failing', late: 'Check this', running: 'Running', suspended: 'Suspended', unknown: 'No data' };
const cellWords: Record<CronCell, string> = { ok: 'Succeeded', failed: 'Failed', mixed: 'Some failed', unknown: 'Ran, result unclear', none: 'No runs' };

export function StatusDot({ status }: { status: CronStatus }) {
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

function Board({ dashboard, onEdit, onTags }: { dashboard: CronDashboard; onEdit: () => void; onTags: (t: TagChoice) => void }) {
  const [range, setRange] = useState<CronRange>('24h');
  const { data, error, reload } = useApi<CronView>(`/api/cron/${dashboard.id}/view?range=${range}&${new URLSearchParams([['env', dashboard.env ?? ''], ...dashboard.services.map(s => ['service', s])])}`);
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
      <TagPickers value={dashboard} onChange={onTags} />
      {error && <Problem message={error} retry={reload} />}
      {data?.problems.map(p => <p key={p} className="note">{p}</p>)}
      {data && jobs.length > 0 && <table className="jobs">
        <thead><tr><th>Job</th><th>Status</th><th>Last success</th><th className="strip-cell"><span className="strip-axis"><span>{range === '24h' ? '24 hours ago' : '7 days ago'}</span><span>Now</span></span></th></tr></thead>
        <tbody>{jobs.map(j => <tr key={j.key}>
          <td><b>{j.url ? <a href={j.url} target="_blank" rel="noreferrer">{j.name}</a> : j.name}</b><small>{j.group}</small></td>
          <td><div className="job-status"><StatusDot status={j.status} /><div>{cronWords[j.status]}<small>{j.reason}</small></div></div></td>
          <td title={j.lastSuccess ? when(j.lastSuccess) : undefined}>{j.lastSuccess ? ago(j.lastSuccess) : <span className="faint">Unknown</span>}</td>
          <td className="strip-cell"><Strip job={j} from={data.from} to={data.to} /></td>
        </tr>)}</tbody>
      </table>}
      {jobs.some(j => j.history) && <p className="strip-key"><span>Each bar covers {range === '24h' ? '30 minutes' : '3½ hours'}:</span>{(['ok', 'failed', 'mixed', 'unknown', 'none'] as const).map(c => <span key={c}><span className="strip"><i className={c} /></span>{cellWords[c]}</span>)}</p>}
    </>
  );
}

export function CronPage({ id }: { id?: string }) {
  const { data, error, reload } = useApi<{ ready: boolean; dashboards: CronDashboard[]; usual: TagChoice }>('/api/cron');
  const [editing, setEditing] = useState<CronDashboard | 'new' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Record<string, TagChoice>>({});
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const showAll = async () => {
    setProblem(null);
    try { const d = await api<CronDashboard>('/api/cron', { method: 'POST', body: JSON.stringify({ name: 'All cron jobs', sources: [{ type: 'kubernetes', filter: '' }] }) }); reload(); location.hash = `#/cron/${d.id}`; } catch (e) { setProblem((e as Error).message); }
  };
  // Used straight away, and kept with the dashboard for next time.
  const choose = async (d: CronDashboard, tags: TagChoice) => {
    setProblem(null); setChosen(c => ({ ...c, [d.id]: tags }));
    try { await api(`/api/cron/${d.id}`, { method: 'PUT', body: JSON.stringify({ ...d, ...tags }) }); } catch (e) { setProblem((e as Error).message); }
  };
  const found = data.dashboards.find(d => d.id === id) ?? data.dashboards[0];
  const current = found && { ...found, ...chosen[found.id] };
  return (
    <main className="page">
      {data.dashboards.length > 0 && <nav className="cron-bar" aria-label="Cron dashboards">{data.dashboards.map(d => <a key={d.id} href={`#/cron/${d.id}`} aria-current={d.id === current?.id ? 'page' : undefined}>{d.name}</a>)}<button className="button quiet push" onClick={() => setEditing('new')}>New dashboard</button></nav>}
      {!data.ready && <p className="note">Datadog isn’t set up yet. Add your site and keys in <a href="#/settings">Settings</a>.</p>}
      {current && problem && <p className="error" role="alert">{problem}</p>}
      {current ? data.ready && <Board key={`${current.id}${JSON.stringify(current.sources)}`} dashboard={current} onEdit={() => setEditing(current)} onTags={t => void choose(current, t)} /> : <div className="blank">
        <header className="page-head" style={{ margin: 0 }}><h1>Cron jobs</h1><p>See which scheduled jobs are failing, late or have stopped running, using data already in Datadog. Nothing in Datadog is changed.</p></header>
        <div className="actions"><button className="button large" onClick={() => void showAll()}>Show all my cron jobs</button><button className="button quiet large" onClick={() => setEditing('new')}>Choose what to show</button></div>
        {problem && <p className="error" role="alert">{problem}</p>}
      </div>}
      {current && !data.ready && <button className="button quiet" onClick={() => setEditing(current)}>Edit {current.name}</button>}
      {editing && <CronEditor key={editing === 'new' ? 'new' : editing.id} dashboard={editing === 'new' ? null : editing} usual={data.usual} ready={data.ready} onClose={() => setEditing(null)}
        onSaved={d => { setEditing(null); setChosen(({ [d.id]: _, ...rest }) => rest); reload(); location.hash = `#/cron/${d.id}`; }} onDeleted={() => { setEditing(null); reload(); location.hash = '#/cron'; }} />}
    </main>
  );
}
