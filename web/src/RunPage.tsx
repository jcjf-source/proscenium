import { useMemo, useState } from 'react';
import type { Cause, Outcome, RunDetail } from '../../shared/types.ts';
import { api, duration, outcomeLabel, plural, sourceLabel, useApi, when } from './api.ts';
import { CountsBar, Headline, Legend, Mark, Problem, testCount } from './bits.tsx';
import { Affects, FigureNotes } from './RuleBits.tsx';
import { TestMap } from './TestMap.tsx';

function seen(cause: Cause, pipeline: boolean) {
  const before = cause.history.slice(0, -1);
  if (!before.length) return 'No earlier runs to compare';
  if (cause.isNew) return 'New in this run';
  return `Also in ${before.filter(h => h.count).length} of ${pipeline ? 'this pipeline’s' : 'the'} last ${plural(before.length, 'run')}`;
}

function CauseHistory({ cause, pipeline }: { cause: Cause; pipeline: boolean }) {
  const max = Math.max(...cause.history.map(h => h.count), 1);
  return <span className="cause-history" role="img" aria-label={seen(cause, pipeline)}>{cause.history.map((h, i) => <i key={h.runId} title={`${h.runName}: ${plural(h.count, 'test')}`} className={`${h.count ? 'hit' : ''} ${i === cause.history.length - 1 ? 'now' : ''}`} style={{ height: h.count ? 6 + (h.count / max) * 16 : 3 }} />)}</span>;
}

const tested = (c: Cause) => [c.failed && `${c.failed} failed`, c.flaky && `${c.flaky} flaky`].filter(Boolean).join(', ');

