import { Fragment, useEffect, useRef, useState } from 'react';
import type { PipelineBuild, PipelineSource, PipelineStatus, RunSummary } from '../../shared/types.ts';
import { AddPipelines, AddPipelinesDialog } from './AddPipelines.tsx';
import { ago, api, plural, size, useApi } from './api.ts';
import { Problem } from './bits.tsx';
import { StatusDot } from './CronPage.tsx';
import { DownloadProgress, type Downloads } from './Downloads.tsx';
import { HistoryChart } from './History.tsx';
import { ImportLatest, PipelineRows } from './PipelineRows.tsx';
import { PassMark } from './PassMark.tsx';
import { standing, type Pipelines } from './pipelines.ts';
import { PipelineRate, seriesFor } from './rates.tsx';
import { Failing } from './tiles.tsx';

function Source({ source, downloads, runs, newCount, onNews }: { source: PipelineSource; downloads: Downloads; runs: Record<string, string>; newCount: number | null; onNews: () => void }) {
  const { data, error, reload } = useApi<PipelineBuild[]>(`/api/pipelines/${source.id}/builds`);
  const [all, setAll] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const start = async (builds: PipelineBuild[]) => { setProblem(null); try { await downloads.start(source.id, builds.map(b => b.id)); } catch (e) { setProblem((e as Error).message); } };
  const drop = async (id: string) => { try { await downloads.remove(id); } catch (e) { setProblem((e as Error).message); } };
  const [marked, setMarked] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    if (!data?.length) return;
    // Keep the markers for as long as the page is open, though the server now counts these as seen.
    setMarked(m => new Set([...m, ...data.filter(b => b.isNew).map(b => b.id)]));
    const until = Math.max(...data.map(b => b.finishedAt ?? 0));
    void api(`/api/pipelines/${source.id}/seen`, { method: 'POST', body: JSON.stringify({ until }) }).then(onNews, () => { /* they stay marked as new */ });
  }, [data, source.id, onNews]);
  // List builds that turn up while the page is open.
  const before = useRef(newCount);
  useEffect(() => {
    if (before.current !== null && newCount !== null && newCount > before.current) reload();
    before.current = newCount;
  }, [newCount, reload]);
  const jobOf = (b: PipelineBuild) => downloads.list.find(d => d.source === source.id && d.build === b.id);
  const runOf = (b: PipelineBuild) => b.runId ?? runs[`${source.id}/${b.id}`];

  const useful = data?.filter(b => b.hasReport) ?? [];
  // With nothing promising by name, show everything so there's still something to try.
  const shown = all || !useful.length ? data ?? [] : useful;
  const hidden = (data?.length ?? 0) - shown.length;
  const waiting = useful.filter(b => !runOf(b) && !jobOf(b));
  const weigh = (builds: PipelineBuild[]) => { const sizes = builds.flatMap(b => b.artifacts.filter(a => a.wanted && !a.tooBig).map(a => a.size)); return sizes.length && sizes.every(n => n !== null) ? sizes.reduce((sum, n) => sum + n, 0) : null; };
  const weight = weigh(waiting);

  return (
    <section className="source">
      <header>
        <h2>Builds</h2>
        <div>{waiting.length > 0 && <button className="button" onClick={() => void start([...waiting].reverse())}>Import {waiting.length === 1 ? '1 build' : `all ${waiting.length} builds`}{weight !== null && <small>{size(weight)}</small>}</button>}{!source.error && <button className="button quiet" onClick={reload}>Refresh</button>}</div>
      </header>
      {problem && <p className="error" role="alert">{problem}</p>}
      {source.error ? <p className="error">{source.error}</p> : error ? <Problem message={error} retry={reload} /> : !data ? <p className="faint" role="status">Looking for builds…</p> : !data.length ? <p className="faint">No finished builds.</p> : <>
        <table className="builds">
          <thead><tr><th>Build</th><th>Branch</th><th>Reports</th><th>Finished</th><th><span hidden>Import</span></th></tr></thead>
          <tbody>{shown.map(b => {
            const job = jobOf(b);
            const run = runOf(b);
            const wanted = b.artifacts.filter(a => a.wanted);
            const bytes = weigh([b]);
            const big = wanted.filter(a => a.tooBig);
            const failed = !run && job?.state === 'failed';
            const queued = !run && job?.state === 'waiting';
            const going = !run && job && !failed && !queued && job.state !== 'done';
            return <Fragment key={b.id}><tr className={going || failed || (big.length > 0 && !run) ? 'open' : undefined}>
              <td><a href={b.url} target="_blank" rel="noreferrer">{b.pipeline}</a>{marked.has(b.id) && !run && <span className="badge">New</span>}<small>{b.number} · {b.result === 'partiallySucceeded' ? 'partly succeeded' : b.result}</small></td>
              <td>{b.branch ? <code>{b.branch}</code> : <span className="faint">Unknown</span>}</td>
              <td title={wanted.map(a => a.name).join(', ')}>{wanted.length ? <>{wanted.length === 1 ? wanted[0].name : plural(wanted.length, 'artifact')}{bytes !== null && <small>{size(bytes)}</small>}</> : <span className="faint">{b.artifacts.length ? 'None by name' : 'No artifacts'}</span>}</td>
              <td>{b.finishedAt ? ago(b.finishedAt) : ''}</td>
              <td>{run ? <a href={`#/runs/${run}`}>View results</a> : queued ? <><span className="faint">Waiting its turn</span> <button className="link" onClick={() => void drop(job.id)}>Remove</button></> : !going && b.artifacts.length > 0 && <button className="button quiet" onClick={() => void start([b])}>{failed ? 'Try again' : 'Import'}</button>}</td>
            </tr>
            {(going || failed || (big.length > 0 && !run)) && <tr className="more"><td colSpan={5}>{going ? <DownloadProgress download={job} onRemove={() => void drop(job.id)} /> : failed ? <p className="error" role="alert">{job.error}</p>
              : <p className="faint">{big.map(a => a.name).join(', ')} {big.length === 1 ? 'is' : 'are'} over the size limit and won’t be included. Raise the limit in <a href="#/settings">Settings</a> to import {big.length === 1 ? 'it' : 'them'}.</p>}</td></tr>}
            </Fragment>;
          })}</tbody>
        </table>
        {hidden > 0 && <p className="faint" style={{ marginTop: 12 }}>{plural(hidden, 'build')} without test reports hidden. <button className="link" onClick={() => setAll(true)}>Show</button></p>}
      </>}
    </section>
  );
}

