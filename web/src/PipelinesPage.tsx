import { useRef, useState } from 'react';
import type { ImportEvent, PipelineBuild, PipelineSource } from '../../shared/types.ts';
import { ago, api, plural, size, useApi } from './api.ts';
import { Problem } from './bits.tsx';

type Progress = { text: string; fraction: number | null } | { error: string } | { runId: string };

/** Starts an import and reports each step the server sends back. */
async function importBuild(source: string, build: number, on: (p: Progress) => void) {
  try {
    const res = await fetch(`/api/pipelines/${source}/builds/${build}/import`, { method: 'POST' });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? 'The import couldn’t be started.');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '', finished = false;
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (rest + (value ?? '')).split('\n');
      rest = lines.pop()!;
      for (const event of lines.filter(Boolean).map(l => JSON.parse(l) as ImportEvent)) {
        if ('done' in event) { finished = true; on({ runId: event.done.id }); } else if ('error' in event) { finished = true; on(event); } else on(event);
      }
      if (done) break;
    }
    if (!finished) throw new Error('The connection dropped. Reload to see whether the import finished.');
  } catch (e) { on({ error: e instanceof TypeError ? 'Proscenium isn’t responding. Check that it’s still running in your terminal.' : (e as Error).message }); }
}

function Source({ source, onRemoved }: { source: PipelineSource; onRemoved: () => void }) {
  const { data, error, reload } = useApi<PipelineBuild[]>(`/api/pipelines/${source.id}/builds`);
  const [progress, setProgress] = useState<Record<number, Progress>>({});
  const [all, setAll] = useState(false);
  const [queue, setQueue] = useState(false);
  const stop = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const start = (b: PipelineBuild) => { setProgress(p => ({ ...p, [b.id]: { text: 'Starting', fraction: null } })); return importBuild(source.id, b.id, now => setProgress(p => ({ ...p, [b.id]: now }))); };
  const runOf = (b: PipelineBuild) => { const p = progress[b.id]; return p && 'runId' in p ? p.runId : b.runId; };
  const active = (b: PipelineBuild) => { const p = progress[b.id]; return p && 'text' in p; };

  const useful = data?.filter(b => b.hasReport) ?? [];
  // With nothing promising by name, show everything so there's still something to try.
  const shown = all || !useful.length ? data ?? [] : useful;
  const hidden = (data?.length ?? 0) - shown.length;
  const waiting = useful.filter(b => !runOf(b) && !active(b) && !b.busy);
  const importAll = async () => {
    setQueue(true);
    stop.current = false;
    // One at a time, oldest first, so the history fills in order.
    for (const b of [...waiting].reverse()) { if (stop.current) break; await start(b); }
    setQueue(false);
  };
  const remove = async () => { try { await api(`/api/pipelines/${source.id}`, { method: 'DELETE' }); onRemoved(); } catch (e) { setProblem((e as Error).message); } };

  return (
    <section className="source">
      <header>
        <div><h2>{source.label}</h2>{!source.error && <a className="link" href={/^https?:/.test(source.url) ? source.url : `https://dev.azure.com/${source.url}`} target="_blank" rel="noreferrer">Open in Azure DevOps</a>}{source.origin === 'app' && <button className="link" onClick={() => void remove()}>Remove link</button>}</div>
        <div>{queue ? <button className="button quiet" onClick={() => { stop.current = true; }}>Stop after this one</button> : waiting.length > 0 && <button className="button" onClick={() => void importAll()}>Import {waiting.length === 1 ? 'the new build' : `${waiting.length} new builds`}</button>}{!source.error && <button className="button quiet" onClick={reload}>Refresh</button>}</div>
      </header>
      {problem && <p className="error" role="alert">{problem}</p>}
      {source.error ? <p className="error">{source.error}</p> : error ? <Problem message={error} retry={reload} /> : !data ? <p className="faint" role="status">Looking for builds…</p> : !data.length ? <p className="faint">No finished builds.</p> : <>
        <table className="builds">
          <thead><tr><th>Build</th><th>Branch</th><th>Reports</th><th>Finished</th><th><span hidden>Import</span></th></tr></thead>
          <tbody>{shown.map(b => {
            const p = progress[b.id];
            const run = runOf(b);
            const wanted = b.artifacts.filter(a => a.wanted);
            const bytes = wanted.every(a => a.size !== null) ? wanted.reduce((sum, a) => sum + a.size!, 0) : null;
            return <tr key={b.id}>
              <td><a href={b.url} target="_blank" rel="noreferrer">{b.pipeline}</a><small>{b.number} · {b.result === 'partiallySucceeded' ? 'partly succeeded' : b.result}</small></td>
              <td>{b.branch ? <code>{b.branch}</code> : <span className="faint">Unknown</span>}</td>
              <td title={wanted.map(a => a.name).join(', ')}>{wanted.length ? <>{wanted.length === 1 ? wanted[0].name : plural(wanted.length, 'artifact')}{bytes !== null && <small>{size(bytes)}</small>}</> : <span className="faint">{b.artifacts.length ? 'None by name' : 'No artifacts'}</span>}</td>
              <td>{b.finishedAt ? ago(b.finishedAt) : ''}</td>
              <td>{run ? <a href={`#/runs/${run}`}>View run</a> : p && 'text' in p ? <div className="state" role="status"><progress max={1} value={p.fraction ?? undefined} /><small>{p.text}{p.fraction !== null && `, ${Math.round(p.fraction * 100)}%`}</small></div> : <>
                {p && 'error' in p && <p className="error" role="alert">{p.error}</p>}
                {b.busy && !p ? <span className="faint">Importing…</span> : b.artifacts.length > 0 && <button className="button quiet" onClick={() => void start(b)}>{p ? 'Try again' : 'Import'}</button>}
              </>}</td>
            </tr>;
          })}</tbody>
        </table>
        {hidden > 0 && <p className="faint" style={{ marginTop: 12 }}>{plural(hidden, 'build')} without test reports hidden. <button className="link" onClick={() => setAll(true)}>Show</button></p>}
      </>}
    </section>
  );
}

export function PipelinesPage() {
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
      {data?.map(s => <Source key={s.id} source={s} onRemoved={reload} />)}
      {data && !data.length && <p className="faint">No links yet.</p>}
    </main>
  );
}