export function RunPage({ id, pattern }: { id: string; pattern?: string }) {
  const { data, error, reload } = useApi<RunDetail>(`/api/runs/${id}`);
  const { data: datadog } = useApi<{ ready: boolean }>('/api/hunt');
  const [picked, setPicked] = useState<string | null | undefined>(pattern);
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState<Outcome | 'all'>('all');
  const [project, setProject] = useState('');
  const [limit, setLimit] = useState(100);
  const [everyPattern, setEveryPattern] = useState(!!pattern);
  const [problem, setProblem] = useState<string | null>(null);

  const tests = data?.tests;
  const projects = useMemo(() => [...new Set(tests?.map(t => t.project).filter(Boolean))], [tests]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (tests ?? []).filter(t => (only === 'all' || t.outcome === only) && (!project || t.project === project) && (!q || `${t.file} ${t.path.join(' ')} ${t.title}`.toLowerCase().includes(q)));
  }, [tests, query, only, project]);

  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const { run, causes } = data;
  // The biggest pattern is selected first. null means the reader chose to see everything.
  const selected = picked === null ? null : causes.find(c => c.fingerprint === picked) ?? causes[0] ?? null;
  const byId = new Map(data.tests.map(t => [t.id, t]));
  const { failed, flaky } = run.counts;
  const areaNames = (c: Cause) => data.areas.filter(a => a.testIds.some(t => c.testIds.includes(t))).map(a => a.name);
  const fresh = causes.filter(c => c.isNew).length;
  const title = failed ? `${plural(failed, 'failure')}, ${plural(causes.filter(c => c.failed).length, 'pattern')}` : flaky ? `No failures, ${flaky} flaky` : 'No failures';
  const remove = async () => {
    if (!confirm(`Delete "${run.name}" from Proscenium? The original report files aren’t affected.`)) return;
    try { await api(`/api/runs/${run.id}`, { method: 'DELETE' }); location.hash = '#/runs'; } catch (e) { setProblem((e as Error).message); }
  };

  return (
    <main className="page run">
      <header className="run-head">
        <p><strong>{run.name}</strong>{run.branch && <code>{run.branch}</code>}<span>{when(run.startedAt)}</span>{run.sourceUrl && <a href={run.sourceUrl} target="_blank" rel="noreferrer">Open in Azure DevOps</a>}{datadog?.ready && !run.isSample && <a href={`#/services/run/${run.id}`}>Service failures at the time</a>}</p>
        <h1>{title}</h1>
        <CountsBar counts={run.counts} />
        <div><Legend counts={run.counts} /><span>{testCount(run.counts)} in {duration(run.durationMs)}{fresh > 0 && `. ${plural(fresh, 'pattern')} new in this run`}</span></div>
      </header>
      {problem && <p className="error" role="alert">{problem}</p>}
      {run.warnings.map(w => <p key={w} className="note">{w}</p>)}
      {run.globalErrors.map((e, i) => <pre key={i} className="note">{e}</pre>)}

      <Affects data={data} />

      <div className={`overview ${causes.length ? '' : 'single'}`}>
        {causes.length > 0 && <section className="cause-list">
          <header><h2>Failure patterns</h2>{selected && <button className="link" onClick={() => setPicked(null)}>Clear selection</button>}</header>
          <ul>{(everyPattern ? causes : causes.slice(0, 6)).map(c => (
            <li key={c.fingerprint}><button aria-pressed={selected?.fingerprint === c.fingerprint} onClick={() => setPicked(c.fingerprint)}>
              <Mark outcome={c.failed ? 'failed' : 'flaky'} size={16} />
              <span><b><Headline text={c.headline} /></b><small>{[tested(c), seen(c, run.links.length > 0), ...areaNames(c).slice(0, 2)].join(' · ')}</small></span>
              <CauseHistory cause={c} pipeline={run.links.length > 0} />
            </button></li>))}
          </ul>
          {causes.length > 6 && !everyPattern && <button className="link more" onClick={() => setEveryPattern(true)}>Show all {causes.length} patterns</button>}
        </section>}
        <section className="map-panel">
          <header><h2>Tests by file</h2></header>
          <TestMap tests={data.tests} causes={causes} selected={selected} />
        </section>
      </div>

      {selected && <section className="cause-detail">
        <div>
          <p className="kind">{selected.kind}</p>
          <h3><Headline text={selected.headline} /></h3>
          <pre>{selected.message}</pre>
          <FigureNotes notes={data.notes.filter(n => n.testIds.some(t => selected.testIds.includes(t)))} />
        </div>
        <div>
          <h4>{plural(selected.testIds.length, 'test')} with this error</h4>
          <ul className="affected">{selected.testIds.map(tid => { const t = byId.get(tid)!; return <li key={tid}><a href={`#/tests/${tid}`}><Mark outcome={t.outcome} /><span>{t.title}<small>{t.file}{t.project && `, ${t.project}`}</small></span></a></li>; })}</ul>
        </div>
      </section>}

        <section className="all">
          <header><h2>All tests</h2>
            <div className="filters">
              <input type="search" aria-label="Search tests" placeholder="Search tests" value={query} onChange={e => setQuery(e.target.value)} />
              <select aria-label="Result" value={only} onChange={e => setOnly(e.target.value as Outcome | 'all')}><option value="all">Any result</option>{(['failed', 'flaky', 'passed', 'skipped'] as const).map(o => <option key={o} value={o}>{outcomeLabel[o]}</option>)}</select>
              {projects.length > 1 && <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}><option value="">Any project</option>{projects.map(p => <option key={p}>{p}</option>)}</select>}
            </div>
          </header>
          <table className="tests"><thead><tr><th>Result</th><th>Test</th><th>File</th><th>Project</th><th className="num">Time</th></tr></thead>
            <tbody>{rows.slice(0, limit).map(t => <tr key={t.id}><td><span className="result"><Mark outcome={t.outcome} />{outcomeLabel[t.outcome]}</span></td><td><a href={`#/tests/${t.id}`}>{[...t.path, t.title].join(' › ')}</a></td><td><code>{t.file}:{t.line}</code></td><td>{t.project}</td><td className="num">{duration(t.durationMs)}</td></tr>)}</tbody>
          </table>
          {!rows.length && <p className="faint">No tests match these filters.</p>}
          {rows.length > limit && <button className="button quiet" onClick={() => setLimit(l => l + 500)}>Show more ({(rows.length - limit).toLocaleString('en')} left)</button>}
        </section>
        <footer className="run-foot"><p className="faint">{sourceLabel[run.source]}{run.playwrightVersion && `, Playwright ${run.playwrightVersion}`}{run.commit && `, commit ${run.commit.slice(0, 8)}`}. From {run.files.join(', ')}</p><button className="link danger" onClick={() => void remove()}>Delete this run</button></footer>
    </main>
  );
}
