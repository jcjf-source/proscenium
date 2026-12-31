import { useEffect, useState } from 'react';
import type { PipelineStatus, RunSummary } from '../../shared/types.ts';
import { api, duration, plural, sourceLabel, useApi, when } from './api.ts';
import { CountsBar, Mark, Problem, testCount } from './bits.tsx';
import { HistoryChart } from './History.tsx';

export function RunsPage({ pipelines, arrived, onImport }: { pipelines: PipelineStatus[]; arrived: string; onImport: () => void }) {
  const { data: runs, error, reload } = useApi<RunSummary[]>('/api/runs');
  useEffect(() => { if (arrived) reload(); }, [arrived, reload]);
  const [from, setFrom] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const samples = async (method: 'POST' | 'DELETE') => {
    setBusy(true);
    setProblem(null);
    try { await api('/api/samples', { method }); reload(); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!runs) return <main className="page" aria-busy="true" />;

  if (!runs.length) return (
    <main className="page">
      <header className="page-head"><h1>No runs yet</h1><p>Results appear here once you import a build from <a href="#/pipelines">Pipelines</a>. You can also import a report file: blob, HTML or JSON, or a zip with any of them inside.</p></header>
      <p className="row"><button className="button" onClick={onImport}>Import a report file</button><button className="button quiet" disabled={busy} onClick={() => void samples('POST')}>{busy ? 'Loading samples…' : 'Load sample runs'}</button></p>
      {problem && <p className="error" role="alert">{problem}</p>}
    </main>
  );

  const used = pipelines.filter(p => runs.some(r => r.links.includes(p.id)));
  const only = used.find(p => p.id === from);
  const shown = only ? runs.filter(r => r.links.includes(only.id)) : runs;
  const hasSamples = runs.some(r => r.isSample);
  return (
    <main className="page">
      <header className="page-head split"><div><h1>Runs</h1>{hasSamples && <p>Sample runs from a made-up outdoor shop are included. <button className="link" disabled={busy} onClick={() => void samples('DELETE')}>Remove samples</button></p>}</div><div>{used.length > 0 && <select aria-label="Pipeline" value={only?.id ?? ''} onChange={e => setFrom(e.target.value)}><option value="">All pipelines</option>{used.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}<button className="button quiet" onClick={onImport}>Import a report file</button></div></header>
      {problem && <p className="error" role="alert">{problem}</p>}
      {shown.length > 1 && <HistoryChart runs={shown} />}
      <table className="runs">
        <thead><tr><th>Run</th><th>Branch</th><th className="wide">Results</th><th className="num">Failed</th><th className="num">Flaky</th><th className="num">Patterns</th><th>Started</th></tr></thead>
        <tbody>{shown.map(r => (
          <tr key={r.id} onClick={e => { if (!(e.target as Element).closest('a')) location.hash = `#/runs/${r.id}`; }}>
            <td><a href={`#/runs/${r.id}`}>{r.name}</a><small>{testCount(r.counts)} in {duration(r.durationMs)} · {sourceLabel[r.source]}{r.isSample && ' · Sample'}</small></td>
            <td>{r.branch ? <code>{r.branch}</code> : <span className="faint">Unknown</span>}</td>
            <td className="wide"><CountsBar counts={r.counts} /></td>
            <td className="num">{r.counts.failed > 0 ? <b><Mark outcome="failed" />{r.counts.failed}</b> : <span className="faint">0</span>}</td>
            <td className="num">{r.counts.flaky > 0 ? <b><Mark outcome="flaky" />{r.counts.flaky}</b> : <span className="faint">0</span>}</td>
            <td className="num">{r.causes || <span className="faint">0</span>}</td>
            <td className="when">{when(r.startedAt)}</td>
          </tr>))}
        </tbody>
      </table>
      <p className="faint">{plural(shown.length, 'run')}.</p>
    </main>
  );
}
