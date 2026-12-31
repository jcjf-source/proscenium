import { useEffect, useState } from 'react';
import type { RerunResult, RerunView } from '../../shared/types.ts';
import { ago, api, duration, useApi } from './api.ts';
import { Headline, Mark } from './bits.tsx';

type View = Extract<RerunView, { status: 'ok' }>;

/** `failedOn` is the environment the test first failed in, if known. */
function verdict(r: RerunResult, failedOn?: string) {
  if (r.outcome === 'passed' && failedOn && failedOn !== r.environment) return `Passed on ${r.environment}, but failed on ${failedOn}. Look for what’s different between them.`;
  if (r.outcome === 'passed') return `Passed on ${r.environment}. The problem may come and go, or may have been fixed since.`;
  if (r.outcome === 'failed') return r.same ? `Failed the same way on ${r.environment}.` : `Failed on ${r.environment}, but with a different error.`;
  if (r.blockedBy) return `Didn’t run on ${r.environment}, because “${r.blockedBy}” failed first.`;
  return `Skipped on ${r.environment}.`;
}

function Result({ result: r, failedOn }: { result: RerunResult; failedOn?: string }) {
  return <li>
    <Mark outcome={r.blockedBy ? 'failed' : r.outcome} />
    <div>
      <p><b>{verdict(r, failedOn)}</b> <small>{ago(r.at)}</small></p>
      {r.headline && !r.same && <p><Headline text={r.headline} /></p>}
      {r.warnings.map(w => <p key={w} className="note">{w}</p>)}
    </div>
    {r.testId !== null && <a href={`#/tests/${r.testId}`}>See this rerun</a>}
  </li>;
}

function Setup({ view }: { view: View }) {
  const host = view.failedAt[0];
  const names = view.reads.length ? view.reads : ['BASE_URL'];
  return <details className="rerun-setup"><summary>Rerun this test on this PC</summary>
    <p>{view.setup}</p>
    {view.environments.length === 0 && <>
      <p>{view.reads.length ? `Your Playwright config reads ${view.reads.join(', ')}. ` : ''}Add something like this to <code>.env</code>, with the values for that environment, then restart Proscenium:</p>
      <pre>{[!view.folder && 'RERUN_FOLDER=C:\\path\\to\\your\\tests', 'RERUN_1_NAME=Test', `RERUN_1_URL=${host ? `https://${host}` : 'https://test.example.com'}`, ...names.map(n => `RERUN_1_SET_${n}=`)].filter(Boolean).join('\n')}</pre>
    </>}
  </details>;
}

/** Runs one failing test again on this computer, against a chosen environment. */
export function Rerun({ testId }: { testId: number }) {
  const { data, error, reload } = useApi<RerunView>(`/api/tests/${testId}/rerun`);
  const [picked, setPicked] = useState<string | null>(null);
  const [headed, setHeaded] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const running = data?.status === 'ok' ? data.running : null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { setNow(Date.now()); reload(); }, 1000);
    return () => clearInterval(timer);
  }, [!!running]);
  if (error) return <p className="error">{error}</p>;
  if (!data || data.status === 'off') return null;
  if (data.setup) return <Setup view={data} />;

  const send = async (method: 'POST' | 'DELETE', body?: object) => {
    setProblem(null);
    try { await api(`/api/tests/${testId}/rerun`, { method, body: body && JSON.stringify(body) }); setNow(Date.now()); } catch (e) { setProblem((e as Error).message); }
    reload();
  };
  const { environments, failedAt, chosen, code } = data;
  const choice = environments.find(e => e.id === (picked ?? chosen));
  const failedIn = environments.find(e => e.id === chosen);
  const mine = running?.testId === testId;
  const older = data.results.slice(1);
  return (
    <section className="rerun">
      <h2>Rerun on this PC</h2>
      {mine ? <>
        <div className="rerun-bar"><p role="status">Running on {running.environment}… {duration(Math.max(0, now - running.startedAt))}</p><button className="button quiet" onClick={() => void send('DELETE')}>Stop</button></div>
        {running.lines.length > 0 && <pre>{running.lines.join('\n')}</pre>}
      </> : <>
        <form className="rerun-bar" onSubmit={e => { e.preventDefault(); if (choice) void send('POST', { environment: choice.id, headed }); }}>
          <label>Environment <select value={choice?.id ?? ''} onChange={e => setPicked(e.target.value)}>{!choice && <option value="" disabled>Choose one</option>}{environments.map(e => <option key={e.id} value={e.id}>{e.name}{e.id === chosen ? ' (where it failed)' : ''}</option>)}</select></label>
          <label className="tick"><input type="checkbox" checked={headed} onChange={e => setHeaded(e.target.checked)} /> Show the browser</label>
          <button className="button" disabled={!choice || !!running}>Rerun this test</button>
        </form>
        {running && <p className="faint">Another test is being rerun. This one can start when it finishes.</p>}
        {!failedIn && <p className="note">{failedAt.length ? `This test failed against ${failedAt[0]}, which isn’t one of your environments in .env. Add it there to rerun the test in the same place.` : 'Proscenium can’t tell which environment this test failed in, so choose one.'}</p>}
        {failedIn && choice && choice !== failedIn && <p className="note">This test failed on {failedIn.name}. You’re about to run it on {choice.name}.</p>}
        {code?.failedOn && <p className="note">Your copy of the tests is at a different version ({code.revision}) from the one that failed ({code.failedOn}).</p>}
        <p className="faint">Runs for real, so anything the test creates or changes will stay. Uses your tests in {data.folder}{code && `, ${[code.branch && `branch ${code.branch}`, code.changed && 'with changes you haven’t committed'].filter(Boolean).join(', ')}`}.</p>
      </>}
      {problem && <p className="error" role="alert">{problem}</p>}
      {!mine && data.problem && <div className="error" role="alert"><p>{data.problem.message}</p>{data.problem.output && <details><summary>What Playwright said</summary><pre>{data.problem.output}</pre></details>}</div>}
      {!mine && data.results.length > 0 && <ul className="rerun-results"><Result result={data.results[0]} failedOn={failedIn?.name} /></ul>}
      {!mine && older.length > 0 && <details><summary>Earlier reruns ({older.length})</summary><ul className="rerun-results">{older.map(r => <Result key={r.runId} result={r} failedOn={failedIn?.name} />)}</ul></details>}
    </section>
  );
}
