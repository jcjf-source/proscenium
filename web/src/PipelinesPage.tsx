import { Fragment, useEffect, useRef, useState } from 'react';
import type { PipelineBuild, PipelineNews, PipelineSource } from '../../shared/types.ts';
import { ago, api, plural, size, useApi } from './api.ts';
import { Problem } from './bits.tsx';
import { DownloadProgress, type Downloads } from './Downloads.tsx';

function Source({ source, downloads, runs, newCount, onNews, onRemoved }: { source: PipelineSource; downloads: Downloads; runs: Record<string, string>; newCount: number | null; onNews: () => void; onRemoved: () => void }) {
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
  const remove = async () => { try { await api(`/api/pipelines/${source.id}`, { method: 'DELETE' }); onRemoved(); } catch (e) { setProblem((e as Error).message); } };

  return (
    <section className="source">
      <header>
        <div><h2>{source.label}</h2>{!source.error && <a className="link" href={/^https?:/.test(source.url) ? source.url : `https://dev.azure.com/${source.url}`} target="_blank" rel="noreferrer">Open in Azure DevOps</a>}{source.origin === 'app' && <button className="link" onClick={() => void remove()}>Remove link</button>}</div>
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
              : <p className="faint">{big.map(a => a.name).join(', ')} {big.length === 1 ? 'is' : 'are'} over the size limit and won’t be included. Raise PROSCENIUM_MAX_UPLOAD_MB in .env to import {big.length === 1 ? 'it' : 'them'}.</p>}</td></tr>}
            </Fragment>;
          })}</tbody>
        </table>
        {hidden > 0 && <p className="faint" style={{ marginTop: 12 }}>{plural(hidden, 'build')} without test reports hidden. <button className="link" onClick={() => setAll(true)}>Show</button></p>}
      </>}
    </section>
  );
}

export function PipelinesPage({ news, onNews, downloads }: { news: PipelineNews | null; onNews: () => void; downloads: Downloads }) {
  // Finished builds turn into a link here, so they needn't be announced again on other pages.
  const [runs, setRuns] = useState<Record<string, string>>({});
  const { list, remove: clear } = downloads;
  useEffect(() => {
    const done = list.filter(d => d.state === 'done' && d.runId);
    if (!done.length) return;
    setRuns(r => ({ ...r, ...Object.fromEntries(done.map(d => [`${d.source}/${d.build}`, d.runId!])) }));
    for (const d of done) void clear(d.id).catch(() => { /* already gone */ });
  }, [list, clear]);
  const { data, error, reload } = useApi<PipelineSource[]>('/api/pipelines');
  const [links, setLinks] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    setProblem(null);
    try { await api('/api/pipelines', { method: 'POST', body: JSON.stringify({ links }) }); setLinks(''); reload(); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  return (
    <main className="page">
      <header className="page-head"><h1>Pipelines</h1><p>Finds builds in Azure DevOps that published Playwright reports, and downloads only the artifacts that hold them.</p></header>
      <form className="add-links" onSubmit={e => { e.preventDefault(); if (links.trim() && !busy) void add(); }}>
        <label htmlFor="links">Add links</label>
        <div><textarea id="links" rows={2} value={links} onChange={e => setLinks(e.target.value)} placeholder="Paste project, pipeline, build, pull request or repo links, one per line" /><button className="button" disabled={busy || !links.trim()}>Add</button></div>
        {problem && <p className="error" role="alert">{problem}</p>}
        <small>For links everyone should have, use ADO_LINKS in .env.</small>
      </form>
      {data?.map(s => <Source key={s.id} source={s} downloads={downloads} runs={runs} newCount={news?.count ?? null} onNews={onNews} onRemoved={reload} />)}
      {data && !data.length && <p className="faint">No links yet.</p>}
    </main>
  );
}