function PipelinePage({ pipeline: p, pipelines, downloads, runs }: { pipeline: PipelineStatus; pipelines: Pipelines; downloads: Downloads; runs: Record<string, string> }) {
  const { data: every } = useApi<RunSummary[]>(`/api/runs?${p.lastRun?.id ?? ''}`);
  const [name, setName] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const act = async (work: () => Promise<unknown>) => { setProblem(null); try { await work(); } catch (e) { setProblem((e as Error).message); } };
  const rename = () => act(async () => { await api(`/api/pipelines/${p.id}`, { method: 'PUT', body: JSON.stringify({ name }) }); setName(null); pipelines.reload(); });
  const remove = () => { if (confirm(`Remove “${p.name}” from Proscenium? Runs you’ve imported are kept, and nothing in Azure DevOps changes.`)) void act(async () => { await api(`/api/pipelines/${p.id}`, { method: 'DELETE' }); pipelines.reload(); location.hash = '#/pipelines'; }); };
  const s = standing(p);
  const own = every?.filter(r => r.links.includes(p.id)) ?? [];
  const [series] = every ? seriesFor([p], every, p.passMark) : [];
  return <main className="page">
    <nav className="crumbs" aria-label="Breadcrumb"><a href="#/pipelines">Pipelines</a></nav>
    <header className="pipeline-head">
      {name === null ? <h1>{p.name}</h1> : <form onSubmit={e => { e.preventDefault(); void rename(); }}><input autoFocus aria-label="Name" value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder={p.label} onKeyDown={e => { if (e.key === 'Escape') setName(null); }} /><button className="button">Save</button><button type="button" className="button quiet" onClick={() => setName(null)}>Cancel</button></form>}
      <p className="job-status"><StatusDot status={s.icon} /><span>{s.text}<small>{s.detail}</small></span></p>
      <p className="links">{name === null && <button className="link" onClick={() => setName(p.name)}>Rename</button>}{!p.error && <a className="link" href={/^https?:/.test(p.url) ? p.url : `https://dev.azure.com/${p.url}`} target="_blank" rel="noreferrer">Open in Azure DevOps</a>}{p.origin === 'app' ? <button className="link" onClick={remove}>Remove</button> : <span className="faint">Added in Settings</span>}</p>
      {problem && <p className="error" role="alert">{problem}</p>}
      <PassMark mark={p.passMark} usual={pipelines.data!.passMark} own={p.ownMark} pipeline={p.id} onSaved={pipelines.reload} />
    </header>
    {series && <PipelineRate series={series}>{s.runId && !!s.counts?.failed && <a className="button accent" href={`#/runs/${s.runId}`}>Look at the {s.counts.failed === 1 ? 'failure' : `${s.counts.failed} failures`}</a>}</PipelineRate>}
    {own.length > 0 && <section className="why"><h2>What’s failing</h2><Failing tile={{ pipelines: [p.id] }} stamp={p.lastRun?.id ?? ''} />{s.counts && !s.runId && <p className="faint">From the newest results you’ve imported. The latest build isn’t one of them.</p>}</section>}
    {own.length > 1 && <HistoryChart runs={own} />}
    <Source key={p.id} source={p} downloads={downloads} runs={runs} newCount={p.newCount} onNews={pipelines.reload} />
  </main>;
}

