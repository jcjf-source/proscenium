import { useEffect, useState } from 'react';
import type { PipelineNews, RunSummary } from '../../shared/types.ts';
import { ago, api, duration, plural, sourceLabel, useApi, when } from './api.ts';
import { CountsBar, Mark, Problem, testCount } from './bits.tsx';
import { HistoryChart } from './History.tsx';

function News({ news }: { news: PipelineNews | null }) {
  if (news?.count) return <p className="note news"><span>{plural(news.count, 'new build')} with test reports in Azure DevOps{news.latest && `, ${news.count > 1 ? 'the latest ' : ''}finished ${ago(news.latest)}`}.</span> <a href="#/pipelines">See {news.count === 1 ? 'it' : 'them'} in Pipelines</a></p>;
  if (news?.problem) return <p className="note news"><span>Couldn’t check for new builds. {news.problem}</span> <a href="#/pipelines">Open Pipelines</a></p>;
  return null;
}

export function RunsPage({ news, arrived, onImport }: { news: PipelineNews | null; arrived: string; onImport: () => void }) {
  const { data: runs, error, reload } = useApi<RunSummary[]>('/api/runs');
  useEffect(() => { if (arrived) reload(); }, [arrived, reload]);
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
    <main className="empty">
      <svg width="100%" height="100%" aria-hidden="true">
        <defs>
          <pattern id="cells" width="44" height="44" patternUnits="userSpaceOnUse"><rect x="4" y="4" width="36" height="36" rx="9" className="cell" /></pattern>
          <radialGradient id="clear" cx="0.5" cy="0.46" r="0.62"><stop offset="0.42" stopColor="#000" /><stop offset="1" stopColor="#fff" /></radialGradient>
          <mask id="edges"><rect width="100%" height="100%" fill="url(#clear)" /></mask>
        </defs>
        <g mask="url(#edges)"><rect width="100%" height="100%" fill="url(#cells)" />{[[2, 3], [3, 3], [2, 4], [5, 14], [27, 2], [28, 12], [28, 13], [29, 13]].map(([x, y]) => <rect key={`${x},${y}`} x={x * 44 + 4} y={y * 44 + 4} width="36" height="36" rx="9" className="bad" />)}{[[1, 11], [30, 6], [24, 17]].map(([x, y]) => <rect key={`${x},${y}`} x={x * 44 + 7} y={y * 44 + 7} width="30" height="30" rx="7" className="wobbly" />)}</g>
      </svg>
      <div>
        <h1>Drop in a Playwright report</h1>
        <p>Proscenium groups failures that share an error, so you can see what broke without reading every one. It takes blob, HTML and JSON reports, and zips with any of them inside.</p>
        <p className="actions"><button className="button large" onClick={onImport}>Choose files</button><button className="button quiet large" disabled={busy} onClick={() => void samples('POST')}>{busy ? 'Loading samples…' : 'Try it with sample runs'}</button></p>
        {problem && <p className="error" role="alert">{problem}</p>}
        <News news={news} />
      </div>
    </main>
  );

  const hasSamples = runs.some(r => r.isSample);
  return (
    <main className="page">
      <header className="page-head"><h1>Runs</h1>{hasSamples && <p>Sample runs from a made-up outdoor shop are included. <button className="link" disabled={busy} onClick={() => void samples('DELETE')}>Remove samples</button></p>}</header>
      <News news={news} />
      {problem && <p className="error" role="alert">{problem}</p>}
      {runs.length > 1 && <HistoryChart runs={runs} />}
      <table className="runs">
        <thead><tr><th>Run</th><th>Branch</th><th className="wide">Results</th><th className="num">Failed</th><th className="num">Flaky</th><th className="num">Patterns</th><th>Started</th></tr></thead>
        <tbody>{runs.map(r => (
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
      <p className="faint">{plural(runs.length, 'run')}. Drop a report anywhere to add another.</p>
    </main>
  );
}