export function PipelinesPage({ id, pipelines, downloads }: { id?: string; pipelines: Pipelines; downloads: Downloads }) {
  // Finished builds turn into a link here, so they needn't be announced again on other pages.
  const [runs, setRuns] = useState<Record<string, string>>({});
  const { list, remove: clear } = downloads;
  useEffect(() => {
    const done = list.filter(d => d.state === 'done' && d.runId);
    if (!done.length) return;
    setRuns(r => ({ ...r, ...Object.fromEntries(done.map(d => [`${d.source}/${d.build}`, d.runId!])) }));
    pipelines.reload();
    for (const d of done) void clear(d.id).catch(() => { /* already gone */ });
  }, [list, clear, pipelines.reload]);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const { data, error, reload } = pipelines;
  if (error && !data) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const open = id && data.pipelines.find(p => p.id === id);
  if (open) return <PipelinePage key={open.id} pipeline={open} pipelines={pipelines} downloads={downloads} runs={runs} />;
  const q = query.trim().toLowerCase();
  const shown = data.pipelines.filter(p => !q || `${p.name} ${p.label}`.toLowerCase().includes(q));
  if (!data.pipelines.length) return <main className="page narrow"><header className="page-head"><h1>Add your pipelines</h1><p>Proscenium finds the builds that published Playwright reports, and downloads only the ones you ask for.</p></header><AddPipelines onAdded={reload} /></main>;
  return (
    <main className="page">
      <header className="page-head split"><div><h1>Pipelines</h1><p>{data.checking ? 'Checking Azure DevOps…' : data.checkedAt ? `Checked ${ago(data.checkedAt)}.` : ''} {data.newCount > 0 && <>{plural(data.newCount, 'new build')} with test reports. <button className="link" onClick={() => void pipelines.seen()}>Mark as seen</button></>}</p></div>
        <div><button className="button quiet" disabled={data.checking} onClick={() => void pipelines.check()}>Check now</button><ImportLatest pipelines={data.pipelines} downloads={downloads} /><button className="button" onClick={() => setAdding(true)}>Add pipelines</button></div></header>
      <PassMark mark={data.passMark} usual={data.passMark} onSaved={reload} />
      {data.pipelines.length > 8 && <input type="search" className="find" value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a pipeline" aria-label="Find a pipeline" />}
      <PipelineRows pipelines={shown} downloads={downloads} />
      {!shown.length && <p className="faint">No pipelines match “{query.trim()}”.</p>}
      {adding && <AddPipelinesDialog onAdded={reload} onClose={() => setAdding(false)} />}
    </main>
  );
}
